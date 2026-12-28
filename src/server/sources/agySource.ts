import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { open, readdir, readFile, realpath, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { quotaErrorPattern } from '../agyQuotaText.ts';
import { pathExists } from '../asyncFs.ts';
import * as diagnostics from '../diagnostics.ts';
import { capInsertionOrder, dropIdleEntries, idleCacheMilliseconds, registerIdleCachePruner } from '../idleCaches.ts';
import * as terminals from '../terminals.ts';
import type { AgentSummary, SessionSource, SessionSummary, TranscriptEntry, TranscriptView } from './sessionSource.ts';

export interface AgyBinding {
  ptyPid: number;
  logPath: string;
  cwd: string;
  startedAt: number;
  conversationId?: string;
  matchedLine?: string;
  boundAt?: number;
  quotaLine?: string;
  quotaSeenAt?: number;
  source: 'log' | 'launch-args' | 'guess';
}

interface LogState {
  offset: number;
  conversationId?: string;
  matchedLine?: string;
  boundAt?: number;
  quotaLine?: string;
  quotaSeenAt?: number;
  source: AgyBinding['source'];
  noneLogged: boolean;
  previousConversationIds: Set<string>;
}

interface AgyStep {
  type?: string;
  status?: string;
  content?: unknown;
  tool_calls?: { name?: unknown; args?: unknown }[];
  thinking?: unknown;
  error?: unknown;
  error_code?: unknown;
  created_at?: unknown;
  model?: unknown;
}

export interface AgySubagentRef {
  conversationId: string;
  agentType: string;
  roleName?: string;
  description: string;
  model?: string;
  startedAt: number;
}

interface AgySubagentsCacheEntry {
  mtimeMs: number;
  size: number;
  refs: AgySubagentRef[];
  usedAt: number;
}

interface AgyFirstInput {
  prompt: string;
  firstInputTime: number | undefined;
}

interface AgyTranscriptViewEntry {
  mtimeMs: number;
  size: number;
  view: TranscriptView;
  usedAt: number;
}

interface AgySummaryRow {
  conversationId: string;
  title: string;
  preview: string;
  status: string;
  workspaceUris: string;
  lastUserInputTime: number;
}

interface AgySummaryEntry {
  row: AgySummaryRow | undefined;
  stamp: string;
  usedAt: number;
}

interface AgyTurnCacheEntry {
  mtimeMs: number;
  size: number;
  lastStep: AgyStep | undefined;
  lastAssistantText: string | undefined;
  usedAt: number;
}

interface AgySessionEntry {
  ptyPid: number;
  cwd: string;
  startedAt: number;
  conversationId: string;
  quotaLine?: string;
  quotaSeenAt?: number;
}

interface AgyGuessTerminal {
  ptyPid: number;
  folderKey: string;
  startedAt: number;
}

interface AgyGuessCandidate {
  conversationId: string;
  folderKeys: string[];
  lastUserInputTime: number;
}

type LiveAgyTerminal = terminals.HostedTerminal & { agyLogPath: string };

type AgyTurnState = 'finished' | 'stopped' | 'in_progress' | 'none';

const emptyTranscript: TranscriptView = { version: 0, entries: [], isTailTooLarge: false };

const agyFolder = join(homedir(), '.gemini', 'antigravity-cli');
const conversationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const missingFileCode = 'ENOENT';
const maxEntryTextLength = 2000;
const maxEntryCount = 500;
const toolName = 'agy';
const execFileAsync = promisify(execFile);
const transcriptViews = new Map<string, AgyTranscriptViewEntry>();
const unmappedStepTypes = new Set<string>();
const transcriptReadBytes = 64_000_000;
const shellToolName = 'pwsh';
export const agyLogFolder = join(import.meta.dirname, '..', '..', '..', 'data', 'agy-logs');
const resumeFlags = ['--conversation', '-r', '--resume'];
const conversationLinePattern = /(Streaming conversation|Created conversation) ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const logMissingSeconds = 10;
const pruneIntervalMilliseconds = 60 * 60 * 1000;
const logMaxAgeMilliseconds = 7 * 24 * 60 * 60 * 1000;
const logStates = new Map<string, LogState>();
const readsInFlight = new Map<string, Promise<void>>();
const expectedConversationIds = new Map<string, string>();
const fileUriPrefixPattern = /^file:\/{3}/i;
const summaryDbPath = join(agyFolder, 'conversation_summaries.db');
const summaryQueryFloorMilliseconds = 5000;
const summaryBusyTimeoutMilliseconds = 1000;
const turnTailBytes = 256_000;
const firstPromptHeadBytes = 64_000;
const staleTurnMilliseconds = 10 * 60 * 1000;
const guessWindowMilliseconds = 2000;
const firstPromptsMaximumCount = 500;
const summaryEntries = new Map<string, AgySummaryEntry>();
const turnCache = new Map<string, AgyTurnCacheEntry>();
const subagentsCache = new Map<string, AgySubagentsCacheEntry>();
const firstPrompts = new Map<string, AgyFirstInput>();
const guessedConversationIds = new Map<number, string>();
const loggedGuessSignatures = new Map<string, string>();
const loggedStatusKeys = new Map<number, string>();
const sharedSessionsMilliseconds = 1000;
let lastSummaryQueryAt = 0;
let sharedAgySessions: { takenAt: number; promise: Promise<SessionSummary[]> } | undefined;
let lastPruneAt = 0;
let agyExecutable: string | undefined;
let shellExecutable: string | undefined;

export function isConversationId(value: unknown): value is string {
  return typeof value === 'string' && conversationIdPattern.test(value);
}

export function agyTranscriptPath(conversationId: string): string {
  if (!conversationIdPattern.test(conversationId)) {
    throw new Error(`agy conversation id "${conversationId}" must be a UUID.`);
  }

  return join(agyFolder, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

export async function findLastConversationId(cwd: string, notBeforeMilliseconds: number): Promise<string | undefined> {
  const conversationIdsByCwd = JSON.parse(await readFile(join(agyFolder, 'cache', 'last_conversations.json'), 'utf8')) as Record<string, string>;
  const matchingCwd = Object.keys(conversationIdsByCwd).find(candidateCwd => candidateCwd.toLowerCase() === cwd.toLowerCase());
  if (matchingCwd === undefined) {
    diagnostics.detail('agy_conversation_lookup', { cwd, knownCwds: Object.keys(conversationIdsByCwd), result: 'no entry for this cwd, compared without case' });
    return undefined;
  }

  const conversationId = conversationIdsByCwd[matchingCwd];
  const transcriptPath = agyTranscriptPath(conversationId);
  let lastWriteMilliseconds = 0;
  try {
    lastWriteMilliseconds = (await stat(transcriptPath)).mtimeMs;
  } catch {
    // No transcript yet (or it cannot be read): 0 marks it as written before this run, as before.
  }

  const isNewEnough = lastWriteMilliseconds >= notBeforeMilliseconds;
  diagnostics.detail('agy_conversation_lookup', { cwd, matchingCwd, conversationId, transcriptPath, lastWriteMilliseconds, notBeforeMilliseconds, isNewEnough, result: isNewEnough ? 'conversation belongs to this run' : 'conversation was last written before this run started, so it is another run' });
  return isNewEnough ? conversationId : undefined;
}

export async function readFinalResponse(conversationId: string): Promise<string> {
  const text = await readFile(agyTranscriptPath(conversationId), 'utf8');
  let finalResponse = '';
  for (const line of text.split('\n').filter(candidateLine => candidateLine.includes('"PLANNER_RESPONSE"'))) {
    const step = JSON.parse(line);
    if (step.type === 'PLANNER_RESPONSE' && typeof step.content === 'string' && step.content !== '' && (step.tool_calls ?? []).length === 0) {
      finalResponse = step.content;
    }
  }

  return finalResponse;
}

function cutEntryText(text: string): string {
  return text.slice(0, maxEntryTextLength);
}

export function mapAgyStep(step: AgyStep, conversationId = ''): TranscriptEntry[] {
  const content = typeof step.content === 'string' ? step.content : undefined;
  if (step.type === 'USER_INPUT') {
    return [{ role: 'user', kind: 'text', text: cutEntryText(content ?? '') }];
  }

  if (step.type === 'PLANNER_RESPONSE') {
    const entries: TranscriptEntry[] = [];
    if (typeof step.thinking === 'string' && step.thinking !== '') {
      entries.push({ role: 'assistant', kind: 'text', text: cutEntryText(`Thinking: ${step.thinking}`) });
    }

    if (content !== undefined && content !== '') {
      entries.push({ role: 'assistant', kind: 'text', text: cutEntryText(content) });
    }

    for (const toolCall of step.tool_calls ?? []) {
      entries.push({ role: 'assistant', kind: 'tool_use', text: cutEntryText(`${toolCall.name} ${JSON.stringify(toolCall.args)}`) });
    }

    return entries;
  }

  if (step.type === 'GENERIC') {
    if (step.status === 'ERROR') {
      return [{ role: 'user', kind: 'tool_result', text: cutEntryText(`Error: ${String(step.error ?? content ?? '')}`) }];
    }

    if (step.status === 'CANCELED') {
      return [{ role: 'user', kind: 'tool_result', text: cutEntryText(`Canceled: ${String(step.error ?? content ?? '')}`) }];
    }

    return content === undefined ? [] : [{ role: 'user', kind: 'tool_result', text: cutEntryText(content) }];
  }

  if (step.type === 'ERROR_MESSAGE') {
    return [{ role: 'assistant', kind: 'text', text: cutEntryText(`Error${step.error_code === undefined ? '' : ` ${String(step.error_code)}`}: ${String(step.error ?? content ?? '')}`) }];
  }

  if (step.type === 'CHECKPOINT') {
    return [{ role: 'user', kind: 'text', text: cutEntryText(`Context compacted: ${content ?? ''}`) }];
  }

  const stepType = String(step.type);
  if (!unmappedStepTypes.has(stepType)) {
    unmappedStepTypes.add(stepType);
    diagnostics.detail('agy_step_type_unmapped', { stepType, conversationId, consequence: 'steps of this type are not shown in the transcript' });
  }

  return [];
}

export async function readAgyTranscriptFile(transcriptPath: string, conversationId: string): Promise<TranscriptView> {
  let mtimeMs: number;
  let size: number;
  try {
    ({ mtimeMs, size } = await stat(transcriptPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== missingFileCode) {
      throw error;
    }

    diagnostics.warn('agy_transcript_missing', { conversationId, transcriptPath, reason: String(error), consequence: 'the transcript is shown empty instead of failing the whole web poll' });
    return emptyTranscript;
  }

  const cachedView = transcriptViews.get(conversationId);
  if (cachedView !== undefined && cachedView.mtimeMs === mtimeMs && cachedView.size === size) {
    cachedView.usedAt = Date.now();
    return cachedView.view;
  }

  const { lines } = await readCompleteAgyLines(transcriptPath, false, transcriptReadBytes);
  const entries = parseAgySteps(lines, transcriptPath, conversationId).flatMap(step => mapAgyStep(step, conversationId));
  const view: TranscriptView = { version: Math.round(mtimeMs), entries: entries.slice(-maxEntryCount), isTailTooLarge: entries.length > maxEntryCount };
  transcriptViews.set(conversationId, { mtimeMs, size, view, usedAt: Date.now() });
  diagnostics.detail('agy_transcript_read', { conversationId, transcriptPath, mtimeMs, size, lineCount: lines.length, entryCount: entries.length, isTailTooLarge: view.isTailTooLarge });
  return view;
}

export async function readConversationTranscript(conversationId: string): Promise<TranscriptView> {
  return readAgyTranscriptFile(agyTranscriptPath(conversationId), conversationId);
}

export async function lookUpAgyExecutable(reason: string): Promise<void> {
  const startedAt = performance.now();
  try {
    const { stdout } = await execFileAsync('where.exe', [toolName], { encoding: 'utf8' });
    const previousPath = agyExecutable;
    agyExecutable = stdout.split(/\r?\n/)[0];
    diagnostics.log('executable_resolved', { tool: toolName, path: agyExecutable, previousPath: previousPath ?? null, reason, lookupMilliseconds: Math.round(performance.now() - startedAt) });
  } catch (error) {
    diagnostics.warn('executable_lookup_failed', { tool: toolName, cachedPath: agyExecutable ?? null, reason, failure: String(error), lookupMilliseconds: Math.round(performance.now() - startedAt), action: 'agy launches are refused until a later launch finds agy on PATH' });
  }

  const shellStartedAt = performance.now();
  try {
    const { stdout } = await execFileAsync('where.exe', [shellToolName], { encoding: 'utf8' });
    const previousPath = shellExecutable;
    shellExecutable = stdout.split(/\r?\n/)[0];
    diagnostics.log('executable_resolved', { tool: shellToolName, path: shellExecutable, previousPath: previousPath ?? null, reason: `${reason} (agy chats start inside ${shellToolName})`, lookupMilliseconds: Math.round(performance.now() - shellStartedAt) });
  } catch (error) {
    diagnostics.warn('executable_lookup_failed', { tool: shellToolName, cachedPath: shellExecutable ?? null, reason, failure: String(error), lookupMilliseconds: Math.round(performance.now() - shellStartedAt), action: 'agy launches are refused until a later launch finds pwsh on PATH' });
  }
}

// The cached path of `name`, or a thrown error that starts a fresh PATH lookup so the next launch can succeed.
function isExecutablePresent(filePath: string): boolean {
  if (existsSync(filePath)) {
    return true;
  }

  try {
    lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function findExecutable(name: string, cachedPath: string | undefined): string {
  if (cachedPath === undefined || !isExecutablePresent(cachedPath)) {
    void lookUpAgyExecutable(cachedPath === undefined ? `a launch found no cached ${name} path` : `the cached path ${cachedPath} no longer exists`);
    throw new Error(`The ${name} executable ${cachedPath ?? '(not found at startup)'} is not available. It is being looked up on PATH again; retry the launch.`);
  }

  return cachedPath;
}

export function quoteForPowerShell(value: string): string {
  return `'${value.replaceAll(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`;
}

// agy run straight from its exe, so the terminal ends when agy exits. Visible run-story agents need this:
// their onExit hook collects the output, which a shell left open by agyInShellCommand would never trigger.
export function agyDirectCommand(agyArgs: string[]) {
  return { file: findExecutable(toolName, agyExecutable), args: agyArgs };
}

// agy starts inside a PowerShell, as if `agy` was typed at a prompt: the user's profile and PATH are loaded,
// and when agy exits the tab stays open at a prompt in the same folder instead of closing.
function agyInShellCommand(agyArgs: string[]) {
  const shellPath = findExecutable(shellToolName, shellExecutable);
  const agyPath = findExecutable(toolName, agyExecutable);
  mkdirSync(agyLogFolder, { recursive: true });
  const stamp = new Date().toISOString().replaceAll(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const assignedLogPath = join(agyLogFolder, `${stamp}-${randomBytes(4).toString('hex')}.log`);
  const launch = buildAgyLaunchArgs(agyArgs, assignedLogPath);
  if (launch.expectedConversationId !== undefined) {
    expectedConversationIds.set(launch.logPath, launch.expectedConversationId);
  }

  const typedLine = ['&', quoteForPowerShell(agyPath), ...launch.args.map(quoteForPowerShell)].join(' ');
  diagnostics.log('agy_log_file_assigned', { logPath: launch.logPath, agyArgs, launchArgs: launch.args, expectedConversationId: launch.expectedConversationId, userLogFileKept: launch.userLogFileKept, noServerAdded: launch.noServerAdded, reason: 'agy writes the Streaming conversation line to this log, which is how AiHub learns which conversation this terminal holds' });
  diagnostics.detail('agy_shell_command_built', { shellPath, agyPath, agyArgs, launchArgs: launch.args, typedLine, meaning: 'the line pwsh runs as if typed at its prompt; -NoExit keeps the shell open after agy exits' });
  return { file: shellPath, args: ['-NoLogo', '-NoExit', '-Command', typedLine], agyLogPath: launch.logPath };
}

export function buildAgyLaunchArgs(agyArgs: string[], logPath: string) {
  const userLogFileIndex = agyArgs.indexOf('--log-file');
  const userLogFileKept = userLogFileIndex >= 0 && agyArgs[userLogFileIndex + 1] !== undefined;
  const watchedLogPath = userLogFileKept ? agyArgs[userLogFileIndex + 1] : logPath;
  const noServerAdded = !agyArgs.includes('--server') && !agyArgs.includes('--no-server');
  const args = [...(userLogFileKept ? [] : ['--log-file', logPath]), ...(noServerAdded ? ['--no-server'] : []), ...agyArgs];
  const resumeIndex = agyArgs.findIndex(argument => resumeFlags.includes(argument));
  const resumeValue = resumeIndex >= 0 ? agyArgs[resumeIndex + 1] : undefined;
  const expectedConversationId = isConversationId(resumeValue) ? resumeValue : undefined;
  return { args, logPath: watchedLogPath, expectedConversationId, userLogFileKept, noServerAdded };
}

export function parseAgyLogLines(lines: string[]) {
  let conversationId: string | undefined;
  let matchedLine: string | undefined;
  let quotaLine: string | undefined;
  for (const line of lines) {
    const match = conversationLinePattern.exec(line);
    if (match !== null) {
      conversationId = match[2].toLowerCase();
      matchedLine = line;
      quotaLine = undefined;
    } else if (quotaErrorPattern.test(line)) {
      quotaLine = line;
    }
  }

  return { conversationId, matchedLine, quotaLine };
}

function hasAgyLogPath(terminal: terminals.HostedTerminal): terminal is LiveAgyTerminal {
  return terminal.agyLogPath !== undefined;
}

function findLiveAgyTerminals(): LiveAgyTerminal[] {
  return findAgyChatTerminals().filter(hasAgyLogPath);
}

function describeBinding(terminal: LiveAgyTerminal, state: LogState): AgyBinding {
  return { ptyPid: terminal.pid, logPath: terminal.agyLogPath, cwd: terminal.cwd, startedAt: terminal.startedAt, conversationId: state.conversationId, matchedLine: state.matchedLine, boundAt: state.boundAt, quotaLine: state.quotaLine, quotaSeenAt: state.quotaSeenAt, source: state.source };
}

async function readNewLogLines(logPath: string, state: LogState): Promise<{ lines: string[]; size: number | undefined }> {
  let size: number;
  try {
    size = (await stat(logPath)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== missingFileCode) {
      throw error;
    }

    return { lines: [], size: undefined };
  }

  if (size < state.offset) {
    diagnostics.log('agy_log_reset', { logPath, previousOffset: state.offset, size, reason: 'the log is shorter than the offset already read, so it is read again from the start' });
    state.offset = 0;
  }

  if (size === state.offset) {
    return { lines: [], size };
  }

  const handle = await open(logPath, 'r');
  try {
    const buffer = Buffer.alloc(size - state.offset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, state.offset);
    const completeBytes = buffer.subarray(0, bytesRead).lastIndexOf(0x0a) + 1;
    state.offset += completeBytes;
    return { lines: buffer.subarray(0, completeBytes).toString('utf8').split(/\r?\n/).filter(line => line !== ''), size };
  } finally {
    await handle.close();
  }
}

function applyLogLines(terminal: LiveAgyTerminal, state: LogState, lines: string[], size: number): void {
  const logPath = terminal.agyLogPath;
  const parsed = parseAgyLogLines(lines);
  const now = Date.now();
  if (parsed.conversationId !== undefined && parsed.conversationId !== state.conversationId) {
    const previousConversationId = state.conversationId;
    if (previousConversationId === undefined) {
      diagnostics.log('agy_conversation_bound', { ptyPid: terminal.pid, logPath, cwd: terminal.cwd, conversationId: parsed.conversationId, source: 'log', matchedLine: parsed.matchedLine, logBytesRead: state.offset, terminalStartedAt: terminal.startedAt, secondsSinceStart: Math.round((now - terminal.startedAt) / 1000) });
    } else {
      state.previousConversationIds.add(previousConversationId);
      diagnostics.log('agy_conversation_switched', { ptyPid: terminal.pid, logPath, cwd: terminal.cwd, previousConversationId, conversationId: parsed.conversationId, matchedLine: parsed.matchedLine, source: state.source, reason: '/new or /resume inside agy, or the log corrected the launch-args id' });
    }

    state.conversationId = parsed.conversationId;
    state.matchedLine = parsed.matchedLine;
    state.boundAt = now;
    state.source = 'log';
    state.quotaLine = undefined;
    state.quotaSeenAt = undefined;
  } else if (parsed.conversationId !== undefined) {
    state.source = 'log';
  }

  if (parsed.quotaLine !== undefined) {
    const isNewText = parsed.quotaLine !== state.quotaLine;
    state.quotaLine = parsed.quotaLine;
    state.quotaSeenAt = now;
    if (isNewText) {
      diagnostics.log('agy_quota_line_seen', { ptyPid: terminal.pid, logPath, conversationId: state.conversationId, quotaLine: parsed.quotaLine });
    }
  }

  if (state.conversationId === undefined) {
    const expectedConversationId = expectedConversationIds.get(logPath);
    if (expectedConversationId !== undefined) {
      state.conversationId = expectedConversationId;
      state.matchedLine = undefined;
      state.boundAt = now;
      state.source = 'launch-args';
      diagnostics.log('agy_conversation_bound', { ptyPid: terminal.pid, logPath, cwd: terminal.cwd, conversationId: expectedConversationId, source: 'launch-args', matchedLine: null, logBytesRead: state.offset, terminalStartedAt: terminal.startedAt, secondsSinceStart: Math.round((now - terminal.startedAt) / 1000) });
    } else if (!state.noneLogged) {
      state.noneLogged = true;
      diagnostics.detail('agy_binding_none', { ptyPid: terminal.pid, logPath, logBytes: size, meaning: 'nobody has typed yet; agy creates the conversation at the first message' });
    }
  }
}

async function updateBinding(terminal: LiveAgyTerminal, state: LogState): Promise<void> {
  const logPath = terminal.agyLogPath;
  const { lines, size } = await readNewLogLines(logPath, state);
  const secondsSinceStart = Math.round((Date.now() - terminal.startedAt) / 1000);
  if (size === undefined) {
    if (secondsSinceStart > logMissingSeconds) {
      diagnostics.warnRepeating(`agy_log_missing:${logPath}`, 'agy_log_missing', { ptyPid: terminal.pid, logPath, secondsSinceStart, meaning: 'agy has not created its --log-file; the chat stays a bare terminal until it does' });
    }

    return;
  }

  applyLogLines(terminal, state, lines, size);
}

export async function readAgyBinding(ptyPid: number): Promise<AgyBinding | undefined> {
  const terminal = findLiveAgyTerminals().find(candidate => candidate.pid === ptyPid);
  if (terminal === undefined) {
    return undefined;
  }

  const logPath = terminal.agyLogPath;
  let state = logStates.get(logPath);
  if (state === undefined) {
    state = { offset: 0, source: 'log', noneLogged: false, previousConversationIds: new Set() };
    logStates.set(logPath, state);
  }

  let inFlight = readsInFlight.get(logPath);
  if (inFlight === undefined) {
    inFlight = updateBinding(terminal, state).finally(() => readsInFlight.delete(logPath));
    readsInFlight.set(logPath, inFlight);
  }

  await inFlight;
  return describeBinding(terminal, state);
}

export async function refreshAgyBindings(): Promise<AgyBinding[]> {
  const liveTerminals = findLiveAgyTerminals();
  const liveLogPaths = new Set(liveTerminals.map(terminal => terminal.agyLogPath));
  for (const logPath of [...logStates.keys()]) {
    if (!liveLogPaths.has(logPath)) {
      logStates.delete(logPath);
      expectedConversationIds.delete(logPath);
      diagnostics.clearRepeating(`agy_log_missing:${logPath}`);
    }
  }

  void pruneAgyLogs(liveLogPaths);
  const bindings = await Promise.all(liveTerminals.map(async terminal => {
    try {
      return await readAgyBinding(terminal.pid);
    } catch (error) {
      diagnostics.warnRepeating(`agy_binding_read_failed:${terminal.pid}:${String(error)}`, 'agy_binding_read_failed', { ptyPid: terminal.pid, logPath: terminal.agyLogPath, failure: String(error), action: 'this terminal is left out of this refresh and stays a bare row; the other agy terminals are unaffected' });
      return undefined;
    }
  }));
  return bindings.filter((binding): binding is AgyBinding => binding !== undefined);
}

function holdsConversation(terminal: terminals.HostedTerminal, conversationId: string, isPreviousIncluded: boolean): boolean {
  if (guessedConversationIds.get(terminal.pid) === conversationId) {
    return true;
  }

  const state = terminal.agyLogPath === undefined ? undefined : logStates.get(terminal.agyLogPath);
  return state !== undefined && (state.conversationId === conversationId || (isPreviousIncluded && state.previousConversationIds.has(conversationId)));
}

function findAgyChatTerminals(): terminals.HostedTerminal[] {
  return terminals.list().filter(terminal => terminal.kind === toolName && terminal.agentId === undefined);
}

export function findAgyTerminalPid(conversationId: string): number | undefined {
  const holders = findAgyChatTerminals()
    .filter(terminal => holdsConversation(terminal, conversationId, false))
    .sort((first, second) => first.startedAt - second.startedAt);
  if (holders.length > 1) {
    diagnostics.warnRepeating(`agy_conversation_shared:${conversationId}`, 'agy_conversation_shared', { conversationId, ptyPids: holders.map(terminal => terminal.pid), guessedPtyPids: holders.filter(terminal => guessedConversationIds.has(terminal.pid)).map(terminal => terminal.pid), meaning: 'two live agy terminals hold one conversation (log binding or guess); the oldest terminal is used' });
  }

  return holders[0]?.pid;
}

function findAgyQuotaSeenAt(conversationId: string): number | undefined {
  const ptyPid = findAgyTerminalPid(conversationId);
  const terminal = ptyPid === undefined ? undefined : findAgyChatTerminals().find(candidate => candidate.pid === ptyPid);
  const logPath = terminal?.agyLogPath;
  return logPath === undefined ? undefined : logStates.get(logPath)?.quotaSeenAt;
}

export function isAgyConversation(conversationId: string): boolean {
  return findAgyChatTerminals().some(terminal => holdsConversation(terminal, conversationId, true));
}

async function pruneAgyLogs(liveLogPaths: Set<string>): Promise<void> {
  const now = Date.now();
  if (now - lastPruneAt < pruneIntervalMilliseconds) {
    return;
  }

  lastPruneAt = now;
  let deletedFiles = 0;
  let keptCount = 0;
  const failures: string[] = [];
  try {
    for (const fileName of await readdir(agyLogFolder)) {
      const filePath = join(agyLogFolder, fileName);
      if (!fileName.endsWith('.log') || liveLogPaths.has(filePath)) {
        continue;
      }

      try {
        if (now - (await stat(filePath)).mtimeMs > logMaxAgeMilliseconds) {
          await unlink(filePath);
          deletedFiles += 1;
        } else {
          keptCount += 1;
        }
      } catch (error) {
        failures.push(`${fileName}: ${String(error)}`);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== missingFileCode) {
      failures.push(`${agyLogFolder}: ${String(error)}`);
    }
  }

  if (deletedFiles > 0 || failures.length > 0) {
    diagnostics.log('agy_logs_pruned', { folder: agyLogFolder, deletedFiles, keptCount, failures, rule: 'delete *.log older than 7 days that no live agy terminal uses; checked at most once an hour' });
  }
}

export async function readCompleteAgyLines(filePath: string, isTail: boolean, tailBytes: number): Promise<{ lines: string[]; isCut: boolean }> {
  const fileHandle = await open(filePath, 'r');
  try {
    const fileSize = (await fileHandle.stat()).size;
    const offset = isTail ? Math.max(0, fileSize - tailBytes) : 0;
    const length = isTail ? fileSize - offset : Math.min(fileSize, tailBytes);
    const buffer = Buffer.alloc(length);
    await fileHandle.read(buffer, 0, length, offset);
    const text = buffer.toString('utf8');
    const lines = text.split('\n');
    const isCut = offset > 0 || offset + length < fileSize;
    if (offset > 0) {
      lines.shift();
    }

    if (!text.endsWith('\n')) {
      lines.pop();
    }

    return { lines: lines.filter(line => line.trim().length > 0), isCut };
  } finally {
    await fileHandle.close();
  }
}

function parseAgySteps(lines: string[], transcriptPath: string, conversationId: string): AgyStep[] {
  const steps: AgyStep[] = [];
  lines.forEach((line, lineIndex) => {
    try {
      steps.push(JSON.parse(line) as AgyStep);
    } catch (error) {
      diagnostics.warnRepeating(`agy_transcript_line_skipped:${transcriptPath}:${lineIndex + 1}`, 'agy_transcript_line_skipped', { conversationId, transcriptPath, lineNumber: lineIndex + 1, lineStart: line.slice(0, 120), failure: String(error), action: 'this line is skipped and the rest of the transcript is used' });
    }
  });
  return steps;
}

function hasToolCalls(step: AgyStep): boolean {
  return Array.isArray(step.tool_calls) && step.tool_calls.length > 0;
}

export function classifyAgyTurn(lastStep: AgyStep | undefined, mtimeMs: number, nowMs: number, quotaSeenAt: number | undefined): AgyTurnState {
  if (lastStep === undefined) {
    return 'none';
  }

  if (lastStep.type === 'PLANNER_RESPONSE' && typeof lastStep.content === 'string' && lastStep.content !== '' && !hasToolCalls(lastStep)) {
    return 'finished';
  }

  const isFailedTool = lastStep.type === 'GENERIC' && (lastStep.status === 'ERROR' || lastStep.status === 'CANCELED');
  const isQuotaAfterWrite = quotaSeenAt !== undefined && quotaSeenAt > mtimeMs;
  const isStale = nowMs - mtimeMs > staleTurnMilliseconds;
  if (isFailedTool || lastStep.type === 'ERROR_MESSAGE' || isQuotaAfterWrite || isStale) {
    return 'stopped';
  }

  return 'in_progress';
}

function firstNonEmptyLine(text: string): string | undefined {
  return text.split(/\r?\n/).map(line => line.trim()).find(line => line !== '');
}

function stripUserRequestWrapper(content: string): string {
  const withoutOpening = content.replace(/^\s*<USER_REQUEST>/, '');
  const closingIndex = withoutOpening.indexOf('</USER_REQUEST>');
  return closingIndex >= 0 ? withoutOpening.slice(0, closingIndex) : withoutOpening;
}

function pickRowName(row: { title: string; preview: string } | undefined): string | undefined {
  const title = row?.title.trim() ?? '';
  if (title !== '') {
    return title;
  }

  return firstNonEmptyLine(row?.preview ?? '');
}

export function pickAgyName(row: { title: string; preview: string } | undefined, firstPrompt: string | undefined, cwd: string): string {
  const rowName = pickRowName(row);
  if (rowName !== undefined) {
    return rowName;
  }

  const promptLine = firstNonEmptyLine(stripUserRequestWrapper(firstPrompt ?? ''));
  return promptLine ?? `agy · ${basename(cwd)}`;
}

async function readAgyFirstInput(conversationId: string): Promise<AgyFirstInput | undefined> {
  const cachedInput = firstPrompts.get(conversationId);
  if (cachedInput !== undefined) {
    return cachedInput;
  }

  const transcriptPath = agyTranscriptPath(conversationId);
  try {
    const { lines } = await readCompleteAgyLines(transcriptPath, false, firstPromptHeadBytes);
    const firstInput = parseAgySteps(lines, transcriptPath, conversationId).find(step => step.type === 'USER_INPUT' && typeof step.content === 'string');
    if (firstInput === undefined) {
      return undefined;
    }

    const createdAt = Date.parse(String(firstInput.created_at ?? ''));
    const input: AgyFirstInput = { prompt: String(firstInput.content).slice(0, maxEntryTextLength), firstInputTime: Number.isNaN(createdAt) ? undefined : createdAt };
    firstPrompts.set(conversationId, input);
    return input;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== missingFileCode) {
      throw error;
    }

    return undefined;
  }
}

export function findLastAgyAssistantText(lines: string[]): string | undefined {
  for (const line of lines.toReversed()) {
    let step: AgyStep;
    try {
      step = JSON.parse(line) as AgyStep;
    } catch {
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE' && typeof step.content === 'string' && step.content !== '') {
      return step.content;
    }
  }

  return undefined;
}

const subagentUuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function unwrapAgyArg(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  let text = value.trim();
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === 'string') {
        text = parsed.trim();
      }
    } catch {
      // Keep the raw string if it is not JSON-encoded.
    }
  }

  return text === '' ? undefined : text;
}

function readSubagentIdFromStep(step: AgyStep | undefined): string | undefined {
  if (step === undefined || step.type !== 'GENERIC' || typeof step.content !== 'string') {
    return undefined;
  }

  const match = step.content.match(subagentUuidPattern);
  return match?.[0];
}

export function extractAgySubagents(steps: AgyStep[]): AgySubagentRef[] {
  const refsById = new Map<string, AgySubagentRef>();
  for (let stepIndex = 0; stepIndex < steps.length; stepIndex++) {
    const step = steps[stepIndex];
    if (step.type !== 'PLANNER_RESPONSE' || !Array.isArray(step.tool_calls) || step.tool_calls.length === 0) {
      continue;
    }

    const parsedCreatedAt = Date.parse(String(step.created_at ?? ''));
    const startedAt = Number.isNaN(parsedCreatedAt) ? 0 : parsedCreatedAt;

    step.tool_calls.forEach((toolCall, callIndex) => {
      if (toolCall.name !== 'invoke_subagent') {
        return;
      }

      const args = (toolCall.args !== null && typeof toolCall.args === 'object' ? toolCall.args : {}) as Record<string, unknown>;
      const role = unwrapAgyArg(args.Role ?? args.role);
      const typeName = unwrapAgyArg(args.TypeName ?? args.type_name);
      const modelArg = unwrapAgyArg(args.Model ?? args.model);
      const prompt = unwrapAgyArg(args.Prompt ?? args.prompt);

      let subagentId = readSubagentIdFromStep(steps[stepIndex + 1 + callIndex]);
      if (subagentId === undefined) {
        for (let scanIndex = stepIndex + 1; scanIndex < steps.length; scanIndex++) {
          if (steps[scanIndex].type === 'PLANNER_RESPONSE') {
            break;
          }

          const candidateId = readSubagentIdFromStep(steps[scanIndex]);
          if (candidateId !== undefined && !refsById.has(candidateId)) {
            subagentId = candidateId;
            break;
          }
        }
      }

      if (subagentId === undefined || refsById.has(subagentId)) {
        return;
      }

      const promptSummary = firstNonEmptyLine(prompt ?? '')?.slice(0, 60) ?? '';
      const description = role !== undefined && typeName !== undefined && role.toLowerCase() !== typeName.toLowerCase()
        ? typeName
        : promptSummary;
      const model = modelArg !== undefined && modelArg.toLowerCase() !== 'inherit' ? modelArg : undefined;

      refsById.set(subagentId, {
        conversationId: subagentId,
        agentType: role ?? typeName ?? 'subagent',
        roleName: role,
        description,
        model,
        startedAt,
      });
    });
  }

  return [...refsById.values()];
}

async function readAgySubagentRefs(conversationId: string): Promise<AgySubagentRef[]> {
  const transcriptPath = agyTranscriptPath(conversationId);
  let mtimeMs: number;
  let size: number;
  try {
    ({ mtimeMs, size } = await stat(transcriptPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === missingFileCode) {
      return [];
    }

    throw error;
  }

  const cached = subagentsCache.get(conversationId);
  if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === size) {
    cached.usedAt = Date.now();
    return cached.refs;
  }

  const text = await readFile(transcriptPath, 'utf8');
  if (!text.includes('invoke_subagent')) {
    subagentsCache.set(conversationId, { mtimeMs, size, refs: [], usedAt: Date.now() });
    return [];
  }

  const lines = text.split('\n').filter(line => line.trim() !== '');
  const refs = extractAgySubagents(parseAgySteps(lines, transcriptPath, conversationId));
  subagentsCache.set(conversationId, { mtimeMs, size, refs, usedAt: Date.now() });
  return refs;
}

async function readAgySubagents(conversationId: string): Promise<AgentSummary[]> {
  const refs = await readAgySubagentRefs(conversationId);
  if (refs.length === 0) {
    return [];
  }

  const nowMs = Date.now();
  return Promise.all(refs.map(async ref => {
    let lastStepResult: { lastStep: AgyStep | undefined; lastAssistantText: string | undefined; mtimeMs: number } | undefined;
    try {
      lastStepResult = await readAgyLastStep(ref.conversationId);
    } catch {
      lastStepResult = undefined;
    }

    const turnState = lastStepResult === undefined
      ? (ref.startedAt > 0 && nowMs - ref.startedAt <= staleTurnMilliseconds ? 'in_progress' : 'none')
      : classifyAgyTurn(lastStepResult.lastStep, lastStepResult.mtimeMs, nowMs, undefined);
    const stepModel = typeof lastStepResult?.lastStep?.model === 'string' && lastStepResult.lastStep.model !== ''
      ? lastStepResult.lastStep.model
      : undefined;

    return {
      agentId: ref.conversationId,
      agentType: ref.agentType,
      roleName: ref.roleName,
      description: ref.description,
      model: ref.model ?? stepModel,
      isFinished: turnState !== 'in_progress',
      startedAt: ref.startedAt || (lastStepResult?.mtimeMs ?? nowMs),
    };
  }));
}

async function readAgyLastStep(conversationId: string): Promise<{ lastStep: AgyStep | undefined; lastAssistantText: string | undefined; mtimeMs: number } | undefined> {
  const transcriptPath = agyTranscriptPath(conversationId);
  let mtimeMs: number;
  let size: number;
  try {
    ({ mtimeMs, size } = await stat(transcriptPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== missingFileCode) {
      throw error;
    }

    diagnostics.warnRepeating(`agy_transcript_missing:${conversationId}`, 'agy_transcript_missing', { conversationId, transcriptPath, reason: String(error), consequence: 'the chat is listed as idle with a folder name until the transcript appears' });
    return undefined;
  }

  const cachedEntry = turnCache.get(conversationId);
  if (cachedEntry !== undefined && cachedEntry.mtimeMs === mtimeMs && cachedEntry.size === size) {
    cachedEntry.usedAt = Date.now();
    return { lastStep: cachedEntry.lastStep, lastAssistantText: cachedEntry.lastAssistantText, mtimeMs };
  }

  let { lines, isCut } = await readCompleteAgyLines(transcriptPath, true, turnTailBytes);
  if (lines.length === 0 && isCut) {
    ({ lines, isCut } = await readCompleteAgyLines(transcriptPath, true, Number.MAX_SAFE_INTEGER));
  }

  const steps = parseAgySteps(lines, transcriptPath, conversationId);
  const lastStep = steps[steps.length - 1];
  const lastAssistantText = findLastAgyAssistantText(lines);
  turnCache.set(conversationId, { mtimeMs, size, lastStep, lastAssistantText, usedAt: Date.now() });
  return { lastStep, lastAssistantText, mtimeMs };
}

export async function readAgyLastAssistantText(conversationId: string): Promise<string | undefined> {
  return (await readAgyLastStep(conversationId))?.lastAssistantText;
}

export async function readAgyTurnState(conversationId: string): Promise<{ state: AgyTurnState; lastAssistantText?: string; lastStepType?: string; mtimeMs?: number }> {
  const lastStepResult = await readAgyLastStep(conversationId);
  if (lastStepResult === undefined) {
    return { state: 'none' };
  }

  const state = classifyAgyTurn(lastStepResult.lastStep, lastStepResult.mtimeMs, Date.now(), findAgyQuotaSeenAt(conversationId));
  return { state, lastAssistantText: lastStepResult.lastAssistantText, lastStepType: lastStepResult.lastStep?.type, mtimeMs: lastStepResult.mtimeMs };
}

async function readAgySummaryRows(stampsById: Map<string, string>, guessSince: number | undefined): Promise<boolean> {
  const now = Date.now();
  if (now - lastSummaryQueryAt < summaryQueryFloorMilliseconds || (stampsById.size === 0 && guessSince === undefined)) {
    return false;
  }

  lastSummaryQueryAt = now;
  const conditions: string[] = [];
  const parameters: string[] = [];
  if (stampsById.size > 0) {
    conditions.push(`conversation_id IN (${[...stampsById.keys()].map(() => '?').join(', ')})`);
    parameters.push(...stampsById.keys());
  }

  if (guessSince !== undefined) {
    conditions.push('last_user_input_time >= ?');
    parameters.push(new Date(guessSince).toISOString().replace('T', ' ').slice(0, 19));
  }

  try {
    const { DatabaseSync } = await import('node:sqlite');
    const database = new DatabaseSync(summaryDbPath, { readOnly: true, timeout: summaryBusyTimeoutMilliseconds });
    try {
      const rows = database.prepare(`SELECT conversation_id, title, preview, status, workspace_uris, last_user_input_time FROM conversation_summaries WHERE ${conditions.join(' OR ')}`).all(...parameters) as Record<string, unknown>[];
      for (const [conversationId, stamp] of stampsById) {
        summaryEntries.set(conversationId, { row: undefined, stamp, usedAt: now });
      }

      for (const row of rows) {
        const conversationId = String(row.conversation_id);
        const previous = summaryEntries.get(conversationId);
        const lastUserInputTime = Date.parse(String(row.last_user_input_time ?? '').replace(' ', 'T'));
        summaryEntries.set(conversationId, { row: { conversationId, title: String(row.title ?? ''), preview: String(row.preview ?? ''), status: String(row.status ?? ''), workspaceUris: String(row.workspace_uris ?? ''), lastUserInputTime: Number.isNaN(lastUserInputTime) ? 0 : lastUserInputTime }, stamp: previous?.stamp ?? '', usedAt: now });
      }

      diagnostics.detail('agy_summary_db_read', { dbPath: summaryDbPath, requestedConversationIds: [...stampsById.keys()], guessSince: guessSince ?? null, rowCount: rows.length });
      return true;
    } finally {
      database.close();
    }
  } catch (error) {
    diagnostics.warnRepeating(`agy_summary_db_unreadable:${String(error)}`, 'agy_summary_db_unreadable', { dbPath: summaryDbPath, failure: String(error), conversationIds: [...stampsById.keys()], action: 'the last read names are kept; chats without a cached row use the first prompt or the folder name' });
    return false;
  }
}

async function normalizeFolder(folder: string): Promise<string> {
  let resolved: string;
  try {
    resolved = await realpath(folder);
  } catch {
    resolved = folder;
  }

  return resolved.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
}

async function readWorkspaceFolderKeys(workspaceUris: string): Promise<string[]> {
  try {
    const uris = JSON.parse(workspaceUris) as unknown;
    return Array.isArray(uris) ? await Promise.all(uris.map(uri => normalizeFolder(decodeURIComponent(String(uri).replace(fileUriPrefixPattern, ''))))) : [];
  } catch {
    return [];
  }
}

export function dropCandidatesStartedBeforeTerminals(guessTerminals: AgyGuessTerminal[], candidates: AgyGuessCandidate[], firstInputTimes: Map<string, number | undefined>) {
  const earliestStartByFolder = new Map<string, number>();
  for (const terminal of guessTerminals) {
    const earliestStart = earliestStartByFolder.get(terminal.folderKey);
    if (earliestStart === undefined || terminal.startedAt < earliestStart) {
      earliestStartByFolder.set(terminal.folderKey, terminal.startedAt);
    }
  }

  const kept: AgyGuessCandidate[] = [];
  const dropped: { conversationId: string; folderKeys: string[]; firstInputTime: number | null; earliestTerminalStart: number; reason: string }[] = [];
  for (const candidate of candidates) {
    const folderStarts = candidate.folderKeys.flatMap(folderKey => earliestStartByFolder.get(folderKey) ?? []);
    if (folderStarts.length === 0) {
      kept.push(candidate);
      continue;
    }

    const earliestTerminalStart = Math.min(...folderStarts);
    const firstInputTime = firstInputTimes.get(candidate.conversationId);
    if (firstInputTime === undefined) {
      dropped.push({ conversationId: candidate.conversationId, folderKeys: candidate.folderKeys, firstInputTime: null, earliestTerminalStart, reason: 'the transcript head has no USER_INPUT with a created_at, so its start time is unknown' });
    } else if (firstInputTime < earliestTerminalStart - guessWindowMilliseconds) {
      dropped.push({ conversationId: candidate.conversationId, folderKeys: candidate.folderKeys, firstInputTime, earliestTerminalStart, reason: 'its first USER_INPUT predates the oldest pending agy terminal in its folder, so it belongs to an earlier agy run' });
    } else {
      kept.push(candidate);
    }
  }

  return { kept, dropped };
}

export function findReplacedGuesses(bindings: AgyBinding[], guessedIds: Map<number, string>) {
  return bindings.flatMap(binding => {
    const guessedId = guessedIds.get(binding.ptyPid);
    return guessedId !== undefined && binding.conversationId !== undefined ? [{ binding, guessedId, conversationId: binding.conversationId }] : [];
  });
}

export function pickGuessedConversations(guessTerminals: AgyGuessTerminal[], candidates: AgyGuessCandidate[]) {
  const groups: { folderKey: string; ptyPids: number[]; candidateIds: string[]; chosen: { ptyPid: number; conversationId: string }[]; rule: string }[] = [];
  const terminalsByFolder = new Map<string, AgyGuessTerminal[]>();
  for (const terminal of guessTerminals) {
    terminalsByFolder.set(terminal.folderKey, [...(terminalsByFolder.get(terminal.folderKey) ?? []), terminal]);
  }

  const candidatesByFolder = new Map<string, AgyGuessCandidate[]>();
  for (const candidate of candidates) {
    for (const folderKey of new Set(candidate.folderKeys)) {
      candidatesByFolder.set(folderKey, [...(candidatesByFolder.get(folderKey) ?? []), candidate]);
    }
  }

  for (const [folderKey, unsortedTerminals] of terminalsByFolder) {
    const folderTerminals = unsortedTerminals.sort((first, second) => first.startedAt - second.startedAt);
    const earliestStart = folderTerminals[0].startedAt - guessWindowMilliseconds;
    const folderCandidates = (candidatesByFolder.get(folderKey) ?? [])
      .filter(candidate => candidate.lastUserInputTime >= earliestStart)
      .sort((first, second) => first.lastUserInputTime - second.lastUserInputTime);
    const isMatch = folderCandidates.length > 0 && folderCandidates.length === folderTerminals.length;
    const rule = isMatch
      ? 'terminal and candidate counts match: the oldest terminal gets the oldest conversation'
      : `${folderCandidates.length} candidates for ${folderTerminals.length} terminals: nothing is bound, the chats stay bare rows`;
    groups.push({
      folderKey,
      ptyPids: folderTerminals.map(terminal => terminal.ptyPid),
      candidateIds: folderCandidates.map(candidate => candidate.conversationId),
      chosen: isMatch ? folderTerminals.map((terminal, index) => ({ ptyPid: terminal.ptyPid, conversationId: folderCandidates[index].conversationId })) : [],
      rule,
    });
  }

  return groups;
}

async function findGuessTerminals(): Promise<terminals.HostedTerminal[]> {
  const now = Date.now();
  const unboundTerminals = terminals.list().filter(terminal => terminal.kind === toolName
    && terminal.agentId === undefined
    && !guessedConversationIds.has(terminal.pid));
  const isPendingByIndex = await Promise.all(unboundTerminals.map(async terminal => terminal.agyLogPath === undefined
    || (now - terminal.startedAt > logMissingSeconds * 1000 && !(await pathExists(terminal.agyLogPath)))));
  return unboundTerminals.filter((_terminal, index) => isPendingByIndex[index]);
}

async function guessConversations(boundIds: Set<string>): Promise<AgySessionEntry[]> {
  const pending = await findGuessTerminals();
  if (pending.length === 0) {
    return [];
  }

  const previousIds = [...logStates.values()].flatMap(state => [...state.previousConversationIds]);
  const claimedIds = new Set([...boundIds, ...guessedConversationIds.values(), ...previousIds]);
  const candidateRows = [...summaryEntries.values()]
    .map(entry => entry.row)
    .filter((row): row is AgySummaryRow => row !== undefined && !claimedIds.has(row.conversationId));
  const allCandidates = await Promise.all(candidateRows.map(async row => ({ conversationId: row.conversationId, folderKeys: await readWorkspaceFolderKeys(row.workspaceUris), lastUserInputTime: row.lastUserInputTime })));
  const guessTerminals = await Promise.all(pending.map(async terminal => ({ ptyPid: terminal.pid, folderKey: await normalizeFolder(terminal.cwd), startedAt: terminal.startedAt })));
  const pendingFolderKeys = new Set(guessTerminals.map(terminal => terminal.folderKey));
  const firstInputTimes = new Map<string, number | undefined>();
  for (const candidate of allCandidates.filter(candidate => candidate.folderKeys.some(folderKey => pendingFolderKeys.has(folderKey)))) {
    try {
      firstInputTimes.set(candidate.conversationId, (await readAgyFirstInput(candidate.conversationId))?.firstInputTime);
    } catch (error) {
      firstInputTimes.set(candidate.conversationId, undefined);
      diagnostics.warnRepeating(`agy_guess_first_input_unreadable:${candidate.conversationId}`, 'agy_guess_first_input_unreadable', { conversationId: candidate.conversationId, failure: String(error), action: 'this conversation is not offered as a guess for any terminal' });
    }
  }

  const { kept: candidates, dropped } = dropCandidatesStartedBeforeTerminals(guessTerminals, allCandidates, firstInputTimes);
  const pendingByPid = new Map(pending.map(terminal => [terminal.pid, terminal]));
  const candidatesById = new Map(candidates.map(candidate => [candidate.conversationId, candidate]));
  const entries: AgySessionEntry[] = [];
  for (const group of pickGuessedConversations(guessTerminals, candidates)) {
    const droppedHere = dropped.filter(droppedCandidate => droppedCandidate.folderKeys.includes(group.folderKey));
    const signature = `${group.ptyPids.join(',')}|${group.candidateIds.join(',')}|${droppedHere.map(droppedCandidate => droppedCandidate.conversationId).join(',')}`;
    if (loggedGuessSignatures.get(group.folderKey) !== signature) {
      loggedGuessSignatures.set(group.folderKey, signature);
      diagnostics.log('agy_conversation_guess', {
        folderKey: group.folderKey,
        terminals: group.ptyPids.flatMap(ptyPid => pendingByPid.get(ptyPid) ?? []).map(terminal => ({ ptyPid: terminal.pid, cwd: terminal.cwd, terminalStartedAt: terminal.startedAt })),
        candidates: group.candidateIds.flatMap(conversationId => candidatesById.get(conversationId) ?? []).map(candidate => ({ conversationId: candidate.conversationId, workspaceFolders: candidate.folderKeys, lastUserInputTime: candidate.lastUserInputTime, firstInputTime: firstInputTimes.get(candidate.conversationId) ?? null })),
        droppedCandidates: droppedHere,
        excludedPreviousConversationIds: previousIds,
        chosen: group.chosen,
        rule: group.rule,
      });
    }

    for (const choice of group.chosen) {
      const terminal = pendingByPid.get(choice.ptyPid);
      if (terminal !== undefined) {
        guessedConversationIds.set(choice.ptyPid, choice.conversationId);
        entries.push({ ptyPid: terminal.pid, cwd: terminal.cwd, startedAt: terminal.startedAt, conversationId: choice.conversationId });
      }
    }
  }

  return entries;
}

async function readTranscriptStamp(conversationId: string): Promise<string> {
  try {
    const { mtimeMs, size } = await stat(agyTranscriptPath(conversationId));
    return `${mtimeMs}:${size}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== missingFileCode) {
      throw error;
    }

    return 'missing';
  }
}

async function summarizeAgyChat(entry: AgySessionEntry): Promise<SessionSummary> {
  const summaryEntry = summaryEntries.get(entry.conversationId);
  if (summaryEntry !== undefined) {
    summaryEntry.usedAt = Date.now();
  }

  const row = summaryEntry?.row;
  const firstPrompt = pickRowName(row) !== undefined ? undefined : (await readAgyFirstInput(entry.conversationId))?.prompt;
  const lastStepResult = await readAgyLastStep(entry.conversationId);
  const turnState = lastStepResult === undefined ? 'none' : classifyAgyTurn(lastStepResult.lastStep, lastStepResult.mtimeMs, Date.now(), entry.quotaSeenAt);
  const status = turnState === 'in_progress' ? 'busy' : 'idle';
  const statusKey = `${entry.conversationId}|${status}|${turnState}`;
  if (loggedStatusKeys.get(entry.ptyPid) !== statusKey) {
    loggedStatusKeys.set(entry.ptyPid, statusKey);
    diagnostics.detail('agy_status_derived', { ptyPid: entry.ptyPid, conversationId: entry.conversationId, status, turnState, lastStepType: lastStepResult?.lastStep?.type ?? null, lastStepStatus: lastStepResult?.lastStep?.status ?? null, transcriptAgeSeconds: lastStepResult === undefined ? null : Math.round((Date.now() - lastStepResult.mtimeMs) / 1000), quotaLine: entry.quotaLine ?? null, dbStatus: row?.status ?? null });
  }

  const agents = await readAgySubagents(entry.conversationId);
  return { tool: toolName, pid: entry.ptyPid, sessionId: entry.conversationId, name: pickAgyName(row, firstPrompt, entry.cwd), cwd: entry.cwd, startedAt: entry.startedAt, status, agents };
}

function warnSummaryFailed(entry: AgySessionEntry, error: unknown): void {
  diagnostics.warnRepeating(`agy_session_summary_failed:${entry.ptyPid}:${String(error)}`, 'agy_session_summary_failed', { ptyPid: entry.ptyPid, conversationId: entry.conversationId, failure: String(error), action: 'this chat stays a bare agy row; the rest of the list is unaffected' });
}

async function buildAgySessions(): Promise<SessionSummary[]> {
  try {
    const bindings = await refreshAgyBindings();
    const livePids = new Set(terminals.list().map(terminal => terminal.pid));
    for (const ptyPid of [...guessedConversationIds.keys()]) {
      if (!livePids.has(ptyPid)) {
        guessedConversationIds.delete(ptyPid);
      }
    }

    for (const replaced of findReplacedGuesses(bindings, guessedConversationIds)) {
      guessedConversationIds.delete(replaced.binding.ptyPid);
      diagnostics.log('agy_conversation_guess_replaced', { ptyPid: replaced.binding.ptyPid, logPath: replaced.binding.logPath, cwd: replaced.binding.cwd, guessedConversationId: replaced.guessedId, conversationId: replaced.conversationId, isSameConversation: replaced.guessedId === replaced.conversationId, bindingSource: replaced.binding.source, matchedLine: replaced.binding.matchedLine ?? null, meaning: 'the terminal now has a log binding, so the guessed id is dropped and the log binding is used' });
    }

    for (const ptyPid of [...loggedStatusKeys.keys()]) {
      if (!livePids.has(ptyPid)) {
        loggedStatusKeys.delete(ptyPid);
      }
    }

    const entries: AgySessionEntry[] = [];
    for (const binding of bindings) {
      if (binding.conversationId !== undefined) {
        entries.push({ ptyPid: binding.ptyPid, cwd: binding.cwd, startedAt: binding.startedAt, conversationId: binding.conversationId, quotaLine: binding.quotaLine, quotaSeenAt: binding.quotaSeenAt });
      }
    }

    for (const terminal of terminals.list()) {
      const guessedId = guessedConversationIds.get(terminal.pid);
      if (guessedId !== undefined) {
        entries.push({ ptyPid: terminal.pid, cwd: terminal.cwd, startedAt: terminal.startedAt, conversationId: guessedId });
      }
    }

    const stampsById = new Map<string, string>();
    const readableEntries: AgySessionEntry[] = [];
    for (const entry of entries.sort((first, second) => first.startedAt - second.startedAt)) {
      try {
        stampsById.set(entry.conversationId, await readTranscriptStamp(entry.conversationId));
        readableEntries.push(entry);
      } catch (error) {
        warnSummaryFailed(entry, error);
      }
    }

    const needsQuery = [...stampsById].some(([conversationId, stamp]) => summaryEntries.get(conversationId)?.stamp !== stamp);
    const guessTerminals = await findGuessTerminals();
    const guessSince = guessTerminals.length > 0 ? Math.min(...guessTerminals.map(terminal => terminal.startedAt)) - guessWindowMilliseconds : undefined;
    if (needsQuery || guessSince !== undefined) {
      await readAgySummaryRows(stampsById, guessSince);
    }

    const guessedEntries = await guessConversations(new Set(entries.map(entry => entry.conversationId)));
    for (const guessedEntry of guessedEntries) {
      const guessedStamp = await readTranscriptStamp(guessedEntry.conversationId);
      stampsById.set(guessedEntry.conversationId, guessedStamp);
      const guessedSummary = summaryEntries.get(guessedEntry.conversationId);
      if (guessedSummary !== undefined) {
        guessedSummary.stamp = guessedStamp;
      }

      readableEntries.push(guessedEntry);
    }

    const claimedIds = new Set<string>();
    const sessions: SessionSummary[] = [];
    for (const entry of readableEntries) {
      if (claimedIds.has(entry.conversationId)) {
        diagnostics.warnRepeating(`agy_conversation_shared:${entry.conversationId}`, 'agy_conversation_shared', { conversationId: entry.conversationId, ptyPid: entry.ptyPid, meaning: 'an older agy terminal already lists this conversation; this terminal stays a bare row' });
        continue;
      }

      claimedIds.add(entry.conversationId);
      try {
        sessions.push(await summarizeAgyChat(entry));
      } catch (error) {
        warnSummaryFailed(entry, error);
      }
    }

    return sessions.sort((first, second) => first.startedAt - second.startedAt);
  } catch (error) {
    diagnostics.warn('agy_list_sessions_failed', { failure: String(error), action: 'no agy sessions are listed this round; agy chats show as bare terminal rows and claude chats are unaffected' });
    return [];
  }
}

export function listAgySessionsShared(): Promise<SessionSummary[]> {
  if (sharedAgySessions === undefined || Date.now() - sharedAgySessions.takenAt >= sharedSessionsMilliseconds) {
    sharedAgySessions = { takenAt: Date.now(), promise: agySource.listSessions() };
  }

  return sharedAgySessions.promise;
}

registerIdleCachePruner('agySource.summaryEntries', nowMilliseconds => dropIdleEntries(
  summaryEntries,
  entry => nowMilliseconds - entry.usedAt > idleCacheMilliseconds,
  'summary row not listed in the last hour',
));

registerIdleCachePruner('agySource.turnCache', nowMilliseconds => dropIdleEntries(
  turnCache,
  entry => nowMilliseconds - Math.max(entry.mtimeMs, entry.usedAt) > idleCacheMilliseconds,
  'transcript not written and not asked for in the last hour',
));

registerIdleCachePruner('agySource.subagentsCache', nowMilliseconds => dropIdleEntries(
  subagentsCache,
  entry => nowMilliseconds - Math.max(entry.mtimeMs, entry.usedAt) > idleCacheMilliseconds,
  'transcript not written and not asked for in the last hour',
));

registerIdleCachePruner('agySource.transcriptViews', nowMilliseconds => dropIdleEntries(
  transcriptViews,
  entry => nowMilliseconds - Math.max(entry.mtimeMs, entry.usedAt) > idleCacheMilliseconds,
  'transcript not written and not asked for in the last hour',
));

registerIdleCachePruner('agySource.firstPrompts', () => capInsertionOrder(firstPrompts, firstPromptsMaximumCount, `newest ${firstPromptsMaximumCount} conversation ids in insertion order`));

export const agySource: SessionSource = {
  tool: toolName,

  async listSessions() {
    return buildAgySessions();
  },

  async readTranscript(sessionId: string) {
    if (!isConversationId(sessionId)) {
      diagnostics.warn('agy_transcript_id_invalid', { sessionId, consequence: 'an empty transcript is returned' });
      return emptyTranscript;
    }

    return readConversationTranscript(sessionId);
  },

  async readAgentTranscript(_sessionId: string, agentId: string) {
    if (!isConversationId(agentId)) {
      diagnostics.warn('agy_agent_transcript_id_invalid', { agentId, consequence: 'an empty transcript is returned' });
      return emptyTranscript;
    }

    return readConversationTranscript(agentId);
  },

  newChatCommand(args: string[]) {
    return agyInShellCommand(args);
  },

  resumeCommand(sessionId: string) {
    return agyInShellCommand(['--conversation', sessionId]);
  },
};
