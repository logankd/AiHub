import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { agyAgentServerName, agyAgentServerPort, agyAgentToolRules, assertRealPathUnder, buildHeadlessCommand, checkLaunchRequest, isAgentId, judgeAgyOutput, judgeClaudeOutput, roleProfiles, writeOutputFile } from '../src/server/agentProfiles.ts';
import type { AgentResult, AgyHeadlessIdentity, HeadlessIdentity, Verdict } from '../src/server/agentProfiles.ts';
import * as config from '../src/server/config.ts';
import * as diagnostics from '../src/server/diagnostics.ts';
import { logRunEvent } from '../src/server/runLog.ts';
import { isStoryId, listStories } from '../src/server/stories.ts';
import { buildFakeCommand, readFakeAgentPlan } from './fake-agent.ts';
import type { FakeAgentPlan } from './fake-agent.ts';

const usage = 'Usage: node scripts/run-agent.ts <story> <tool> <role> <cwd> <argsFile> <outputPath> [--model <model>] [--agent-id <id>] [--session <sessionId>]';
const tokensPerMillion = 1_000_000;

// What the runner knows so far, so its own failure can still be written as a failed result.json. Without one,
// AiHub sees a dead runner with no result and restarts it, which repeats a failure that is certain to repeat
// (bad arguments, a missing executable) or repeats a paid run that already finished.
interface RunContext {
  agentId?: string;
  storyId?: string;
  storyFolder?: string;
  agentFolder?: string;
  sessionId?: string;
  tool?: string;
  role?: string;
  model?: string;
  startedAt: Date;
  isChildStarted: boolean;
}

const context: RunContext = { startedAt: new Date(), isChildStarted: false };

