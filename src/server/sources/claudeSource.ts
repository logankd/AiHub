import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { promisify } from 'node:util';
import { pathExists } from '../asyncFs.ts';
import * as diagnostics from '../diagnostics.ts';
import { capInsertionOrder, dropIdleEntries, idleCacheMilliseconds, registerIdleCachePruner } from '../idleCaches.ts';
import type { AgentSummary, SessionSource, SessionSummary, TranscriptEntry, TranscriptView } from './sessionSource.ts';

const claudeFolder = join(homedir(), '.claude');
const sessionsFolder = join(claudeFolder, 'sessions');
const projectsFolder = join(claudeFolder, 'projects');
const tailBytes = 200_000;
const headBytes = 64_000;
const customTitlePrefix = '{"type":"custom-title"';
const aiTitlePrefix = '{"type":"ai-title"';
const derivedNameSource = 'derived';
const maxEntryTextLength = 2000;
const toolName = 'claude';
const execFileAsync = promisify(execFile);
const missingFileCode = 'ENOENT';
const rescanIntervalMilliseconds = 15_000;
const subagentsFolderName = 'subagents';
const agentFilePrefix = 'agent-';
const agentMetaSuffix = '.meta.json';
const roleFilePattern = /agents[\\/]+(researcher|clerk|planner|challenger|implementer|slice-tester|security|reviewer|test-updater|verifier)\.md/;
const modelFamilyPattern = /(opus|sonnet|haiku|fable)/i;
// run-story's own agent types (rs-implementer ...) carry the role in their name.
const runStoryAgentPrefix = 'rs-';
// Subagents run inside their session's process. One whose transcript was last written before the session's current
// process started was left behind by an earlier process of that session (a kill, a crash or an AiHub re-adopt) and
// never got `finished` in its metadata, so it is counted as finished. The grace covers clock and write-time noise.
const orphanedSubagentGraceMilliseconds = 5_000;
// Agent ids already logged as orphaned, so each is logged once per AiHub run.
const loggedOrphanedAgentIds = new Set<string>();

interface CacheEntry {
  mtimeMs: number;
  size: number;
  value: any;
}

interface SessionTitles {
  size: number;
  partialLine: Buffer;
  customTitle?: string;
  aiTitle?: string;
  firstPrompt?: string;
}

const cache = new Map<string, CacheEntry>();
const sessionTitles = new Map<string, SessionTitles>();
// The first prompt of an agent never changes, so the role found in it is kept for good. Null means no role file was named.
const agentRoleNames = new Map<string, string | null>();
const agentRoleNamesMaximumCount = 2000;
const transcriptPaths = new Map<string, string>();
const lastMissingScans = new Map<string, number>();
const sharedSessionsMilliseconds = 1000;
let sharedSessions: { takenAt: number; promise: Promise<SessionSummary[]> } | undefined;
let claudeExecutable: string | undefined;

export async function resolveClaudeExecutable(reason: string): Promise<string | undefined> {
  const startedAt = performance.now();
  try {
    const { stdout } = await execFileAsync('where.exe', [toolName], { encoding: 'utf8' });
    const previousPath = claudeExecutable;
    claudeExecutable = stdout.split(/\r?\n/)[0];
    diagnostics.log('executable_resolved', { tool: toolName, path: claudeExecutable, previousPath: previousPath ?? null, reason, lookupMilliseconds: Math.round(performance.now() - startedAt) });
    return claudeExecutable;
  } catch (error) {
    diagnostics.warn('executable_lookup_failed', { tool: toolName, cachedPath: claudeExecutable ?? null, reason, failure: String(error), lookupMilliseconds: Math.round(performance.now() - startedAt), action: 'claude launches are refused until claude is on PATH; agy continues working' });
    return undefined;
  }
}

export function claudeExecutablePath(): string {
  if (claudeExecutable === undefined) {
    throw new Error('The claude executable has not been looked up yet: main.ts awaits resolveClaudeExecutable before the server listens.');
  }

  if (!existsSync(claudeExecutable)) {
    const missingPath = claudeExecutable;
    resolveClaudeExecutable(`the cached path ${missingPath} no longer exists`).catch(error => {
      diagnostics.warn('executable_lookup_failed', { tool: toolName, missingPath, reason: String(error), action: 'claude launches keep failing until claude is back on PATH' });
    });
    throw new Error(`The claude executable ${missingPath} no longer exists. It is being looked up on PATH again; retry the launch.`);
  }

  return claudeExecutable;
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error.code !== 'ESRCH';
  }
}

