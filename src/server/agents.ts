import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertRealPathUnder, buildVisibleArgs, checkLaunchRequest, findResponseProblems, isAgentId, isProcessId, isProcessStartTime, parseAgentResult, resolveOutputPath, roleProfiles, writeOutputFile } from './agentProfiles.ts';
import type { LaunchRequest } from './agentProfiles.ts';
import { pathExists } from './asyncFs.ts';
import * as config from './config.ts';
import { checkpointCostCache, readCost } from './cost.ts';
import { pruneIdleCaches } from './idleCaches.ts';
import * as diagnostics from './diagnostics.ts';
import { isSameStartTime, killTree, readProcessLiveness, readProcessStartTime, readProcessStartTimes, startTimeToleranceMilliseconds } from './processes.ts';
import type { KillOutcome, ProcessProbe } from './processes.ts';
import { findLastAgentEvents, isResumedAfterFinish, logEvidence, logRunEvent, readRunEvents, readRunId } from './runLog.ts';
import { agyDirectCommand, agyTranscriptPath, findLastConversationId, readFinalResponse } from './sources/agySource.ts';
import { findAgentTranscriptPath, listSessionsShared } from './sources/claudeSource.ts';
import * as stories from './stories.ts';
import * as terminals from './terminals.ts';
import type { ToolName } from './sources/sessionSource.ts';
import type { TokenTotals } from './cost.ts';

export type AgentState = 'running' | 'finished' | 'failed' | 'ended (parent gone)' | 'ended (AiHub restarted)';
export type AgentKind = 'subagent' | 'headless' | 'visible';

export interface AgentRecord {
  agentId: string;
  story: string;
  sessionId: string;
  kind: 'headless' | 'visible';
  tool: ToolName;
  role: string;
  model?: string;
  cwd: string;
  argsFile: string;
  outputPath: string;
  pid: number;
  pidStartTime?: string;
  runnerSpawnedAt?: string;
  state: AgentState;
  startedAt: string;
  lastActivityAt: string;
  finishedAt?: string;
  exitCode?: number;
  isOutputPresent?: boolean;
  denials?: string[];
  restartCount: number;
  summary: string;
  tokens?: TokenTotals;
  costUsd?: number;
  conversationId?: string;
}

export interface AgentStatus {
  agentId: string;
  kind: AgentKind;
  story: string;
  sessionId: string;
  role: string;
  state: AgentState;
  summary: string;
  startedAt: string;
  silentForSeconds: number;
  tool?: ToolName;
  model?: string;
  pid?: number;
  exitCode?: number;
  isOutputPresent?: boolean;
  denials?: string[];
}

const maxSummaryCharacters = 160;
const repoFolder = join(import.meta.dirname, '..', '..');
const registryFolder = join(repoFolder, 'data');
// Each AiHub port has its own registry, so two instances (for example a snapshot on another port) never
// reconcile, restart or kill each other's agents.
const serverPort = Number(process.env.AIHUB_PORT ?? 4317);
const registryPath = join(registryFolder, `agents-${serverPort}.json`);
const badRegistryPath = `${registryPath}.bad`;
const finishedRecordKeepDays = 14;
const millisecondsPerDay = 24 * 60 * 60 * 1000;
const pruneEveryMilliseconds = 60 * 60 * 1000;
let lastPruneMilliseconds = 0;
const runnerPath = join(repoFolder, 'scripts', 'run-agent.ts');
const reconcileMilliseconds = 5000;
const maxRestartCount = 1;
const adoptionWindowMilliseconds = 60_000;
const agentStateNames: AgentState[] = ['running', 'finished', 'failed', 'ended (parent gone)', 'ended (AiHub restarted)'];
const activityPersistMilliseconds = 60_000;
const startTimeReconfirmMilliseconds = 60_000;
const recordsById = new Map<string, AgentRecord>();
const startTimeConfirmationsById = new Map<string, { pid: number; startTime: string; confirmedMilliseconds: number }>();
let writeChain: Promise<void> = Promise.resolve();
let lastRegistryWriteMilliseconds = 0;

export { isAgentId };

export class LaunchRefusedError extends Error {}

export function shortSummary(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  return singleLine.length <= maxSummaryCharacters ? singleLine : `${singleLine.slice(0, maxSummaryCharacters - 3)}...`;
}

function writeRegistry(detail: Record<string, unknown>): Promise<void> {
  lastRegistryWriteMilliseconds = Date.now();
  writeChain = writeChain.then(async () => {
    const temporaryPath = `${registryPath}.${randomUUID()}.tmp`;
    await mkdir(registryFolder, { recursive: true });
    await writeFile(temporaryPath, JSON.stringify([...recordsById.values()]));
    await rename(temporaryPath, registryPath);
    diagnostics.detail('agents_registry_written', { registryPath, temporaryPath, recordCount: recordsById.size, ...detail });
  });
  return writeChain;
}

// Finished records older than the keep limit are dropped, so the registry and every /api/sessions poll stay
// small. Their run-log events and agent folders are kept; only AiHub's in-memory card goes.
async function pruneFinishedRecords(trigger: string): Promise<void> {
  const nowMilliseconds = Date.now();
  lastPruneMilliseconds = nowMilliseconds;
  const cutoffMilliseconds = nowMilliseconds - finishedRecordKeepDays * millisecondsPerDay;
  const prunedRecords: { agentId: string; story: string; state: AgentState; endedAt: string }[] = [];
  for (const record of recordsById.values()) {
    if (record.state === 'running') {
      continue;
    }

    const endedAt = record.finishedAt ?? record.lastActivityAt;
    const endedMilliseconds = Date.parse(endedAt);
    if (Number.isFinite(endedMilliseconds) && endedMilliseconds < cutoffMilliseconds) {
      prunedRecords.push({ agentId: record.agentId, story: record.story, state: record.state, endedAt });
    }
  }

  if (prunedRecords.length === 0) {
    diagnostics.log('agents_registry_prune_none', { trigger, recordCount: recordsById.size, finishedRecordKeepDays });
    return;
  }

  for (const prunedRecord of prunedRecords) {
    recordsById.delete(prunedRecord.agentId);
  }

  diagnostics.log('agents_registry_pruned', { trigger, prunedCount: prunedRecords.length, remainingCount: recordsById.size, finishedRecordKeepDays, cutoff: new Date(cutoffMilliseconds).toISOString(), prunedRecords });
  await writeRegistry({ reason: `pruned ${prunedRecords.length} finished record(s) (${trigger})` });
}