try {
  const positional: string[] = [];
  const options = new Map<string, string>();
  const commandLine = process.argv.slice(2);
  for (let index = 0; index < commandLine.length; index += 1) {
    if (commandLine[index].startsWith('--')) {
      options.set(commandLine[index], commandLine[index + 1]);
      index += 1;
    } else {
      positional.push(commandLine[index]);
    }
  }

  const [storyId, toolName, role, cwd, argsFile, outputPath] = positional;
  context.tool = toolName;
  context.role = role;
  context.model = options.get('--model');
  if (positional.length !== 6) {
    throw new Error(usage);
  }

  if (!isStoryId(storyId)) {
    throw new Error(`Story id "${storyId}" must match ^[a-z0-9][a-z0-9-]{0,63}$`);
  }

  const agentId = options.get('--agent-id') ?? randomUUID();
  if (!isAgentId(agentId)) {
    throw new Error(`--agent-id "${agentId}" must match ^[A-Za-z0-9-]{1,64}$`);
  }

  context.agentId = agentId;

  const story = (await listStories()).find(candidate => candidate.id === storyId);
  if (story === undefined) {
    throw new Error(`No story "${storyId}" with a Session: line in state.md under a configured story root`);
  }

  const sessionId = options.get('--session') ?? story.session;
  if (!isAgentId(sessionId)) {
    throw new Error(`--session "${sessionId}" must match ^[A-Za-z0-9-]{1,64}$`);
  }

  context.storyId = storyId;
  context.sessionId = sessionId;

  const { config: currentConfig } = await config.readConfig();
  const storyFolder = join(story.root, story.id);
  const checked = await checkLaunchRequest({ story: storyId, sessionId, tool: toolName, role, mode: 'headless', model: options.get('--model'), cwd, argsFile, outputPath }, currentConfig.storyRoots, storyFolder);
  const sentinel = roleProfiles[role].sentinel;
  const agentFolder = join(storyFolder, 'agents', agentId);
  await mkdir(agentFolder, { recursive: true });
  await assertRealPathUnder(agentFolder, story.root, 'The agent folder');
  context.storyFolder = storyFolder;
  context.agentFolder = agentFolder;
  context.model = checked.model;

  const prompt = await readFile(checked.argsFile, 'utf8');
  let fakePlan: FakeAgentPlan | undefined;
  try {
    fakePlan = readFakeAgentPlan(process.env, prompt);
  } catch (error) {
    diagnostics.warn('fake_agent_refused', { agentId, port: process.env.AIHUB_PORT ?? null, fakeAgentFlag: process.env.AIHUB_FAKE_AGENT ?? null, reason: error instanceof Error ? error.message : String(error), consequence: 'the runner fails before any child starts and writes a failed result.json' });
    throw error;
  }

  if (fakePlan !== undefined) {
    diagnostics.log('fake_agent_selected', { agentId, mode: fakePlan.mode, seconds: fakePlan.seconds, source: fakePlan.source, port: process.env.AIHUB_PORT, meaning: 'AIHUB_FAKE_AGENT is 1, so no claude or agy process is started; a node child stands in for the tool' });
  }

  if (fakePlan?.mode === 'throw') {
    diagnostics.log('fake_agent_throwing', { agentId, meaning: 'the runner throws on purpose; the catch below writes a failed result.json with exit runner error, and AiHub does not restart it' });
    throw new Error('fake agent: thrown on purpose (AIHUB_FAKE_AGENT, mode throw)');
  }

  const agentToken = process.env.AIHUB_AGENT_TOKEN;
  let identity: HeadlessIdentity | AgyHeadlessIdentity | undefined;
  if (agentToken !== undefined && checked.tool === 'claude') {
    const mcpConfigPath = join(agentFolder, 'mcp.json');
    const mcpConfig = { mcpServers: { aihub: { type: 'http', url: `http://127.0.0.1:${process.env.AIHUB_PORT ?? 4317}/mcp/agent`, timeout: 5000 } } };
    await writeFile(mcpConfigPath, JSON.stringify(mcpConfig, null, 2));
    const footer = `\n\n---\nYour AiHub identity: agentId ${agentId}, token ${agentToken}. The aihub tools report_progress, send_message, read_messages, list_agents and request_access take this token. Check read_messages at the start and before your final report. Never print the token in your output.\n`;
    identity = { mcpConfigPath, footer };
  } else if (agentToken !== undefined && checked.tool === 'agy') {
    identity = buildAgyIdentity(agentId, agentToken);
  }

  const fakeCommand = fakePlan === undefined ? undefined : buildFakeCommand(fakePlan);
  const command = fakeCommand ?? buildHeadlessCommand(checked.tool, checked.role, checked.model, prompt, identity);
  const executable = fakeCommand?.executable ?? execFileSync('where.exe', [checked.tool], { encoding: 'utf8' }).split(/\r?\n/)[0];
  const childEnv: Record<string, string> = {};
  const removedEnvNames: string[] = [];
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }

    if (name === 'CLAUDECODE' || name.startsWith('CLAUDE_')) {
      removedEnvNames.push(name);
    } else {
      childEnv[name] = value;
    }
  }

  const startedAt = new Date();
  context.startedAt = startedAt;
  await logRunEvent(storyFolder, storyId, 'logger', 'agent_started', {
    agentId,
    role,
    tool: checked.tool,
    model: checked.model,
    description: `${role} via ${checked.tool} (headless)`,
    startedAt: startedAt.toISOString(),
    parentSessionId: sessionId,
    sessionId,
    argv: [executable, ...command.loggedArgs],
    isPromptOnStdin: command.stdin !== undefined,
    promptCharacters: prompt.length,
    cwd: checked.cwd,
    argsFile: checked.argsFile,
    outputPath: checked.outputPath,
    agentFolder,
    runnerPid: process.pid,
    removedEnvNames,
    ...(fakePlan === undefined ? {} : { fake: { mode: fakePlan.mode, seconds: fakePlan.seconds } }),
    text: `${role} started via ${checked.tool} on ${checked.model}`,
  });

  const stdoutPath = join(agentFolder, 'stdout.txt');
  const stderrPath = join(agentFolder, 'stderr.txt');
  const stdoutDescriptor = openSync(stdoutPath, 'w');
  const stderrDescriptor = openSync(stderrPath, 'w');
  diagnostics.log('agent_child_spawn', { agentId, file: executable, args: command.loggedArgs, cwd: checked.cwd });
  diagnostics.detail('agent_child_spawn_env', () => ({ agentId, env: diagnostics.describeEnvDiff(process.env, childEnv) }));
  const child = spawn(executable, command.args, { cwd: checked.cwd, env: childEnv, shell: false, windowsHide: true, stdio: [command.stdin === undefined ? 'ignore' : 'pipe', stdoutDescriptor, stderrDescriptor] });
  closeSync(stdoutDescriptor);
  closeSync(stderrDescriptor);
  context.isChildStarted = child.pid !== undefined;
  const exited = new Promise<{ exitCode: number | null; signal: string | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
  });
  if (command.stdin !== undefined) {
    child.stdin!.on('error', error => {
      diagnostics.warn('agent_stdin_failed', { agentId, tool: checked.tool, executable, reason: String(error), action: 'the prompt may not have reached the tool; its exit and stdout still decide the verdict' });
    });
    child.stdin!.end(command.stdin);
  }

  const pidTemporaryPath = join(agentFolder, `pid.json.${randomUUID()}.tmp`);
  await writeFile(pidTemporaryPath, JSON.stringify({ agentId, runnerPid: process.pid, childPid: child.pid, startedAt: startedAt.toISOString(), argv: [executable, ...command.loggedArgs] }, null, 2));
  await rename(pidTemporaryPath, join(agentFolder, 'pid.json'));

  if (fakePlan?.mode === 'die') {
    await sleep(fakePlan.seconds * 1000);
    diagnostics.log('fake_agent_runner_dying', { agentId, seconds: fakePlan.seconds, childPid: child.pid, meaning: 'the runner kills its child and exits 1 with no result.json, like a crashed runner; AiHub sees a dead runner and restarts or adopts it' });
    child.kill();
    process.exit(1);
  }

  const { exitCode, signal } = await exited;
  const finishedAt = new Date();
  let verdict: Verdict;
  try {
    const stdoutText = await readFile(stdoutPath, 'utf8');
    verdict = checked.tool === 'claude' || fakePlan !== undefined ? judgeClaudeOutput(stdoutText, sentinel) : judgeAgyOutput(stdoutText, sentinel);
  } catch (error) {
    const stderrText = await readFile(stderrPath, 'utf8');
    verdict = {
      response: '',
      denials: [],
      reasons: [`stdout could not be read as ${checked.tool} output: ${String(error)}`, `stderr: ${stderrText.slice(0, 500)}`],
      tokens: { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 },
    };
  }

  if (verdict.response !== '') {
    await writeOutputFile(checked.outputPath, storyFolder, verdict.response);
  }

  let costUsd = verdict.costUsd;
  if (costUsd === undefined && verdict.model !== undefined && Object.hasOwn(currentConfig.prices, verdict.model)) {
    const price = currentConfig.prices[verdict.model];
    costUsd = (verdict.tokens.input * price.input + verdict.tokens.output * price.output + verdict.tokens.cacheRead * price.cacheRead) / tokensPerMillion;
  }

  const isOutputPresent = verdict.response !== '' && (await stat(checked.outputPath)).size > 0;
  const result: AgentResult = {
    agentId,
    tool: checked.tool,
    role,
    model: checked.model,
    state: verdict.reasons.length === 0 ? 'finished' : 'failed',
    exitCode,
    signal,
    isOutputPresent,
    denials: verdict.denials,
    reasons: verdict.reasons,
    tokens: verdict.tokens,
    costUsd,
    conversationId: verdict.conversationId,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationSeconds: Math.round((finishedAt.getTime() - startedAt.getTime()) / 1000),
  };
  const temporaryPath = join(agentFolder, `result.json.${randomUUID()}.tmp`);
  await writeFile(temporaryPath, JSON.stringify(result, null, 2));
  await rename(temporaryPath, join(agentFolder, 'result.json'));

  await logRunEvent(storyFolder, storyId, 'logger', 'agent_finished', {
    agentId,
    role,
    tool: checked.tool,
    model: verdict.model ?? checked.model,
    description: `${role} via ${checked.tool} (headless)`,
    parentSessionId: sessionId,
    state: result.state,
    exit: { exitCode, signal },
    tokens: verdict.tokens,
    costUsd,
    reasons: verdict.reasons,
    denials: verdict.denials,
    isOutputPresent,
    outputPath: checked.outputPath,
    conversationId: verdict.conversationId,
    durationSeconds: result.durationSeconds,
    agentFolder,
    text: `${role} ${result.state} (exit ${exitCode}): ${verdict.reasons.join('; ') || 'no problems found'}`,
  });
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  await writeRunnerFailure(error);
  process.exit(1);
}