async function readJsonCached(filePath: string): Promise<any> {
  const fileStat = await stat(filePath);
  const cached = cache.get(filePath);
  if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
    return cached.value;
  }

  try {
    const value = JSON.parse(await readFile(filePath, 'utf8'));
    cache.set(filePath, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, value });
    return value;
  } catch {
    return cached?.value;
  }
}

// Finds the run-story role file (agents/<role>.md) named in the first part of a subagent transcript.
async function readAgentRoleName(agentId: string, agentTranscriptPath: string): Promise<string | undefined> {
  const knownRoleName = agentRoleNames.get(agentId);
  if (knownRoleName !== undefined) {
    return knownRoleName ?? undefined;
  }

  let head: string;
  const fileHandle = await open(agentTranscriptPath, 'r');
  try {
    const buffer = Buffer.alloc(headBytes);
    const { bytesRead } = await fileHandle.read(buffer, 0, headBytes, 0);
    head = buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fileHandle.close();
  }

  if (head.length === 0) {
    return undefined;
  }

  const roleName = roleFilePattern.exec(head)?.[1];
  agentRoleNames.set(agentId, roleName ?? null);
  diagnostics.detail('agent_role_detected', { agentId, roleName: roleName ?? null, headLength: head.length });
  return roleName;
}

// The agent id carries no time; a dropped role is read again from the transcript head on its next use.
registerIdleCachePruner('claudeSource.agentRoleNames', () => capInsertionOrder(agentRoleNames, agentRoleNamesMaximumCount, `newest ${agentRoleNamesMaximumCount} agent ids in insertion order`));

// Turns a model id such as claude-sonnet-5-5 into its family name; anything else is returned as it is.
function shortModelName(model: unknown): string | undefined {
  if (typeof model !== 'string' || model.length === 0) {
    return undefined;
  }

  return modelFamilyPattern.exec(model)?.[1].toLowerCase() ?? model;
}

function truncate(text: string): string {
  return text.length > maxEntryTextLength ? text.slice(0, maxEntryTextLength) : text;
}

// Reads only whole lines from a byte range of a JSONL file, dropping the partial lines cut at either end.
async function readCompleteLines(filePath: string, isTail: boolean): Promise<{ lines: string[]; isCut: boolean }> {
  const fileHandle = await open(filePath, 'r');
  const fileSize = (await fileHandle.stat()).size;
  const offset = isTail ? Math.max(0, fileSize - tailBytes) : 0;
  const length = isTail ? fileSize - offset : Math.min(fileSize, headBytes);
  const buffer = Buffer.alloc(length);
  await fileHandle.read(buffer, 0, length, offset);
  await fileHandle.close();

  const text = buffer.toString('utf8');
  const lines = text.split('\n');
  const isCut = offset > 0 || offset + length < fileSize;
  if (offset > 0) {
    lines.shift();
  }
  if (!text.endsWith('\n')) {
    lines.pop();
  }

  return { lines: lines.filter(line => line.length > 0), isCut };
}

function readFirstPrompt(lines: string[]): string | undefined {
  for (const line of lines) {
    const parsed = JSON.parse(line);
    if (parsed.type !== 'user' || parsed.isMeta) {
      continue;
    }

    const content = parsed.message.content;
    const promptText = typeof content === 'string'
      ? content
      : content
        .filter((block: any) => block.type === 'text')
        .map((block: any) => block.text)
        .join(' ');
    const trimmedText = promptText.trim();
    if (trimmedText.length > 0 && !trimmedText.startsWith('<')) {
      return trimmedText.split('\n')[0];
    }
  }

  return undefined;
}