async function loadRegistry(): Promise<void> {
  if (await pathExists(registryPath)) {
    const text = await readFile(registryPath, 'utf8');
    let records: AgentRecord[] | undefined;
    let problem = '';
    try {
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) {
        problem = 'the top level is not a list';
      } else if (!parsed.every(entry => typeof entry === 'object' && entry !== null && isAgentId(entry.agentId) && agentStateNames.includes(entry.state))) {
        problem = 'an entry is not an object with a valid agentId and state';
      } else {
        records = parsed;
      }
    } catch (error) {
      problem = `invalid JSON: ${String(error)}`;
    }

    if (records === undefined) {
      await rename(registryPath, badRegistryPath);
      diagnostics.warn('agents_registry_invalid', { registryPath, keptAsidePath: badRegistryPath, bytes: text.length, problem, action: 'started with an empty registry; the bad file was renamed so the next save does not overwrite it' });
    } else {
      for (const record of records) {
        recordsById.set(record.agentId, record);
      }
    }
  }

  diagnostics.log('agents_registry_loaded', { registryPath, serverPort, recordCount: recordsById.size });
  await pruneFinishedRecords('boot');
}

export const bootReady: Promise<void> = loadRegistry();

export function saveRecord(record: AgentRecord): Promise<void> {
  recordsById.set(record.agentId, record);
  return writeRegistry({ savedAgentId: record.agentId, savedState: record.state });
}

export function getRecord(agentId: string): AgentRecord | undefined {
  return recordsById.get(agentId);
}

export function listRecords(): AgentRecord[] {
  return [...recordsById.values()];
}

export function recordToStatus(record: AgentRecord): AgentStatus {
  const isRunning = record.state === 'running';
  return {
    agentId: record.agentId,
    kind: record.kind,
    story: record.story,
    sessionId: record.sessionId,
    role: record.role,
    state: record.state,
    summary: shortSummary(record.summary),
    startedAt: record.startedAt,
    silentForSeconds: isRunning ? Math.round((Date.now() - Date.parse(record.lastActivityAt)) / 1000) : 0,
    tool: record.tool,
    model: record.model,
    pid: record.pid,
    exitCode: record.exitCode,
    isOutputPresent: record.isOutputPresent,
    denials: record.denials,
  };
}

export async function getAgentStatus(agentId: string): Promise<AgentStatus | undefined> {
  await bootReady;
  const record = recordsById.get(agentId);
  return record === undefined ? undefined : recordToStatus(record);
}

export async function listAgentStatuses(storyId: string, sessionId?: string): Promise<AgentStatus[]> {
  await bootReady;
  const story = (await stories.listStories()).find(candidate => candidate.id === storyId);
  if (story === undefined) {
    diagnostics.detail('agent_status_unknown_story', { story: storyId, sessionId, result: 'an empty list', reason: 'no story with this id and a Session: line in state.md under a configured story root; the caller may be asking before state.md is written' });
    return [];
  }

  const statuses: AgentStatus[] = [];
  const registryAgentIds = new Set(listRecords().map(record => record.agentId));

  for (const record of listRecords().filter(candidate => candidate.story === storyId && (sessionId === undefined || candidate.sessionId === sessionId))) {
    statuses.push(recordToStatus(record));
  }

  if (sessionId !== undefined && sessionId !== story.session) {
    return statuses;
  }

  const events = (await readRunEvents(join(story.root, story.id))).flatMap(run => run.events);
  const lastEventByAgentId = findLastAgentEvents(events);
  const session = (await listSessionsShared()).find(candidate => candidate.sessionId === story.session);
  if (session !== undefined) {
    for (const agent of session.agents.filter(candidate => !registryAgentIds.has(candidate.agentId))) {
      const transcriptPath = await findAgentTranscriptPath(session.sessionId, agent.agentId);
      let lastActivityMilliseconds = agent.startedAt;
      if (transcriptPath !== undefined) {
        try {
          lastActivityMilliseconds = (await stat(transcriptPath)).mtimeMs;
        } catch {
          // No transcript file yet (or it cannot be read): the agent's start time stands in, as before.
        }
      }

      const lastEvent = lastEventByAgentId.get(agent.agentId);
      const isLoggedFinished = lastEvent?.kind === 'agent_finished';
      const isRunning = isLoggedFinished ? isResumedAfterFinish(lastEvent, agent.isFinished, lastActivityMilliseconds) : !agent.isFinished;
      const finishedState: AgentState = isLoggedFinished && lastEvent?.state === 'failed' ? 'failed' : 'finished';
      if (isRunning === agent.isFinished) {
        diagnostics.detail('agent_status_metadata_overridden', { story: storyId, sessionId: session.sessionId, agentId: agent.agentId, isMetadataFinished: agent.isFinished, lastEventKind: lastEvent?.kind, lastEventAt: lastEvent?.ts, lastEndStatus: lastEvent?.endStatus, lastActivityAt: new Date(lastActivityMilliseconds).toISOString(), isRunning, reason: isRunning ? 'the transcript was written after the logged agent_finished, so the agent was resumed and counts as running' : 'the run log has agent_finished for this agent and no transcript write after it, so the agent counts as finished although Claude Code left its metadata at finished:false (a resumed agent stopped with TaskStop)' });
      }

      statuses.push({
        agentId: agent.agentId,
        kind: 'subagent',
        story: storyId,
        sessionId: session.sessionId,
        role: agent.roleName ?? agent.agentType,
        state: isRunning ? 'running' : finishedState,
        summary: shortSummary(agent.description),
        startedAt: new Date(agent.startedAt).toISOString(),
        silentForSeconds: isRunning ? Math.round((Date.now() - lastActivityMilliseconds) / 1000) : 0,
      });
    }

    return statuses;
  }

  for (const event of events.filter(candidate => candidate.kind === 'agent_started' && candidate.parentSessionId === story.session && !registryAgentIds.has(String(candidate.agentId)))) {
    const lastEvent = lastEventByAgentId.get(String(event.agentId));
    statuses.push({
      agentId: String(event.agentId),
      kind: 'subagent',
      story: storyId,
      sessionId: story.session,
      role: String(event.role),
      state: lastEvent?.kind === 'agent_finished' ? (lastEvent.state === 'failed' ? 'failed' : 'finished') : 'ended (parent gone)',
      summary: shortSummary(String(event.description)),
      startedAt: String(event.startedAt),
      silentForSeconds: 0,
    });
  }

  return statuses;
}