// C4: an agy run gets the same identity footer as a claude run, naming the account-wide `aihub-agent` MCP server
// (agy has no per-run MCP config). That registration points at port 4317, so on any other port (a snapshot) the
// token would be one the 4317 AiHub never issued: the run then gets no identity and reports in its text only.
function buildAgyIdentity(agentId: string, agentToken: string): AgyHeadlessIdentity | undefined {
  const runnerPort = Number(process.env.AIHUB_PORT ?? agyAgentServerPort);
  if (runnerPort !== agyAgentServerPort) {
    diagnostics.warn('agy_identity_skipped', { agentId, runnerPort, registeredPort: agyAgentServerPort, serverName: agyAgentServerName, reason: `agy reaches AiHub only through the account-wide ${agyAgentServerName} registration on port ${agyAgentServerPort}, which does not know a token issued on port ${runnerPort}`, consequence: 'the agy run starts without the identity footer and the agent tools; it reports access needs under ACCESS REQUESTS' });
    return undefined;
  }

  const footer = `\n\n---\nYour AiHub identity: agentId ${agentId}, token ${agentToken}. The tools report_progress, send_message, read_messages, list_agents and request_access of the ${agyAgentServerName} MCP server take this token. Check read_messages at the start and before your final report. Never print the token in your output.\n`;
  diagnostics.log('agy_identity_added', { agentId, runnerPort, serverName: agyAgentServerName, allowRules: agyAgentToolRules, footerCharacters: footer.length, meaning: 'the agy prompt ends with the identity footer and --settings allows the five agent tools for this run only' });
  return { footer };
}