// Matches the /resume picker: a /rename title first, then Claude's generated title, then the first prompt.
async function readSessionTitle(transcriptPath: string): Promise<string | undefined> {
  const fileStat = await stat(transcriptPath);
  let titles = sessionTitles.get(transcriptPath);
  if (titles === undefined || fileStat.size < titles.size) {
    titles = { size: 0, partialLine: Buffer.alloc(0) };
    sessionTitles.set(transcriptPath, titles);
  }

  if (fileStat.size > titles.size) {
    const offset = Math.max(titles.size, fileStat.size - tailBytes);
    const length = fileStat.size - offset;
    const buffer = Buffer.alloc(length);
    const fileHandle = await open(transcriptPath, 'r');
    try {
      await fileHandle.read(buffer, 0, length, offset);
    } finally {
      await fileHandle.close();
    }

    let newBytes: Buffer;
    if (offset === titles.size) {
      newBytes = Buffer.concat([titles.partialLine, buffer]);
    } else {
      newBytes = buffer.subarray(buffer.indexOf('\n') + 1);
    }

    const lastNewlineIndex = newBytes.lastIndexOf('\n');
    titles.partialLine = Buffer.from(newBytes.subarray(lastNewlineIndex + 1));
    titles.size = fileStat.size;
    for (const line of newBytes.subarray(0, lastNewlineIndex + 1).toString('utf8').split('\n')) {
      if (line.startsWith(customTitlePrefix)) {
        titles.customTitle = JSON.parse(line).customTitle;
      } else if (line.startsWith(aiTitlePrefix)) {
        titles.aiTitle = JSON.parse(line).aiTitle;
      }
    }
  }

  if (titles.customTitle === undefined && titles.aiTitle === undefined && titles.firstPrompt === undefined) {
    const { lines } = await readCompleteLines(transcriptPath, false);
    titles.firstPrompt = readFirstPrompt(lines);
  }

  return titles.customTitle ?? titles.aiTitle ?? titles.firstPrompt;
}

async function readTranscriptFile(filePath: string): Promise<TranscriptView> {
  const fileStat = await stat(filePath);
  const cached = cache.get(filePath);
  if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
    return cached.value;
  }

  const { lines: completeLines, isCut } = await readCompleteLines(filePath, true);
  const isTailTooLarge = isCut && completeLines.length === 0;
  const entries: TranscriptEntry[] = [];
  for (const line of completeLines) {
    const parsed = JSON.parse(line);
    if ((parsed.type !== 'user' && parsed.type !== 'assistant') || parsed.isMeta) {
      continue;
    }

    const role: 'user' | 'assistant' = parsed.type;
    if (typeof parsed.message.content === 'string') {
      entries.push({ role, kind: 'text', text: truncate(parsed.message.content) });
      continue;
    }

    for (const block of parsed.message.content) {
      if (block.type === 'text') {
        entries.push({ role, kind: 'text', text: truncate(block.text) });
      } else if (block.type === 'tool_use') {
        entries.push({ role, kind: 'tool_use', text: truncate(`${block.name} ${JSON.stringify(block.input)}`) });
      } else if (block.type === 'tool_result') {
        const resultText = typeof block.content === 'string'
          ? block.content
          : block.content
            .filter((resultBlock: any) => resultBlock.type === 'text')
            .map((resultBlock: any) => resultBlock.text)
            .join('\n');
        entries.push({ role, kind: 'tool_result', text: truncate(resultText) });
      }
    }
  }

  const view: TranscriptView = { version: fileStat.mtimeMs, entries, isTailTooLarge };
  cache.set(filePath, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, value: view });
  return view;
}

export function findLastAssistantText(lines: string[]): string | undefined {
  for (const line of lines.toReversed()) {
    const parsed = JSON.parse(line);
    if (parsed.type !== 'assistant' || parsed.isMeta) {
      continue;
    }

    if (typeof parsed.message.content === 'string') {
      return parsed.message.content;
    }

    const textBlocks = parsed.message.content.filter((block: any) => block.type === 'text');
    return textBlocks.at(-1)?.text;
  }

  return undefined;
}

const lastAssistantTexts = new Map<string, { mtimeMs: number; size: number; text: string | undefined; lastUsedAt: number }>();

export async function readLastAssistantText(sessionId: string): Promise<string | undefined> {
  const transcriptPath = await findTranscriptPath(sessionId);
  if (transcriptPath === undefined) {
    return undefined;
  }

  const fileStat = await stat(transcriptPath);
  const cached = lastAssistantTexts.get(transcriptPath);
  if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
    cached.lastUsedAt = Date.now();
    return cached.text;
  }

  const { lines } = await readCompleteLines(transcriptPath, true);
  const text = findLastAssistantText(lines);
  lastAssistantTexts.set(transcriptPath, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, text, lastUsedAt: Date.now() });
  return text;
}

// A transcript that is neither written nor asked for within the hour is dropped; the next ask reads its tail again.
registerIdleCachePruner('claudeSource.lastAssistantTexts', nowMilliseconds => dropIdleEntries(
  lastAssistantTexts,
  entry => nowMilliseconds - Math.max(entry.mtimeMs, entry.lastUsedAt) > idleCacheMilliseconds,
  'transcript not written and not asked for in the last hour',
));