type CheckedLaunch = Awaited<ReturnType<typeof checkLaunchRequest>>;

async function findStory(storyId: string): Promise<stories.StoryState> {
  if (!stories.isStoryId(storyId)) {
    throw new Error(`Story id "${storyId}" must match ^[a-z0-9][a-z0-9-]{0,63}$`);
  }

  const story = (await stories.listStories()).find(candidate => candidate.id === storyId);
  if (story === undefined) {
    throw new Error(`No story "${storyId}" with a Session: line in state.md under a configured story root`);
  }

  return story;
}

function assertRecordForUse(record: AgentRecord): void {
  if (!isAgentId(record.agentId) || !isAgentId(record.sessionId) || !stories.isStoryId(record.story)) {
    throw new Error(`Registry record has an invalid agentId "${String(record.agentId)}", sessionId "${String(record.sessionId)}" or story "${String(record.story)}".`);
  }

  if (!isProcessId(record.pid)) {
    throw new Error(`Registry record ${record.agentId} has pid ${String(record.pid)}, which is not a positive integer.`);
  }

  if (record.pidStartTime !== undefined && !isProcessStartTime(record.pidStartTime)) {
    throw new Error(`Registry record ${record.agentId} has start time "${String(record.pidStartTime)}", which is not an ISO UTC time.`);
  }
}

async function finishRecord(record: AgentRecord, state: AgentState, summary: string, fields: Partial<AgentRecord> = {}): Promise<void> {
  Object.assign(record, fields, { state, summary, finishedAt: new Date().toISOString() });
  await saveRecord(record);
}

export type RunnerRegistrar = (record: AgentRecord) => Promise<string>;

let registerRunner: RunnerRegistrar | undefined;

export function setRunnerRegistrar(registrar: RunnerRegistrar): void {
  registerRunner = registrar;
}

async function registerRunnerToken(record: AgentRecord): Promise<string> {
  if (registerRunner === undefined) {
    throw new Error(`No runner registrar is set, so run ${record.agentId} cannot get an agent identity. main.ts calls setRunnerRegistrar before it starts the server.`);
  }

  return await registerRunner(record);
}

async function spawnRunner(record: AgentRecord, checked: CheckedLaunch, agentToken: string): Promise<number> {
  const args = [runnerPath, record.story, checked.tool, checked.role, checked.cwd, checked.argsFile, checked.outputPath, '--model', checked.model, '--agent-id', record.agentId, '--session', record.sessionId];
  const runnerEnv = { ...process.env, AIHUB_AGENT_ID: record.agentId, AIHUB_AGENT_TOKEN: agentToken, AIHUB_PORT: String(serverPort) };
  const child = spawn(process.execPath, args, { cwd: repoFolder, env: runnerEnv, detached: true, stdio: 'ignore', windowsHide: true, shell: false });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  record.runnerSpawnedAt = new Date().toISOString();
  diagnostics.log('agent_runner_spawned', { agentId: record.agentId, runnerPid: child.pid, runnerSpawnedAt: record.runnerSpawnedAt, file: process.execPath, args, cwd: repoFolder });
  return child.pid as number;
}

const startTimesInFlight = new Set<string>();
const killsInFlight = new Set<string>();
const launchesInFlight = new Set<string>();
const reconcilesInFlight = new Map<string, Promise<void>>();

async function recordStartTime(record: AgentRecord): Promise<void> {
  startTimesInFlight.add(record.agentId);
  try {
    const probe = await readProcessStartTime(record.pid);
    if (probe.status === 'running') {
      record.pidStartTime = probe.startTime;
      await saveRecord(record);
      diagnostics.log('agent_start_time_recorded', { agentId: record.agentId, pid: record.pid, pidStartTime: probe.startTime });
    } else {
      diagnostics.warn('agent_start_time_not_recorded', { agentId: record.agentId, pid: record.pid, probeStatus: probe.status, reason: probe.status === 'unknown' ? probe.reason : 'the process was already gone', action: 'the record stays running without a start time; the reconciler adopts the process once it can read it, or restarts it if it is gone' });
    }
  } catch (error) {
    diagnostics.warn('agent_start_time_failed', { agentId: record.agentId, story: record.story, pid: record.pid, reason: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'the record stays running without a start time; the reconciler adopts the process once it can read it, or restarts it if it is gone' });
  } finally {
    startTimesInFlight.delete(record.agentId);
  }
}

