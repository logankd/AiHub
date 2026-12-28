import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { TokenTotals } from './cost.ts';
import * as diagnostics from './diagnostics.ts';
import type { ToolName } from './sources/sessionSource.ts';

export type LaunchMode = 'headless' | 'visible';

export interface RoleProfile {
  models: Record<ToolName, string[]>;
  claudeTools: string;
  agyMode: string;
  sentinel?: string;
}

export interface ToolProfile {
  modes: LaunchMode[];
}

export interface LaunchRequest {
  story: string;
  sessionId: string;
  tool: string;
  role: string;
  mode: string;
  model?: string;
  cwd: string;
  argsFile: string;
  outputPath: string;
}

export interface CheckedLaunch {
  tool: ToolName;
  role: string;
  mode: LaunchMode;
  model: string;
  cwd: string;
  argsFile: string;
  outputPath: string;
}

export interface HeadlessCommand {
  args: string[];
  loggedArgs: string[];
  stdin?: string;
}

export interface HeadlessIdentity {
  mcpConfigPath: string;
  footer: string;
}

export interface Verdict {
  response: string;
  denials: string[];
  reasons: string[];
  tokens: TokenTotals;
  costUsd?: number;
  model?: string;
  conversationId?: string;
}

export interface AgentResult {
  agentId: string;
  tool: ToolName;
  role: string;
  model: string;
  state: 'finished' | 'failed';
  exitCode: number | null;
  signal: string | null;
  isOutputPresent: boolean;
  denials: string[];
  reasons: string[];
  tokens: TokenTotals;
  costUsd?: number;
  conversationId?: string;
  startedAt: string;
  finishedAt: string;
  durationSeconds: number;
}

export const headlessAgentToolNames = ['mcp__aihub__report_progress', 'mcp__aihub__send_message', 'mcp__aihub__read_messages', 'mcp__aihub__list_agents', 'mcp__aihub__request_access'];
export const toolNames = ['claude', 'agy'] as const;
export const launchModes = ['headless', 'visible'] as const;

export const toolProfiles: Record<ToolName, ToolProfile> = {
  claude: { modes: ['headless'] },
  agy: { modes: ['headless', 'visible'] },
};