export const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const agentIdPattern = /^[A-Za-z0-9-]{1,64}$/;

export async function findTranscriptPath(sessionId: string): Promise<string | undefined> {
  if (!sessionIdPattern.test(sessionId)) {
    return undefined;
  }

  const knownPath = transcriptPaths.get(sessionId);
  if (knownPath && await pathExists(knownPath)) {
    return knownPath;
  }

  const lastMissingScan = lastMissingScans.get(sessionId);
  if (lastMissingScan !== undefined && Date.now() - lastMissingScan < rescanIntervalMilliseconds) {
    return undefined;
  }

  for (const projectFolder of await readdir(projectsFolder)) {
    const candidatePath = join(projectsFolder, projectFolder, `${sessionId}.jsonl`);
    if (await pathExists(candidatePath)) {
      transcriptPaths.set(sessionId, candidatePath);
      lastMissingScans.delete(sessionId);
      return candidatePath;
    }
  }

  lastMissingScans.set(sessionId, Date.now());
  return undefined;
}

export function forgetMissingTranscriptScan(sessionId: string): void {
  lastMissingScans.delete(sessionId);
}

export async function findAgentTranscriptPath(sessionId: string, agentId: string): Promise<string | undefined> {
  if (!agentIdPattern.test(agentId)) {
    return undefined;
  }

  const transcriptPath = await findTranscriptPath(sessionId);
  if (!transcriptPath) {
    return undefined;
  }

  return join(dirname(transcriptPath), sessionId, subagentsFolderName, `${agentFilePrefix}${agentId}.jsonl`);
}

export type SubagentEndStatus = 'completed' | 'failed' | 'killed' | 'stopped' | 'unknown';

const toolUseIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const endStatusPattern = /<status>([a-z_]+)<\/status>/;
const knownEndStatuses = new Set(['completed', 'failed', 'killed', 'stopped']);

export interface SubagentEnd {
  endStatus: SubagentEndStatus;
  endedAt: string | undefined;
  matchedLineCount: number;
}

const lineTimestampPattern = /"timestamp":"([^"]+)"/;

// How a subagent ended, read from its parent session's transcript. A background subagent ends with a
// <task-notification> that names its <task-id> (the agent id) and a <status>; the first run's notification also
// names the Agent call's <tool-use-id>, a run resumed by SendMessage names only the task id. A foreground one ends
// with the tool_result of the Agent tool call, whose is_error is true when it failed. 'unknown' when neither is
// found yet. endedAt is the timestamp of the first line of the last unbroken stretch of lines with the final
// status, so a notification the parent read late does not move the end later.
// This whole-file version is no longer called: it is kept as the oracle that readSubagentEndStatus (the incremental
// index below) is compared against on real transcripts.
export async function readSubagentEndStatusFullScan(parentSessionId: string, agentId: string, toolUseId: string | undefined): Promise<SubagentEnd> {
  const parentTranscriptPath = await findTranscriptPath(parentSessionId);
  if (parentTranscriptPath === undefined || !agentIdPattern.test(agentId)) {
    return { endStatus: 'unknown', endedAt: undefined, matchedLineCount: 0 };
  }

  const isToolUseIdValid = toolUseId !== undefined && toolUseIdPattern.test(toolUseId);
  const taskIdTag = `<task-id>${agentId}</task-id>`;
  const toolUseIdTag = isToolUseIdValid ? `<tool-use-id>${toolUseId}</tool-use-id>` : undefined;
  const toolResultMarker = isToolUseIdValid ? `"tool_use_id":"${toolUseId}"` : undefined;
  let endStatus: SubagentEndStatus = 'unknown';
  let endedAt: string | undefined;
  let matchedLineCount = 0;
  for (const line of (await readFile(parentTranscriptPath, 'utf8')).split('\n')) {
    const lineTimestamp = line.match(lineTimestampPattern)?.[1];
    if (lineTimestamp === undefined) {
      continue;
    }

    let lineStatus: SubagentEndStatus | undefined;
    const tagIndex = line.includes(taskIdTag) ? line.indexOf(taskIdTag) : toolUseIdTag !== undefined && line.includes(toolUseIdTag) ? line.indexOf(toolUseIdTag) : -1;
    if (tagIndex >= 0) {
      const statusText = line.slice(tagIndex).match(endStatusPattern)?.[1];
      if (statusText !== undefined && knownEndStatuses.has(statusText)) {
        lineStatus = statusText as SubagentEndStatus;
      }
    } else if (toolResultMarker !== undefined && line.includes(toolResultMarker) && line.includes('"is_error":true')) {
      lineStatus = 'failed';
    }

    if (lineStatus === undefined) {
      continue;
    }

    matchedLineCount += 1;
    if (lineStatus !== endStatus) {
      endStatus = lineStatus;
      endedAt = lineTimestamp;
    }
  }

  return { endStatus, endedAt, matchedLineCount };
}