async function finishVisible(record: AgentRecord, story: stories.StoryState, checked: CheckedLaunch, exit: { exitCode: number; signal: number | undefined }): Promise<void> {
  if (record.state !== 'running') {
    return;
  }

  if (killsInFlight.has(record.agentId)) {
    diagnostics.log('agent_visible_finish_skipped_kill_in_flight', { agentId: record.agentId, story: record.story, exit, reason: 'killRecord is finishing this record, so the pty exit does not finish it a second time' });
    return;
  }

  const reasons: string[] = [];
  let response = '';
  let tokens: TokenTotals | undefined;
  let costUsd: number | undefined;
  const conversationId = await findLastConversationId(checked.cwd, Date.parse(record.startedAt));
  if (conversationId === undefined) {
    reasons.push(`last_conversations.json has no conversation for ${checked.cwd} written since this run started`);
  } else {
    response = await readFinalResponse(conversationId);
    const { config: currentConfig } = await config.readConfig();
    const cost = await readCost(agyTranscriptPath(conversationId), 'agy', currentConfig.prices);
    tokens = cost.tokens;
    costUsd = cost.costUsd;
  }

  reasons.push(...findResponseProblems(response, roleProfiles[checked.role].sentinel));
  if (response !== '') {
    await writeOutputFile(checked.outputPath, join(story.root, story.id), response);
  }

  const state: AgentState = reasons.length === 0 ? 'finished' : 'failed';
  await finishRecord(record, state, reasons.join('; ') || 'finished', { exitCode: exit.exitCode, isOutputPresent: response !== '', denials: [], tokens, costUsd, conversationId });
  await logRunEvent(join(story.root, story.id), story.id, 'aihub', 'agent_finished', {
    agentId: record.agentId,
    role: record.role,
    tool: record.tool,
    model: record.model,
    description: `${record.role} via ${record.tool} (visible)`,
    parentSessionId: record.sessionId,
    state,
    exit,
    tokens,
    costUsd,
    reasons,
    isOutputPresent: response !== '',
    outputPath: checked.outputPath,
    conversationId,
    text: `${record.role} ${state} (exit ${exit.exitCode}): ${reasons.join('; ') || 'no problems found'}`,
  });
}

export async function launchAgent(request: LaunchRequest): Promise<{ agentId: string; pid: number }> {
  await bootReady;
  if (!isAgentId(request.sessionId)) {
    throw new Error(`sessionId "${String(request.sessionId)}" must match ^[A-Za-z0-9-]{1,64}$`);
  }

  const story = await findStory(request.story);
  const storyFolder = join(story.root, story.id);
  await readRunId(storyFolder);
  const { config: currentConfig } = await config.readConfig();
  const checked = await checkLaunchRequest(request, currentConfig.storyRoots, storyFolder);
  const runningDuplicate = listRecords().find(candidate => candidate.state === 'running' && candidate.story === story.id && String(candidate.outputPath).toLowerCase() === checked.outputPath.toLowerCase());
  if (runningDuplicate !== undefined) {
    throw new LaunchRefusedError(`Refused: agent ${runningDuplicate.agentId} is already running for story ${story.id} with output ${checked.outputPath}. Call agent_status instead of launching again.`);
  }

  const now = new Date().toISOString();
  const record: AgentRecord = {
    agentId: randomUUID(),
    story: story.id,
    sessionId: request.sessionId,
    kind: checked.mode,
    tool: checked.tool,
    role: checked.role,
    model: checked.model,
    cwd: checked.cwd,
    argsFile: checked.argsFile,
    outputPath: checked.outputPath,
    pid: 0,
    state: 'running',
    startedAt: now,
    lastActivityAt: now,
    restartCount: 0,
    summary: `${checked.role} via ${checked.tool} (${checked.mode}) on ${checked.model}`,
  };
  recordsById.set(record.agentId, record);
  launchesInFlight.add(record.agentId);

  try {
    // Saved with pid 0 before the spawn, so an AiHub that dies between the spawn and the next save still has a
    // record at boot and finds the runner through pid.json instead of losing it (and a relaunch duplicating it).
    record.runnerSpawnedAt = now;
    await saveRecord(record);
    const savedDetails = { agentId: record.agentId, mode: checked.mode, runnerSpawnedAt: record.runnerSpawnedAt };
    await logEvidence(storyFolder, story.id, 'agent_record_saved_before_spawn', savedDetails, { ...savedDetails, story: story.id });
    if (checked.mode === 'headless') {
      record.pid = await spawnRunner(record, checked, await registerRunnerToken(record));
    } else {
      const prompt = await readFile(checked.argsFile, 'utf8');
      const visibleCommand = buildVisibleArgs(checked.role, checked.model, prompt);
      const command = agyDirectCommand(visibleCommand.args);
      const terminal = await terminals.launch(command, checked.cwd, 'agy', {
        loggedArgs: visibleCommand.loggedArgs,
        agentId: record.agentId,
        parentSessionId: record.sessionId,
        onExit: exit => {
          finishVisible(record, story, checked, exit).catch(error => {
            diagnostics.warn('agent_visible_finish_failed', { agentId: record.agentId, story: story.id, outputPath: checked.outputPath, cwd: checked.cwd, exit, reason: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'the record stays running until the next AiHub boot marks it ended; re-run it from its card' });
          });
        },
        onData: () => {
          record.lastActivityAt = new Date().toISOString();
        },
      });
      record.pid = terminal.pid;
      await logRunEvent(storyFolder, story.id, 'aihub', 'agent_started', {
        agentId: record.agentId,
        role: record.role,
        tool: record.tool,
        model: record.model,
        description: `${record.role} via ${record.tool} (visible)`,
        startedAt: now,
        parentSessionId: record.sessionId,
        argv: [command.file, ...visibleCommand.loggedArgs],
        promptCharacters: prompt.length,
        cwd: checked.cwd,
        argsFile: checked.argsFile,
        outputPath: checked.outputPath,
        ptyPid: terminal.pid,
        text: `${record.role} started visibly via ${record.tool} on ${checked.model}`,
      });
    }
  } catch (error) {
    launchesInFlight.delete(record.agentId);
    await finishRecord(record, 'failed', shortSummary(`launch failed: ${String(error)}`));
    throw error;
  }

  await saveRecord(record);
  void recordStartTime(record);
  launchesInFlight.delete(record.agentId);
  diagnostics.log('agent_launched', { agentId: record.agentId, story: story.id, sessionId: record.sessionId, tool: checked.tool, role: checked.role, mode: checked.mode, model: checked.model, cwd: checked.cwd, argsFile: checked.argsFile, outputPath: checked.outputPath, agentPid: record.pid });
  return { agentId: record.agentId, pid: record.pid };
}