// Writes a failed result.json for a runner error, unless the folder is unknown (the error came before the
// agent folder was made, so there is nowhere safe to write) or a result is already there.
async function writeRunnerFailure(error: unknown): Promise<void> {
  const reason = `the runner failed${context.isChildStarted ? ' after the tool ran' : ' before the tool ran'}: ${error instanceof Error ? error.message : String(error)}`;
  if (context.agentFolder === undefined || context.agentId === undefined) {
    diagnostics.warn('runner_failure_not_recorded', { agentId: context.agentId, storyId: context.storyId, reason, why: 'the agent folder is not known yet, so no result.json can be written; AiHub will restart the runner once and then mark it failed' });
    return;
  }

  const resultPath = join(context.agentFolder, 'result.json');
  if (existsSync(resultPath)) {
    diagnostics.warn('runner_failure_after_result', { agentId: context.agentId, resultPath, reason, why: 'result.json is already written, so the earlier verdict stands' });
    return;
  }

  const finishedAt = new Date();
  const result: AgentResult = {
    agentId: context.agentId,
    tool: context.tool as AgentResult['tool'],
    role: context.role ?? 'unknown',
    model: context.model ?? 'unknown',
    state: 'failed',
    exitCode: null,
    signal: null,
    isOutputPresent: false,
    denials: [],
    reasons: [reason],
    tokens: { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 },
    startedAt: context.startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationSeconds: Math.round((finishedAt.getTime() - context.startedAt.getTime()) / 1000),
  };

  try {
    const temporaryPath = join(context.agentFolder, `result.json.${randomUUID()}.tmp`);
    await writeFile(temporaryPath, JSON.stringify(result, null, 2));
    await rename(temporaryPath, resultPath);
    diagnostics.warn('runner_failure_recorded', { agentId: context.agentId, resultPath, reason, isChildStarted: context.isChildStarted, consequence: 'AiHub finishes the record as failed from this result.json and does not restart the runner' });
  } catch (writeError) {
    diagnostics.warn('runner_failure_write_failed', { agentId: context.agentId, resultPath, reason, writeError: String(writeError), consequence: 'AiHub will restart the runner once and then mark it failed' });
    return;
  }

  if (context.storyFolder !== undefined && context.storyId !== undefined) {
    try {
      await logRunEvent(context.storyFolder, context.storyId, 'logger', 'agent_finished', {
        agentId: context.agentId,
        role: result.role,
        tool: result.tool,
        model: result.model,
        description: `${result.role} via ${result.tool} (headless)`,
        parentSessionId: context.sessionId,
        state: 'failed',
        exit: 'runner error',
        reasons: result.reasons,
        agentFolder: context.agentFolder,
        text: `${result.role} failed: ${reason}`,
      });
    } catch (logError) {
      diagnostics.warn('runner_failure_event_not_logged', { agentId: context.agentId, logError: String(logError), consequence: 'result.json is written, so the record still finishes as failed; only the run log lacks this agent_finished line' });
    }
  }
}