// One line that names an agent. status is undefined when the line names the agent's tag but has no known <status>
// after it: such a line still hides the lower-priority markers of the same line, as in the full scan.
interface EndStatusLineMatch {
  lineNumber: number;
  timestamp: string;
  status: SubagentEndStatus | undefined;
}

interface EndStatusMatches {
  byTaskId: Map<string, EndStatusLineMatch[]>;
  byToolUseIdTag: Map<string, EndStatusLineMatch[]>;
  failedByToolResultId: Map<string, EndStatusLineMatch[]>;
}

// The end-status index of one parent transcript, read from the last offset only. carried holds the bytes of a last
// line that has no newline yet.
interface ParentEndStatusIndex {
  offset: number;
  carried: Buffer;
  lineCount: number;
  matches: EndStatusMatches;
  lastUsedAt: number;
  advancing: Promise<void>;
}

const endStatusIndexChunkBytes = 1024 * 1024;
const endStatusIndexIdleMilliseconds = 60 * 60 * 1000;
const newlineByte = 10;
const taskIdTagPattern = /<task-id>([^<]*)<\/task-id>/g;
const toolUseIdTagPattern = /<tool-use-id>([^<]*)<\/tool-use-id>/g;
const toolResultIdPattern = /"tool_use_id":"([^"]*)"/g;
const toolResultErrorMarker = '"is_error":true';
const endStatusIndexes = new Map<string, ParentEndStatusIndex>();

function createEndStatusMatches(): EndStatusMatches {
  return { byTaskId: new Map(), byToolUseIdTag: new Map(), failedByToolResultId: new Map() };
}

function createParentEndStatusIndex(): ParentEndStatusIndex {
  return { offset: 0, carried: Buffer.alloc(0), lineCount: 0, matches: createEndStatusMatches(), lastUsedAt: Date.now(), advancing: Promise.resolve() };
}

function addLineMatch(matchesByKey: Map<string, EndStatusLineMatch[]>, key: string, match: EndStatusLineMatch): void {
  const keyMatches = matchesByKey.get(key);
  if (keyMatches === undefined) {
    matchesByKey.set(key, [match]);
  } else {
    keyMatches.push(match);
  }
}

// The first index of each distinct value the pattern captures in the line, as indexOf of that value's tag would give.
function findFirstTagIndexes(line: string, tagPattern: RegExp): Map<string, number> {
  const firstIndexByValue = new Map<string, number>();
  for (const tagMatch of line.matchAll(tagPattern)) {
    if (!firstIndexByValue.has(tagMatch[1])) {
      firstIndexByValue.set(tagMatch[1], tagMatch.index);
    }
  }

  return firstIndexByValue;
}

function readStatusAfter(line: string, tagIndex: number): SubagentEndStatus | undefined {
  const statusText = line.slice(tagIndex).match(endStatusPattern)?.[1];
  return statusText !== undefined && knownEndStatuses.has(statusText) ? statusText as SubagentEndStatus : undefined;
}

// Records every agent this line could end, for all agents at once, with the same tests the full scan makes per agent.
function indexEndStatusLine(matches: EndStatusMatches, line: string, lineNumber: number): void {
  const timestamp = line.match(lineTimestampPattern)?.[1];
  if (timestamp === undefined) {
    return;
  }

  for (const [taskId, tagIndex] of findFirstTagIndexes(line, taskIdTagPattern)) {
    addLineMatch(matches.byTaskId, taskId, { lineNumber, timestamp, status: readStatusAfter(line, tagIndex) });
  }

  for (const [toolUseId, tagIndex] of findFirstTagIndexes(line, toolUseIdTagPattern)) {
    addLineMatch(matches.byToolUseIdTag, toolUseId, { lineNumber, timestamp, status: readStatusAfter(line, tagIndex) });
  }

  if (line.includes(toolResultErrorMarker)) {
    for (const toolResultId of findFirstTagIndexes(line, toolResultIdPattern).keys()) {
      addLineMatch(matches.failedByToolResultId, toolResultId, { lineNumber, timestamp, status: 'failed' });
    }
  }
}