export async function killAgent(agentId: string, reason: string): Promise<KillOutcome> {
  await bootReady;
  const record = getRecord(agentId);
  if (record === undefined) {
    throw new Error(`No agent ${agentId} in the registry.`);
  }

  if (record.state === 'running' && record.pid === 0) {
    const outcome = { isKilled: false, isRefused: true, detail: `Refused: agent ${agentId} is starting and its runner pid is not known yet. Try again in a few seconds.` };
    diagnostics.warn('agent_kill_refused_unspawned', { agentId, reason, runnerSpawnedAt: record.runnerSpawnedAt, detail: outcome.detail });
    return outcome;
  }

  assertRecordForUse(record);
  if (record.state !== 'running') {
    throw new Error(`Agent ${agentId} is ${record.state}, not running.`);
  }

  killsInFlight.add(agentId);
  try {
    await reconcilesInFlight.get(agentId);
    return await killRecord(record, reason);
  } finally {
    killsInFlight.delete(agentId);
  }
}

async function killRecord(record: AgentRecord, reason: string): Promise<KillOutcome> {
  const agentId = record.agentId;
  diagnostics.log('agent_kill_started', { agentId, pid: record.pid, pidStartTime: record.pidStartTime, reason, note: 'reconciler restarts for this agent are blocked until the kill finishes' });
  let story: stories.StoryState | undefined;
  try {
    story = await findStory(record.story);
  } catch (error) {
    diagnostics.warn('agent_kill_story_missing', { agentId, story: record.story, reason: String(error), action: 'the kill goes ahead and the record is finished, but no agent_finished event can be logged because the story folder is unknown' });
  }

  const outcome = await killTree(record.pid, record.pidStartTime);
  if (outcome.isRefused) {
    diagnostics.warn('agent_kill_refused_record_kept_running', { agentId, pid: record.pid, pidStartTime: record.pidStartTime, reason, detail: outcome.detail, action: 'the record stays running because the process may still be alive; no result is recorded' });
    return outcome;
  }

  await finishRecord(record, 'failed', shortSummary(`killed (${reason}): ${outcome.detail}`));
  if (story !== undefined) {
    await logRunEvent(join(story.root, story.id), story.id, 'aihub', 'agent_finished', {
      agentId,
      role: record.role,
      tool: record.tool,
      model: record.model,
      description: `${record.role} via ${record.tool} (${record.kind})`,
      parentSessionId: record.sessionId,
      state: 'failed',
      exit: 'killed',
      tokens: record.tokens,
      costUsd: record.costUsd,
      reasons: [`killed (${reason})`, outcome.detail],
      text: `${record.role} killed (${reason}): ${outcome.detail}`,
    });
  }

  return outcome;
}

export async function rerunAgent(agentId: string): Promise<{ agentId: string; pid: number }> {
  await bootReady;
  const record = getRecord(agentId);
  if (record === undefined) {
    throw new Error(`No agent ${agentId} in the registry.`);
  }

  if (record.state === 'running') {
    throw new Error(`Agent ${agentId} is still running.`);
  }

  return await launchAgent({ story: record.story, sessionId: record.sessionId, tool: record.tool, role: record.role, mode: record.kind, model: record.model, cwd: record.cwd, argsFile: record.argsFile, outputPath: record.outputPath });
}

export function listRunningHeadless(): AgentRecord[] {
  return listRecords().filter(record => record.state === 'running' && record.kind === 'headless');
}

export async function killRunningHeadless(reason: string): Promise<void> {
  await bootReady;
  for (const record of listRunningHeadless()) {
    try {
      const outcome = await killAgent(record.agentId, reason);
      diagnostics.log('agent_kill_on_shutdown', { agentId: record.agentId, isKilled: outcome.isKilled, detail: outcome.detail });
    } catch (error) {
      diagnostics.warn('agent_kill_on_shutdown_failed', { agentId: record.agentId, story: record.story, pid: record.pid, reason: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'the loop goes on to the next running agent' });
    }
  }
}

async function finaliseFromResult(record: AgentRecord, agentFolder: string, story: stories.StoryState): Promise<void> {
  await assertRealPathUnder(agentFolder, story.root, 'The agent folder');
  const result = parseAgentResult(await readFile(join(agentFolder, 'result.json'), 'utf8'));
  const outputPath = await resolveOutputPath(record.outputPath, join(story.root, story.id));
  let isOutputPresent = false;
  try {
    isOutputPresent = (await stat(outputPath)).size > 0;
  } catch {
    isOutputPresent = false;
  }

  await finishRecord(record, result.state, result.reasons.join('; ') || 'finished', {
    exitCode: result.exitCode ?? undefined,
    isOutputPresent,
    denials: result.denials,
    tokens: result.tokens,
    costUsd: result.costUsd,
    conversationId: result.conversationId,
  });
}