export const roleProfiles: Record<string, RoleProfile> = {
  reviewer: {
    models: { claude: ['opus', 'sonnet', 'haiku'], agy: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low'] },
    claudeTools: 'Read,Grep,Glob',
    agyMode: 'plan',
    sentinel: 'REVIEW COMPLETE',
  },
  planner: {
    models: { claude: ['opus', 'sonnet', 'haiku'], agy: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low'] },
    claudeTools: 'Read,Grep,Glob',
    agyMode: 'plan',
    sentinel: 'PLAN COMPLETE',
  },
  challenger: {
    models: { claude: ['opus', 'sonnet'], agy: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low'] },
    claudeTools: 'Read,Grep,Glob',
    agyMode: 'plan',
    sentinel: 'CHALLENGE COMPLETE',
  },
  security: {
    models: { claude: ['opus', 'sonnet'], agy: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low'] },
    claudeTools: 'Read,Grep,Glob',
    agyMode: 'plan',
    sentinel: 'SECURITY COMPLETE',
  },
  scout: {
    models: { claude: ['haiku', 'sonnet'], agy: ['gemini-4-hydrogen-low'] },
    claudeTools: 'Read,Grep,Glob',
    agyMode: 'plan',
  },
};

const agentIdPattern = /^[A-Za-z0-9-]{1,64}$/;
const processStartTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const drivePathPattern = /^[A-Za-z]:\\/;
const outputFileSuffix = '.md';
const instructionFileNames = ['claude.md', 'claude.local.md', 'agents.md'];
const maxAgyPromptCharacters = 30_000;
const launchStringFields = ['story', 'sessionId', 'tool', 'role', 'mode', 'cwd', 'argsFile', 'outputPath'] as const;

export function isAgentId(value: unknown): value is string {
  return typeof value === 'string' && agentIdPattern.test(value);
}

export function isProcessStartTime(value: unknown): value is string {
  return typeof value === 'string' && processStartTimePattern.test(value);
}

export function isProcessId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export function isUnder(candidatePath: string, parentPath: string): boolean {
  const candidate = candidatePath.toLowerCase();
  const parent = parentPath.toLowerCase();
  const parentPrefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return candidate === parent || candidate.startsWith(parentPrefix);
}

async function realParentFolders(storyRoots: string[]): Promise<string[]> {
  return await Promise.all(storyRoots.map(storyRoot => dirname(storyRoot)).filter(parentFolder => existsSync(parentFolder)).map(parentFolder => realpath(parentFolder)));
}

function assertDrivePath(inputPath: string, label: string): void {
  if (!drivePathPattern.test(inputPath)) {
    throw new Error(`${label} "${inputPath}" must be an absolute drive path such as C:\\folder\\file. UNC, device, relative and drive-relative paths are refused before any file access.`);
  }
}

async function resolveExistingUnder(inputPath: string, label: string, parentFolders: string[]): Promise<string> {
  assertDrivePath(inputPath, label);
  const realInputPath = await realpath(inputPath);
  if (!parentFolders.some(parentFolder => isUnder(realInputPath, parentFolder))) {
    throw new Error(`${label} "${inputPath}" resolves to ${realInputPath}, which is not under the parent folder of a configured story root (${parentFolders.join(', ')}).`);
  }

  return realInputPath;
}

export async function assertRealPathUnder(inputPath: string, parentFolder: string, label: string): Promise<string> {
  assertDrivePath(inputPath, label);
  const realInputPath = await realpath(inputPath);
  const realParentFolder = await realpath(parentFolder);
  if (!isUnder(realInputPath, realParentFolder)) {
    throw new Error(`${label} "${inputPath}" resolves to ${realInputPath}, outside ${realParentFolder}. Remove the junction or symlink so the run files stay inside the story root.`);
  }

  return realInputPath;
}

export async function resolveOutputPath(outputPath: string, storyFolder: string): Promise<string> {
  assertDrivePath(outputPath, 'outputPath');
  const relativePath = relative(resolve(storyFolder), resolve(outputPath));
  if (relativePath === '' || relativePath.startsWith('..') || drivePathPattern.test(relativePath)) {
    throw new Error(`outputPath "${outputPath}" is not inside the story folder ${storyFolder} of this launch. Write the output inside the story folder.`);
  }

  const refusedSegment = relativePath.split(/[\\/]/).find(segment => segment.startsWith('.') || segment.includes(':'));
  if (refusedSegment !== undefined) {
    throw new Error(`outputPath "${outputPath}" has the segment "${refusedSegment}" below the story folder ${storyFolder}; segments that start with "." or contain ":" are refused (hidden folders and alternate data streams).`);
  }

  const outputName = basename(outputPath);
  if (outputName === '' || !outputName.toLowerCase().endsWith(outputFileSuffix)) {
    throw new Error(`outputPath "${outputPath}" must end in a file name with the ${outputFileSuffix} extension.`);
  }

  if (instructionFileNames.includes(outputName.toLowerCase())) {
    throw new Error(`outputPath "${outputPath}" names ${outputName}, which an agent tool loads as instructions. Pick another file name.`);
  }

  const outputFolder = dirname(outputPath);
  if (!existsSync(outputFolder)) {
    throw new Error(`The folder of outputPath "${outputPath}" does not exist. Create ${outputFolder} first; AiHub does not create output folders.`);
  }

  const realStoryFolder = await realpath(storyFolder);
  const realOutputFolder = await realpath(outputFolder);
  if (!isUnder(realOutputFolder, realStoryFolder)) {
    throw new Error(`The folder of outputPath "${outputPath}" resolves to ${realOutputFolder}, which is not under the story folder ${realStoryFolder} of this launch. Write the output inside the story folder.`);
  }

  const resolvedPath = join(realOutputFolder, outputName);
  if (dirname(resolvedPath).toLowerCase() !== realOutputFolder.toLowerCase()) {
    throw new Error(`outputPath "${outputPath}" does not stay in its folder ${realOutputFolder}.`);
  }

  if (existsSync(resolvedPath)) {
    const realResolvedPath = await realpath(resolvedPath);
    if (!isUnder(realResolvedPath, realStoryFolder)) {
      throw new Error(`outputPath "${outputPath}" resolves to ${realResolvedPath}, which is not under the story folder ${realStoryFolder} of this launch.`);
    }
  }

  return resolvedPath;
}

export async function writeOutputFile(outputPath: string, storyFolder: string, text: string): Promise<string> {
  const resolvedPath = await resolveOutputPath(outputPath, storyFolder);
  const temporaryPath = `${resolvedPath}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, text);
  await rename(temporaryPath, resolvedPath);
  diagnostics.log('output_file_written', { outputPath, resolvedPath, storyFolder, temporaryPath, characters: text.length, method: 'tmp file then rename, after a realpath check of the existing folder' });
  return resolvedPath;
}

export async function checkLaunchRequest(request: LaunchRequest, storyRoots: string[], storyFolder: string): Promise<CheckedLaunch> {
  for (const fieldName of launchStringFields) {
    if (typeof request[fieldName] !== 'string') {
      throw new Error(`Launch field "${fieldName}" must be a string.`);
    }
  }

  if (!toolNames.some(toolName => toolName === request.tool)) {
    throw new Error(`tool "${request.tool}" must be one of ${toolNames.join(', ')}.`);
  }

  const tool = request.tool as ToolName;
  if (!Object.hasOwn(roleProfiles, request.role)) {
    throw new Error(`role "${request.role}" must be one of ${Object.keys(roleProfiles).join(', ')}.`);
  }

  const roleProfile = roleProfiles[request.role];
  if (!launchModes.some(launchMode => launchMode === request.mode)) {
    throw new Error(`mode "${request.mode}" must be one of ${launchModes.join(', ')}.`);
  }

  const mode = request.mode as LaunchMode;
  if (!toolProfiles[tool].modes.includes(mode)) {
    throw new Error(`tool "${tool}" cannot run in mode "${mode}"; it supports ${toolProfiles[tool].modes.join(', ')}.`);
  }

  const allowedModels = roleProfile.models[tool];
  const model = request.model ?? allowedModels[0];
  if (!allowedModels.includes(model)) {
    throw new Error(`model "${model}" is not allowed for role "${request.role}" on ${tool}; allowed: ${allowedModels.join(', ')}.`);
  }

  const parentFolders = await realParentFolders(storyRoots);
  const cwd = await resolveExistingUnder(request.cwd, 'cwd', parentFolders);
  if (!statSync(cwd).isDirectory()) {
    throw new Error(`cwd "${request.cwd}" is not a folder.`);
  }

  const argsFile = await resolveExistingUnder(request.argsFile, 'argsFile', parentFolders);
  if (!statSync(argsFile).isFile()) {
    throw new Error(`argsFile "${request.argsFile}" is not a file.`);
  }

  if (tool === 'agy') {
    const promptText = await readFile(argsFile, 'utf8');
    const firstCharacter = promptText.trimStart().charAt(0);
    diagnostics.log('agy_prompt_slash_check', { argsFile, promptCharacters: promptText.length, firstCharacter, isRefused: firstCharacter === '/' });
    if (firstCharacter === '/') {
      throw new Error(`Refused: the prompt in argsFile "${request.argsFile}" starts with "/", which agy would run as a slash command. Start the prompt with other text.`);
    }

    if (promptText.length > maxAgyPromptCharacters) {
      throw new Error(`Refused: the prompt in argsFile "${request.argsFile}" has ${promptText.length} characters; agy takes the prompt on its command line, which fails above about ${maxAgyPromptCharacters}. Shorten the prompt or point it at a file.`);
    }
  }

  const outputPath = await resolveOutputPath(request.outputPath, storyFolder);
  return { tool, role: request.role, mode, model, cwd, argsFile, outputPath };
}

// C4: agy has no per-run MCP config (Y1 probe). The user registered AiHub's agent endpoint account-wide as
// `agy mcp add aihub-agent http://127.0.0.1:4317/mcp/agent`, so an agy run reaches the tools under that server
// name, and only a runner whose AiHub listens on that port hands out a token that server knows.
export const agyAgentServerName = 'aihub-agent';
export const agyAgentServerPort = 4317;
export const agyAgentToolRules = headlessAgentToolNames.map(toolName => `mcp(${agyAgentServerName}/${toolName.replace('mcp__aihub__', '')})`);

// The identity of an agy run: only the footer, since the MCP server comes from the account-wide registration.
export interface AgyHeadlessIdentity {
  footer: string;
}

// The session-only --settings of an agy run with an identity: allow rules for the five agent tools, so print mode
// (which cannot answer a permission prompt) does not deny them. Rule format `mcp(<server>/<tool>)` per agy 1.6.
export function buildAgyIdentitySettings(): string {
  return JSON.stringify({ permissions: { allow: agyAgentToolRules } });
}

export function buildHeadlessCommand(tool: ToolName, role: string, model: string, prompt: string, identity?: HeadlessIdentity | AgyHeadlessIdentity): HeadlessCommand {
  const roleProfile = roleProfiles[role];
  if (tool === 'claude') {
    if (identity !== undefined && 'mcpConfigPath' in identity) {
      const identityArgs = ['-p', '--model', model, '--tools', roleProfile.claudeTools, '--permission-mode', 'dontAsk', '--strict-mcp-config', '--mcp-config', identity.mcpConfigPath, '--allowedTools', headlessAgentToolNames.join(','), '--output-format', 'json', '--disable-slash-commands'];
      return {
        args: identityArgs,
        loggedArgs: identityArgs,
        stdin: `${prompt}${identity.footer}`,
      };
    }

    const claudeArgs = ['-p', '--model', model, '--tools', roleProfile.claudeTools, '--permission-mode', 'dontAsk', '--strict-mcp-config', '--output-format', 'json', '--disable-slash-commands'];
    return {
      args: claudeArgs,
      loggedArgs: claudeArgs,
      stdin: prompt,
    };
  }

  const agyArgs = ['--mode', roleProfile.agyMode, '--output-format', 'stream-json', '--model', model];
  if (identity !== undefined) {
    // The footer holds the token, so loggedArgs keeps only the prompt length, as for a prompt without one.
    const promptWithFooter = `${prompt}${identity.footer}`;
    const identityArgs = [...agyArgs, '--settings', buildAgyIdentitySettings()];
    return { args: ['-p', promptWithFooter, ...identityArgs], loggedArgs: ['-p', `<prompt: ${prompt.length} chars + identity footer: ${identity.footer.length} chars>`, ...identityArgs] };
  }

  return { args: ['-p', prompt, ...agyArgs], loggedArgs: ['-p', `<prompt: ${prompt.length} chars>`, ...agyArgs] };
}

export function buildVisibleArgs(role: string, model: string, prompt: string): HeadlessCommand {
  const agyArgs = ['--mode', roleProfiles[role].agyMode, '--model', model];
  return { args: ['-i', prompt, ...agyArgs], loggedArgs: ['-i', `<prompt: ${prompt.length} chars>`, ...agyArgs] };
}

export function findResponseProblems(response: string, sentinel: string | undefined): string[] {
  const problems: string[] = [];
  if (response.trim() === '') {
    problems.push('the response is empty');
    return problems;
  }

  if (sentinel !== undefined) {
    const lastLine = response.trimEnd().split(/\r?\n/).at(-1)!.trim();
    if (lastLine !== sentinel) {
      problems.push(`the last line of the response is not "${sentinel}"`);
    }
  }

  return problems;
}

export function judgeClaudeOutput(stdoutText: string, sentinel: string | undefined): Verdict {
  const parsed = JSON.parse(stdoutText);
  const reasons: string[] = [];
  if (parsed.is_error === true) {
    reasons.push('is_error is true');
  }

  const permissionDenials: { tool_name: string }[] = Array.isArray(parsed.permission_denials) ? parsed.permission_denials : [];
  const denials: string[] = permissionDenials.map(denial => String(denial.tool_name));
  if (denials.length > 0) {
    reasons.push(`permission_denials is not empty: ${denials.join(', ')}`);
  }

  const response = typeof parsed.result === 'string' ? parsed.result : '';
  reasons.push(...findResponseProblems(response, sentinel));

  const usage = parsed.usage ?? {};
  const cacheCreation = usage.cache_creation ?? {};
  if (parsed.usage === undefined || parsed.usage.cache_creation === undefined || parsed.modelUsage === undefined || !Array.isArray(parsed.permission_denials)) {
    diagnostics.log('claude_output_fields_missing', { hasUsage: parsed.usage !== undefined, hasCacheCreation: parsed.usage?.cache_creation !== undefined, hasModelUsage: parsed.modelUsage !== undefined, hasPermissionDenials: Array.isArray(parsed.permission_denials), resultKeys: Object.keys(parsed), consequence: 'missing token fields count as 0, missing denials as none, and the model stays unset; the verdict still comes from is_error and the response' });
  }

  const tokens: TokenTotals = {
    input: Number(usage.input_tokens ?? 0),
    output: Number(usage.output_tokens ?? 0),
    cacheWrite5m: Number(cacheCreation.ephemeral_5m_input_tokens ?? 0),
    cacheWrite1h: Number(cacheCreation.ephemeral_1h_input_tokens ?? 0),
    cacheRead: Number(usage.cache_read_input_tokens ?? 0),
  };
  const modelUsage: Record<string, { costUSD?: number }> = parsed.modelUsage ?? {};
  const model = Object.keys(modelUsage).sort((first, second) => (modelUsage[second].costUSD ?? 0) - (modelUsage[first].costUSD ?? 0))[0];
  return { response, denials, reasons, tokens, costUsd: parsed.total_cost_usd, model };
}

interface AgyResult {
  status?: string;
  response?: unknown;
  conversation_id?: string;
  denied_actions?: { action: unknown }[];
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_tokens?: number; thinking_tokens?: number; total_tokens?: number } | null;
}

export function judgeAgyOutput(stdoutText: string, sentinel: string | undefined): Verdict {
  const reasons: string[] = [];
  const denials: string[] = [];
  let result: AgyResult | undefined;
  let model: string | undefined;
  let conversationId: string | undefined;
  let eventCount = 0;

  for (const line of stdoutText.split('\n').filter(candidateLine => candidateLine.trim() !== '')) {
    const agyEvent = JSON.parse(line);
    eventCount += 1;
    if (agyEvent.event === 'init') {
      model = agyEvent.init?.model;
      conversationId ??= agyEvent.conversation_id;
    } else if (agyEvent.event === 'step_update' && agyEvent.step_update?.state === 'ERROR') {
      const failedStep = agyEvent.step_update;
      const stepError = failedStep.tool_info?.error;
      let stepErrorText = 'no message';
      if (typeof stepError === 'string') {
        stepErrorText = stepError;
      } else if (stepError !== undefined && stepError !== null) {
        stepErrorText = JSON.stringify(stepError);
      }

      reasons.push(`step ${failedStep.step_index} (${failedStep.step_type}) ended in ERROR: ${stepErrorText}`);
    } else if (agyEvent.event === 'result') {
      result = agyEvent.result;
      conversationId = result?.conversation_id ?? conversationId;
    }
  }

  diagnostics.log('agy_stdout_parsed', { eventCount, hasResultEvent: result !== undefined, model, conversationId, stdoutCharacters: stdoutText.length });

  if (result === undefined) {
    reasons.push('the stream has no result event');
    return { response: '', denials, reasons, tokens: { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 }, model, conversationId };
  }

  for (const deniedAction of result.denied_actions ?? []) {
    denials.push(String(deniedAction.action));
  }

  if (denials.length > 0) {
    reasons.push(`denied_actions is not empty: ${denials.join(', ')}`);
  }

  if (result.status !== 'SUCCESS') {
    reasons.push(`the result event status is "${String(result.status)}", not "SUCCESS"`);
  }

  const response = typeof result.response === 'string' ? result.response : '';
  reasons.push(...findResponseProblems(response, sentinel));

  const tokens: TokenTotals = { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 };
  const usage = result.usage;
  if (usage === undefined || usage === null || typeof usage !== 'object') {
    diagnostics.log('agy_usage_missing', { conversationId, status: result.status, resultKeys: Object.keys(result), consequence: 'tokens stay 0 and no cost is computed; the verdict still comes from the result status' });
  } else {
    tokens.input = Number(usage.input_tokens ?? 0);
    tokens.output = Number(usage.output_tokens ?? 0);
    tokens.cacheRead = Number(usage.cache_read_tokens ?? 0);
    diagnostics.log('agy_usage_read', { conversationId, status: result.status, ...tokens, thinkingTokens: usage.thinking_tokens, totalTokens: usage.total_tokens });
  }

  return { response, denials, reasons, tokens, model, conversationId };
}

function toStringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    throw new Error(`result.json field "${label}" must be a list of strings.`);
  }

  return value.map(item => item.slice(0, 500));
}

export function parseAgentResult(text: string): AgentResult {
  const parsed = JSON.parse(text);
  if (parsed.state !== 'finished' && parsed.state !== 'failed') {
    throw new Error(`result.json state "${parsed.state}" must be "finished" or "failed".`);
  }

  if (parsed.exitCode !== null && typeof parsed.exitCode !== 'number') {
    throw new Error('result.json field "exitCode" must be a number or null.');
  }

  const tokens: TokenTotals = parsed.tokens;
  for (const tokenName of ['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead'] as const) {
    if (typeof tokens[tokenName] !== 'number') {
      throw new Error(`result.json tokens.${tokenName} must be a number.`);
    }
  }

  return {
    agentId: String(parsed.agentId),
    tool: parsed.tool,
    role: String(parsed.role),
    model: String(parsed.model),
    state: parsed.state,
    exitCode: parsed.exitCode,
    signal: parsed.signal === null ? null : String(parsed.signal),
    isOutputPresent: parsed.isOutputPresent === true,
    denials: toStringList(parsed.denials, 'denials'),
    reasons: toStringList(parsed.reasons, 'reasons'),
    tokens: { input: tokens.input, output: tokens.output, cacheWrite5m: tokens.cacheWrite5m, cacheWrite1h: tokens.cacheWrite1h, cacheRead: tokens.cacheRead },
    costUsd: typeof parsed.costUsd === 'number' ? parsed.costUsd : undefined,
    conversationId: typeof parsed.conversationId === 'string' ? parsed.conversationId : undefined,
    startedAt: String(parsed.startedAt),
    finishedAt: String(parsed.finishedAt),
    durationSeconds: Number(parsed.durationSeconds),
  };
}