// Per line, the task-id tag wins over the tool-use-id tag, which wins over a failed tool_result: later writes overwrite.
function collectAgentLineMatches(matches: EndStatusMatches, agentId: string, toolUseId: string | undefined, matchByLineNumber: Map<number, EndStatusLineMatch>): void {
  if (toolUseId !== undefined) {
    for (const match of matches.failedByToolResultId.get(toolUseId) ?? []) {
      matchByLineNumber.set(match.lineNumber, match);
    }

    for (const match of matches.byToolUseIdTag.get(toolUseId) ?? []) {
      matchByLineNumber.set(match.lineNumber, match);
    }
  }

  for (const match of matches.byTaskId.get(agentId) ?? []) {
    matchByLineNumber.set(match.lineNumber, match);
  }
}

function foldEndStatus(matchByLineNumber: Map<number, EndStatusLineMatch>): SubagentEnd {
  let endStatus: SubagentEndStatus = 'unknown';
  let endedAt: string | undefined;
  let matchedLineCount = 0;
  const orderedMatches = [...matchByLineNumber.values()].sort((first, second) => first.lineNumber - second.lineNumber);
  for (const match of orderedMatches) {
    if (match.status === undefined) {
      continue;
    }

    matchedLineCount += 1;
    if (match.status !== endStatus) {
      endStatus = match.status;
      endedAt = match.timestamp;
    }
  }

  return { endStatus, endedAt, matchedLineCount };
}

function pruneIdleEndStatusIndexes(now: number): void {
  for (const [transcriptPath, index] of endStatusIndexes) {
    if (now - index.lastUsedAt > endStatusIndexIdleMilliseconds) {
      endStatusIndexes.delete(transcriptPath);
      diagnostics.detail('subagent_end_index_dropped', { parentTranscriptPath: transcriptPath, offset: index.offset, lineCount: index.lineCount, idleMinutes: Math.round((now - index.lastUsedAt) / 60_000), reason: 'no end check asked for this parent transcript for an hour; the next check rebuilds the index from offset 0' });
    }
  }
}

// Reads [offset, size) of the parent transcript and indexes the complete lines, as cost.ts advance does.
async function advanceEndStatusIndex(parentTranscriptPath: string, index: ParentEndStatusIndex): Promise<void> {
  const startedAt = performance.now();
  const fileHandle = await open(parentTranscriptPath, 'r');
  try {
    const fileSize = (await fileHandle.stat()).size;
    if (fileSize < index.offset) {
      diagnostics.warn('subagent_end_index_rebuilt', { parentTranscriptPath, fileSize, previousOffset: index.offset, previousLineCount: index.lineCount, previousTaskIdCount: index.matches.byTaskId.size, action: 'the parent transcript shrank since the last read, so the end-status index is dropped and the whole file is read again from offset 0' });
      index.offset = 0;
      index.carried = Buffer.alloc(0);
      index.lineCount = 0;
      index.matches = createEndStatusMatches();
    }

    const startOffset = index.offset;
    const startLineCount = index.lineCount;
    let chunkCount = 0;
    while (index.offset < fileSize) {
      const length = Math.min(endStatusIndexChunkBytes, fileSize - index.offset);
      const chunk = Buffer.alloc(length);
      await fileHandle.read(chunk, 0, length, index.offset);
      index.offset += length;
      chunkCount += 1;

      const buffer = Buffer.concat([index.carried, chunk]);
      const lastNewline = buffer.lastIndexOf(newlineByte);
      index.carried = Buffer.from(buffer.subarray(lastNewline + 1));
      if (lastNewline >= 0) {
        for (const line of buffer.toString('utf8', 0, lastNewline).split('\n')) {
          indexEndStatusLine(index.matches, line, index.lineCount);
          index.lineCount += 1;
        }
      }

      await yieldToEventLoop();
    }

    if (index.offset !== startOffset) {
      diagnostics.detail('subagent_end_index_advanced', {
        parentTranscriptPath,
        startOffset,
        endOffset: index.offset,
        bytesRead: index.offset - startOffset,
        chunkCount,
        newLineCount: index.lineCount - startLineCount,
        totalLineCount: index.lineCount,
        carriedBytes: index.carried.length,
        taskIdCount: index.matches.byTaskId.size,
        toolUseIdTagCount: index.matches.byToolUseIdTag.size,
        failedToolResultIdCount: index.matches.failedByToolResultId.size,
        milliseconds: Math.round(performance.now() - startedAt),
      });
    }
  } finally {
    await fileHandle.close();
  }
}