// A record saved with pid 0 whose launch or restart is not in flight in this process: AiHub died between saving
// it and spawning the runner, or between the spawn and the save of the runner pid. The runner writes pid.json
// once its tool starts, so pid.json tells which case it was.
async function reconcileUnspawned(record: AgentRecord, isBoot: boolean): Promise<void> {
  const story = await findStory(record.story);
  const storyFolder = join(story.root, story.id);
  if (record.kind === 'visible') {
    await finishRecord(record, 'ended (AiHub restarted)', 'AiHub stopped while this visible run was starting');
    diagnostics.warn('agent_unspawned_visible_ended', { agentId: record.agentId, isBoot, reason: 'a visible run has no pid.json to find it by; its terminal, if any, closed with AiHub' });
    return;
  }

  const agentFolder = join(storyFolder, 'agents', record.agentId);
  if (await pathExists(join(agentFolder, 'result.json'))) {
    await finaliseFromResult(record, agentFolder, story);
    diagnostics.log('agent_unspawned_finished_from_result', { agentId: record.agentId, isBoot });
    return;
  }

  const pidPath = join(agentFolder, 'pid.json');
  if (await pathExists(pidPath)) {
    await assertRealPathUnder(agentFolder, story.root, 'The agent folder');
    const pidFile = JSON.parse(await readFile(pidPath, 'utf8'));
    if (pidFile.agentId === record.agentId && isProcessId(pidFile.runnerPid)) {
      record.pid = pidFile.runnerPid;
      await saveRecord(record);
      diagnostics.warn('agent_unspawned_runner_found', { agentId: record.agentId, isBoot, runnerPid: pidFile.runnerPid, runnerSpawnedAt: record.runnerSpawnedAt, action: 'the record takes the runner pid from pid.json; the next tick adopts it if its start time is within the adoption window, or treats it as dead' });
      return;
    }

    diagnostics.warn('agent_unspawned_pid_file_rejected', { agentId: record.agentId, pidFileAgentId: pidFile.agentId, pidFileRunnerPid: pidFile.runnerPid, reason: 'pid.json does not name this agent or a valid pid' });
  }

  const spawnedAt = record.runnerSpawnedAt ?? record.startedAt;
  const waitedMilliseconds = Date.now() - Date.parse(spawnedAt);
  if (waitedMilliseconds <= adoptionWindowMilliseconds) {
    diagnostics.detail('agent_unspawned_waiting', { agentId: record.agentId, isBoot, spawnedAtUsed: spawnedAt, waitedMilliseconds, adoptionWindowMilliseconds, action: 'no pid.json yet; a runner that started writes it within seconds, so the record is checked again on the next tick' });
    return;
  }

  const reason = `no runner was found: AiHub stopped while starting it and no pid.json appeared within ${adoptionWindowMilliseconds / 1000} s`;
  await finishRecord(record, 'failed', reason);
  await logRunEvent(storyFolder, story.id, 'aihub', 'agent_finished', {
    agentId: record.agentId,
    role: record.role,
    tool: record.tool,
    model: record.model,
    description: `${record.role} via ${record.tool} (headless)`,
    parentSessionId: record.sessionId,
    state: 'failed',
    exit: 'runner not found',
    tokens: record.tokens,
    costUsd: record.costUsd,
    reasons: [reason],
    text: `${record.role} failed: ${reason}; launch it again`,
  });
  diagnostics.warn('agent_unspawned_failed', { agentId: record.agentId, isBoot, spawnedAtUsed: spawnedAt, waitedMilliseconds, reason, why: 'not restarted: a runner stuck before its tool started could still be alive, and a restart would run the work twice' });
}

function processStateUnknownKey(agentId: string): string {
  return `agent_process_state_unknown:${agentId}`;
}

function reconcileFailedKey(agentId: string): string {
  return `agent_reconcile_failed:${agentId}`;
}

async function reconcileRecord(record: AgentRecord, isBoot: boolean, tickProbes: Map<number, ProcessProbe>): Promise<void> {
  if (startTimesInFlight.has(record.agentId) || launchesInFlight.has(record.agentId)) {
    return;
  }

  if (killsInFlight.has(record.agentId)) {
    diagnostics.detail('agent_reconcile_skipped_kill_in_flight', { agentId: record.agentId, isBoot, reason: 'a kill of this agent is in progress' });
    return;
  }

  if (record.pid === 0) {
    await reconcileUnspawned(record, isBoot);
    return;
  }

  try {
    assertRecordForUse(record);
  } catch (error) {
    diagnostics.warn('agent_record_rejected', { agentId: String(record.agentId), reason: String(error) });
    await finishRecord(record, 'failed', shortSummary(`registry record rejected: ${String(error)}`));
    return;
  }

  const story = await findStory(record.story);
  const storyFolder = join(story.root, story.id);

  if (record.kind === 'visible') {
    if (isBoot) {
      await finishRecord(record, 'ended (AiHub restarted)', 'AiHub restarted while this run was open');
      await logRunEvent(storyFolder, story.id, 'aihub', 'agent_finished', {
        agentId: record.agentId,
        role: record.role,
        tool: record.tool,
        model: record.model,
        description: `${record.role} via ${record.tool} (visible)`,
        parentSessionId: record.sessionId,
        state: 'ended (AiHub restarted)',
        exit: 'AiHub restarted',
        tokens: record.tokens,
        costUsd: record.costUsd,
        text: `${record.role} ended because AiHub restarted; re-run it from its card`,
      });
    }

    return;
  }

  const agentFolder = join(storyFolder, 'agents', record.agentId);
  if (await pathExists(join(agentFolder, 'result.json'))) {
    try {
      await finaliseFromResult(record, agentFolder, story);
    } catch (error) {
      diagnostics.warn('agent_result_rejected', { agentId: record.agentId, agentFolder, reason: String(error) });
      await finishRecord(record, 'failed', shortSummary(`result.json rejected: ${String(error)}`));
    }

    return;
  }

  // The tick probes every running pid in one PowerShell call. A pid that changed during the tick (a restart
  // earlier in this walk) is not in the map, so it falls back to a single probe.
  const tickProbe = tickProbes.get(record.pid);
  const probe = tickProbe ?? (await readProcessStartTime(record.pid));
  if (tickProbe === undefined) {
    diagnostics.detail('agent_probe_single', { agentId: record.agentId, pid: record.pid, isBoot, reason: 'this pid was not in the tick batch' });
  }

  if (probe.status === 'unknown') {
    diagnostics.warnRepeating(processStateUnknownKey(record.agentId),'agent_process_state_unknown', { agentId: record.agentId, pid: record.pid, pidStartTime: record.pidStartTime, isBoot, reason: probe.reason, action: 'the record is left running and checked again on the next tick; it is not restarted' });
    return;
  }

  diagnostics.clearRepeating(processStateUnknownKey(record.agentId));
  let isRunnerAlive = false;
  if (probe.status === 'running' && record.pidStartTime !== undefined) {
    isRunnerAlive = isSameStartTime(probe.startTime, record.pidStartTime);
    if (!isRunnerAlive) {
      diagnostics.warn('agent_start_time_mismatch', { agentId: record.agentId, pid: record.pid, probeStartTime: probe.startTime, recordedStartTime: record.pidStartTime, startTimeToleranceMilliseconds, meaning: 'the pid now belongs to another process, so the runner is treated as dead' });
    }
  } else if (probe.status === 'running') {
    const pidPath = join(agentFolder, 'pid.json');
    const spawnedAt = record.runnerSpawnedAt ?? record.startedAt;
    const startOffsetMilliseconds = Date.parse(probe.startTime) - Date.parse(spawnedAt);
    const isStartInWindow = Math.abs(startOffsetMilliseconds) <= adoptionWindowMilliseconds;
    let pidFile: { runnerPid?: unknown } | undefined;
    if (await pathExists(pidPath)) {
      await assertRealPathUnder(agentFolder, story.root, 'The agent folder');
      pidFile = JSON.parse(await readFile(pidPath, 'utf8'));
    }

    const isRunnerPidWritten = pidFile?.runnerPid === record.pid;
    const isStillStarting = Date.now() - Date.parse(spawnedAt) <= adoptionWindowMilliseconds;
    if (!isRunnerPidWritten && isStartInWindow && isStillStarting) {
      diagnostics.warnRepeating(`agent_adoption_waiting:${record.agentId}`, 'agent_adoption_waiting', { agentId: record.agentId, pid: record.pid, probeStartTime: probe.startTime, spawnedAtUsed: spawnedAt, startOffsetMilliseconds, pidFileRunnerPid: pidFile?.runnerPid, reason: pidFile === undefined ? 'pid.json is not written yet' : 'pid.json still names an earlier runner (it is rewritten when the new runner starts its child)', action: 'the record is left running and checked again on the next tick, until the adoption window ends' });
      return;
    }

    diagnostics.clearRepeating(`agent_adoption_waiting:${record.agentId}`);
    isRunnerAlive = isRunnerPidWritten && isStartInWindow;
    const adoptionDetails = { agentId: record.agentId, pid: record.pid, probeStartTime: probe.startTime, recordStartedAt: record.startedAt, runnerSpawnedAt: record.runnerSpawnedAt, spawnedAtUsed: spawnedAt, startOffsetMilliseconds, adoptionWindowMilliseconds, pidFileRunnerPid: pidFile?.runnerPid, isStartInWindow, isRunnerPidWritten, isAdopted: isRunnerAlive };
    await logEvidence(storyFolder, story.id, 'agent_adoption_checked', adoptionDetails, adoptionDetails);
    if (isRunnerAlive) {
      record.pidStartTime = probe.startTime;
      await saveRecord(record);
    }
  }

  if (isRunnerAlive) {
    if (isBoot) {
      await logRunEvent(storyFolder, story.id, 'aihub', 'adopted', { agentId: record.agentId, role: record.role, runnerPid: record.pid, startTime: record.pidStartTime, text: `AiHub adopted the running ${record.role} run ${record.agentId} after a restart` });
    }

    const outputStats = (await Promise.all(['stdout.txt', 'stderr.txt'].map(fileName => stat(join(agentFolder, fileName)).catch(() => undefined)))).filter(fileStat => fileStat !== undefined);
    const latestMilliseconds = Math.max(0, ...outputStats.map(fileStat => fileStat.mtimeMs));
    if (latestMilliseconds > Date.parse(record.lastActivityAt)) {
      record.lastActivityAt = new Date(latestMilliseconds).toISOString();
      const sinceLastWriteMilliseconds = Date.now() - lastRegistryWriteMilliseconds;
      if (sinceLastWriteMilliseconds >= activityPersistMilliseconds) {
        await writeRegistry({ savedAgentId: record.agentId, savedState: record.state, lastActivityAt: record.lastActivityAt, sinceLastWriteMilliseconds, activityPersistMilliseconds, reason: 'lastActivityAt moved and the registry was last written over a minute ago; between such writes it is kept in memory and goes out with the next state change' });
      }
    }

    return;
  }

  if (record.restartCount >= maxRestartCount) {
    await finishRecord(record, 'failed', 'the runner died twice without writing result.json');
    await logRunEvent(storyFolder, story.id, 'aihub', 'agent_finished', {
      agentId: record.agentId,
      role: record.role,
      tool: record.tool,
      model: record.model,
      description: `${record.role} via ${record.tool} (headless)`,
      parentSessionId: record.sessionId,
      state: 'failed',
      exit: 'runner died',
      tokens: record.tokens,
      costUsd: record.costUsd,
      reasons: [`the runner (pid ${record.pid}) died without result.json, after ${record.restartCount} restart`],
      text: `${record.role} failed: the runner died twice without a result`,
    });
    return;
  }

  const { config: currentConfig } = await config.readConfig();
  const checked = await checkLaunchRequest({ story: record.story, sessionId: record.sessionId, tool: record.tool, role: record.role, mode: 'headless', model: record.model, cwd: record.cwd, argsFile: record.argsFile, outputPath: record.outputPath }, currentConfig.storyRoots, storyFolder);
  if (record.state !== 'running' || killsInFlight.has(record.agentId)) {
    diagnostics.warn('agent_restart_skipped_after_kill', { agentId: record.agentId, state: record.state, isKillInFlight: killsInFlight.has(record.agentId), pid: record.pid, reason: 'a kill touched this record while the tick was deciding to restart it' });
    return;
  }

  const deadPid = record.pid;
  const oldPidPath = join(agentFolder, 'pid.json');
  if (await pathExists(oldPidPath)) {
    await rename(oldPidPath, join(agentFolder, `pid.${deadPid}.json`));
  }

  record.restartCount += 1;
  record.pid = 0;
  record.pidStartTime = undefined;
  record.runnerSpawnedAt = new Date().toISOString();
  await saveRecord(record);
  const restartDetails = { agentId: record.agentId, deadPid, restartCount: record.restartCount, oldPidFileMovedTo: `pid.${deadPid}.json` };
  await logEvidence(storyFolder, story.id, 'agent_restart_saved_before_spawn', restartDetails, {
    ...restartDetails,
    reason: 'a pid.json in the folder can now only come from the new runner, and a crash before the next save leaves a pid-0 record that boot resolves through it',
  });
  record.pid = await spawnRunner(record, checked, await registerRunnerToken(record));
  record.lastActivityAt = new Date().toISOString();
  await saveRecord(record);
  void recordStartTime(record);
  await logRunEvent(storyFolder, story.id, 'aihub', 'restarted', { agentId: record.agentId, role: record.role, deadRunnerPid: deadPid, newRunnerPid: record.pid, restartCount: record.restartCount, argsFile: checked.argsFile, text: `${record.role} run ${record.agentId} restarted once: its runner (pid ${deadPid}) died without a result` });
}