// How a subagent ended: the same answer as readSubagentEndStatusFullScan (see its comment for the rules), read from one
// index per parent transcript that only reads the bytes added since the last check. All silent agents of a parent
// share that index. A carried last line without a newline is matched too, without being stored, as the full scan does.
export async function readSubagentEndStatus(parentSessionId: string, agentId: string, toolUseId: string | undefined): Promise<SubagentEnd> {
  const parentTranscriptPath = await findTranscriptPath(parentSessionId);
  if (parentTranscriptPath === undefined || !agentIdPattern.test(agentId)) {
    return { endStatus: 'unknown', endedAt: undefined, matchedLineCount: 0 };
  }

  const now = Date.now();
  pruneIdleEndStatusIndexes(now);
  let index = endStatusIndexes.get(parentTranscriptPath);
  if (index === undefined) {
    index = createParentEndStatusIndex();
    endStatusIndexes.set(parentTranscriptPath, index);
  }

  index.lastUsedAt = now;
  const currentIndex = index;
  // One read at a time per parent: a second caller waits for the first and then reads only what is still new.
  const advancing = currentIndex.advancing.catch(() => undefined).then(() => advanceEndStatusIndex(parentTranscriptPath, currentIndex));
  currentIndex.advancing = advancing;
  await advancing;

  const validToolUseId = toolUseId !== undefined && toolUseIdPattern.test(toolUseId) ? toolUseId : undefined;
  const matchByLineNumber = new Map<number, EndStatusLineMatch>();
  collectAgentLineMatches(currentIndex.matches, agentId, validToolUseId, matchByLineNumber);
  if (currentIndex.carried.length > 0) {
    const carriedLineMatches = createEndStatusMatches();
    indexEndStatusLine(carriedLineMatches, currentIndex.carried.toString('utf8'), currentIndex.lineCount);
    collectAgentLineMatches(carriedLineMatches, agentId, validToolUseId, matchByLineNumber);
  }

  return foldEndStatus(matchByLineNumber);
}

const emptyView: TranscriptView = { version: 0, entries: [], isTailTooLarge: false };