let isReconciling = false;

async function reconcileAll(isBoot: boolean): Promise<void> {
  if (isReconciling) {
    return;
  }

  isReconciling = true;
  try {
    if (Date.now() - lastPruneMilliseconds >= pruneEveryMilliseconds) {
      await pruneFinishedRecords('hourly tick');
      // Boot already checkpoints in openCostCacheAtBoot, and a slow cache open must not hold up the reconcile pass.
      if (!isBoot) {
        void checkpointCostCache('hourly tick');
      }
      pruneIdleCaches('hourly tick');
    }

    const runningRecords = listRecords().filter(candidate => candidate.state === 'running');
    const runningAgentIds = new Set(runningRecords.map(record => record.agentId));
    for (const agentId of startTimeConfirmationsById.keys()) {
      if (!runningAgentIds.has(agentId)) {
        startTimeConfirmationsById.delete(agentId);
      }
    }

    const spawnedRecords = runningRecords.filter(record => record.pid > 0 && isProcessId(record.pid));
    const tickProbes = new Map<number, ProcessProbe>();
    const probedPids: number[] = [];
    const tickMilliseconds = Date.now();
    for (const record of spawnedRecords) {
      const confirmation = startTimeConfirmationsById.get(record.agentId);
      if (confirmation === undefined || confirmation.pid !== record.pid || confirmation.startTime !== record.pidStartTime || tickMilliseconds - confirmation.confirmedMilliseconds >= startTimeReconfirmMilliseconds) {
        probedPids.push(record.pid);
        continue;
      }

      const liveness = readProcessLiveness(record.pid);
      if (liveness === 'alive') {
        tickProbes.set(record.pid, { status: 'running', startTime: confirmation.startTime });
      } else if (liveness === 'gone') {
        tickProbes.set(record.pid, { status: 'gone' });
      } else {
        probedPids.push(record.pid);
      }
    }

    const batchProbes = await readProcessStartTimes(probedPids);
    for (const [pid, probe] of batchProbes) {
      tickProbes.set(pid, probe);
    }

    for (const record of spawnedRecords) {
      const probe = batchProbes.get(record.pid);
      if (probe !== undefined && probe.status === 'running' && record.pidStartTime !== undefined && isSameStartTime(probe.startTime, record.pidStartTime)) {
        startTimeConfirmationsById.set(record.agentId, { pid: record.pid, startTime: record.pidStartTime, confirmedMilliseconds: tickMilliseconds });
      }
    }

    for (const record of runningRecords) {
      try {
        const reconcile = reconcileRecord(record, isBoot, tickProbes);
        reconcilesInFlight.set(record.agentId, reconcile.catch(() => undefined));
        await reconcile;
        diagnostics.clearRepeating(reconcileFailedKey(record.agentId));
      } catch (error) {
        reconcilesInFlight.delete(record.agentId);
        diagnostics.warnRepeating(reconcileFailedKey(record.agentId),'agent_reconcile_failed', { agentId: String(record.agentId), isBoot, error: String(error), stack: error instanceof Error ? error.stack : undefined });
      }
    }
  } finally {
    isReconciling = false;
  }
}

export async function startReconciler(): Promise<void> {
  await bootReady;
  diagnostics.log('agents_boot_walk', { runningRecordCount: listRecords().filter(record => record.state === 'running').length, reconcileMilliseconds });
  await reconcileAll(true);
  setInterval(() => void reconcileAll(false), reconcileMilliseconds).unref();
}