export const claudeSource: SessionSource = {
  tool: toolName,

  async listSessions(): Promise<SessionSummary[]> {
    const sessions: SessionSummary[] = [];
    for (const fileName of await readdir(sessionsFolder)) {
      if (!/^\d+\.json$/.test(fileName)) {
        continue;
      }

      let sessionFile;
      try {
        sessionFile = await readJsonCached(join(sessionsFolder, fileName));
      } catch (error: any) {
        if (error.code === missingFileCode) {
          continue;
        }

        throw error;
      }

      if (!sessionFile || !isPidAlive(sessionFile.pid)) {
        continue;
      }

      const agents: AgentSummary[] = [];
      const transcriptPath = await findTranscriptPath(sessionFile.sessionId);
      let name = sessionFile.name;
      if (transcriptPath && sessionFile.nameSource === derivedNameSource) {
        name = await readSessionTitle(transcriptPath) ?? name;
      }

      if (transcriptPath) {
        const subagentsFolder = join(dirname(transcriptPath), sessionFile.sessionId, subagentsFolderName);
        const subagentFileNames = await pathExists(subagentsFolder) ? await readdir(subagentsFolder) : [];
        for (const subagentFileName of subagentFileNames) {
          if (!subagentFileName.endsWith(agentMetaSuffix)) {
            continue;
          }

          const agentId = subagentFileName.slice(agentFilePrefix.length, -agentMetaSuffix.length);
          const agentTranscriptPath = join(subagentsFolder, `${agentFilePrefix}${agentId}.jsonl`);
          let agentMetadata;
          let agentTranscript;
          let roleName;
          try {
            agentMetadata = await readJsonCached(join(subagentsFolder, subagentFileName));
            agentTranscript = await stat(agentTranscriptPath);
            roleName = typeof agentMetadata.agentType === 'string' && agentMetadata.agentType.startsWith(runStoryAgentPrefix)
              ? agentMetadata.agentType.slice(runStoryAgentPrefix.length)
              : await readAgentRoleName(agentId, agentTranscriptPath);
          } catch (error: any) {
            if (error.code === missingFileCode) {
              continue;
            }

            throw error;
          }

          const isMetadataFinished = agentMetadata.finished === true;
          const sessionProcessStartedAt = typeof sessionFile.startedAt === 'number' ? sessionFile.startedAt : undefined;
          const isOrphaned = !isMetadataFinished
            && sessionProcessStartedAt !== undefined
            && agentTranscript.mtimeMs + orphanedSubagentGraceMilliseconds < sessionProcessStartedAt;
          if (isOrphaned && !loggedOrphanedAgentIds.has(agentId)) {
            loggedOrphanedAgentIds.add(agentId);
            diagnostics.log('subagent_orphaned_counted_finished', {
              sessionId: sessionFile.sessionId,
              sessionPid: sessionFile.pid,
              agentId,
              agentType: agentMetadata.agentType,
              description: agentMetadata.description,
              agentLastWriteAt: new Date(agentTranscript.mtimeMs).toISOString(),
              sessionProcessStartedAt: new Date(sessionProcessStartedAt).toISOString(),
              gapMinutes: Math.round((sessionProcessStartedAt - agentTranscript.mtimeMs) / 60_000),
              reason: 'the metadata has no finished flag, but the transcript was last written before this session process started, so no process can still be running it',
            });
          }

          agents.push({
            agentId,
            agentType: agentMetadata.agentType,
            description: agentMetadata.description,
            isFinished: isMetadataFinished || isOrphaned,
            startedAt: agentTranscript.birthtimeMs,
            toolUseId: typeof agentMetadata.toolUseId === 'string' ? agentMetadata.toolUseId : undefined,
            roleName,
            model: shortModelName(agentMetadata.model),
          });
        }
      }

      agents.sort((leftAgent, rightAgent) => leftAgent.startedAt - rightAgent.startedAt);
      sessions.push({
        tool: toolName,
        pid: sessionFile.pid,
        sessionId: sessionFile.sessionId,
        name,
        peerName: typeof sessionFile.name === 'string' ? sessionFile.name : undefined,
        cwd: sessionFile.cwd,
        startedAt: sessionFile.startedAt,
        status: sessionFile.status,
        entrypoint: sessionFile.entrypoint,
        agents,
      });
    }

    const liveSessionIds = new Set(sessions.map(session => session.sessionId));
    for (const [sessionId, transcriptPath] of transcriptPaths) {
      if (liveSessionIds.has(sessionId)) {
        continue;
      }

      const sessionFolder = join(dirname(transcriptPath), sessionId);
      for (const cachedPath of cache.keys()) {
        if (cachedPath === transcriptPath || cachedPath.startsWith(sessionFolder)) {
          cache.delete(cachedPath);
        }
      }

      sessionTitles.delete(transcriptPath);
      transcriptPaths.delete(sessionId);
    }

    for (const sessionId of lastMissingScans.keys()) {
      if (!liveSessionIds.has(sessionId)) {
        lastMissingScans.delete(sessionId);
      }
    }

    return sessions.sort((leftSession, rightSession) => leftSession.startedAt - rightSession.startedAt);
  },

  async readTranscript(sessionId: string): Promise<TranscriptView> {
    const transcriptPath = await findTranscriptPath(sessionId);
    if (!transcriptPath) {
      return emptyView;
    }

    return readTranscriptFile(transcriptPath);
  },

  async readAgentTranscript(sessionId: string, agentId: string): Promise<TranscriptView> {
    const transcriptPath = agentIdPattern.test(agentId) ? await findTranscriptPath(sessionId) : undefined;
    if (!transcriptPath) {
      return emptyView;
    }

    try {
      return await readTranscriptFile(join(dirname(transcriptPath), sessionId, subagentsFolderName, `${agentFilePrefix}${agentId}.jsonl`));
    } catch (error: any) {
      if (error.code === missingFileCode) {
        return emptyView;
      }

      throw error;
    }
  },

  newChatCommand(args: string[]) {
    return { file: claudeExecutablePath(), args };
  },

  resumeCommand(sessionId: string) {
    return { file: claudeExecutablePath(), args: ['--resume', sessionId] };
  },
};

export function listSessionsShared(): Promise<SessionSummary[]> {
  if (sharedSessions === undefined || Date.now() - sharedSessions.takenAt >= sharedSessionsMilliseconds) {
    sharedSessions = { takenAt: Date.now(), promise: claudeSource.listSessions() };
  }

  return sharedSessions.promise;
}
