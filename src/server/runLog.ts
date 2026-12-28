import { appendFile, lstat, mkdir, open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import {
  contractReadyKind,
  peerHopEscalatedEvent,
  waitClearedKind,
  waitDeadlockKind,
  waitRegisteredKind,
  waitTargetEndedKind,
} from './agentComms.ts';
import {
  foremanChildLinkedKind,
  foremanClaimedKind,
  foremanDelegationChangedKind,
  foremanEscalationKind,
  foremanReleasedKind,
  foremanSessionEvictedKind,
  foremanSessionMessageKind,
  foremanSnapshotKind,
  foremanTakeoverKind,
} from './foremanLog.ts';
import { pathExists } from './asyncFs.ts';
import * as diagnostics from './diagnostics.ts';
import { dropIdleEntries, idleCacheMilliseconds, registerIdleCachePruner } from './idleCaches.ts';
import { parseState } from './stories.ts';

export type RunEventSource = 'aihub' | 'orchestrator' | 'logger';

export interface RunEvent {
  ts: string;
  runId: string;
  story: string;
  sessionId: string;
  source: RunEventSource;
  kind: string;
  [field: string]: unknown;
}

export interface RunView {
  runId: string;
  events: RunEvent[];
}

export interface LoggedRunEvent {
  runId: string;
  path: string;
}

export const eventKinds = [
  'run_started',
  'phase',
  'gate_asked',
  'gate_answered',
  'step_skipped',
  'fallback',
  'error',
  'verdict',
  'agent_started',
  'agent_finished',
  'agent_resumed',
  'run_ended',
  'run_resumed',
  'slice_done',
  'slice_cmd',
  'fix_applied',
  'access_granted',
  'restarted',
  'adopted',
  'handoff',
  'handoff_retried',
  'handoff_retry_failed',
  'aihub_restarted',
  'paused',
  'agent_registered',
  'agent_linked',
  'progress',
  'agent_message',
  'agent_message_duplicate',
  'access_request',
  'access_answer',
  'agent_call_refused',
  'security_fix_skipped',
  'security_model_chosen',
  'slice_close_snapshot',
  waitRegisteredKind,
  waitClearedKind,
  contractReadyKind,
  waitDeadlockKind,
  waitTargetEndedKind,
] as const;

export const aihubEventKinds = [
  'handoff_seeded',
  'agent_record_saved_before_spawn',
  'agent_restart_saved_before_spawn',
  'agent_adoption_checked',
  'watcher_subagent_end_status',
  'story_cost_read',
  'session_lost',
  'agent_silent',
  'chat_exited',
  'notification',
  'notification_slack',
  peerHopEscalatedEvent,
  foremanClaimedKind,
  foremanReleasedKind,
  foremanTakeoverKind,
  foremanChildLinkedKind,
  foremanSessionMessageKind,
  foremanEscalationKind,
  foremanDelegationChangedKind,
  foremanSessionEvictedKind,
  foremanSnapshotKind,
] as const;

const maxRunLineBytes = 4096;
const shortenedFieldCharacters = 1024;
const keptArrayItems = 5;
const runsFolderName = 'runs';
const stateFileName = 'state.md';
const runLineSuffix = '.jsonl';
const runLinePattern = /^Run:[ \t]*(\S.*)$/m;
const runIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const newlineByte = 0x0a;
const runsFolderCheckMilliseconds = 60_000;
const runsByPath = new Map<string, { mtimeMs: number; size: number; carried: Buffer; lineCount: number; events: RunEvent[]; lastUsedAt: number }>();
const runsFolderCheckByStoryFolder = new Map<string, { checkedAt: number; storyRoot: string; realRunsFolder: string; isInsideStoryRoot: boolean }>();
const agentLifecycleKinds = new Set(['agent_started', 'agent_resumed', 'agent_finished']);
export const agentResumeSlackMilliseconds = 5000;

// A run log neither written nor read within the hour is dropped; the next read rebuilds it from offset 0.
registerIdleCachePruner('runLog.runsByPath', nowMilliseconds => dropIdleEntries(
  runsByPath,
  run => nowMilliseconds - Math.max(run.mtimeMs, run.lastUsedAt) > idleCacheMilliseconds,
  'run log not written and not read in the last hour',
));
// Each check is only trusted for a minute, so one older than an hour is never used again.
registerIdleCachePruner('runLog.runsFolderCheckByStoryFolder', nowMilliseconds => dropIdleEntries(
  runsFolderCheckByStoryFolder,
  check => nowMilliseconds - check.checkedAt > idleCacheMilliseconds,
  'runs folder check older than an hour',
));

export function runLogPath(storyFolder: string, runId: string): string {
  return join(storyFolder, runsFolderName, `${runId}${runLineSuffix}`);
}

async function checkRunsFolder(storyFolder: string, isCreating: boolean): Promise<{ storyRoot: string; realRunsFolder: string; isInsideStoryRoot: boolean }> {
  const cached = runsFolderCheckByStoryFolder.get(storyFolder);
  if (cached !== undefined && Date.now() - cached.checkedAt < runsFolderCheckMilliseconds) {
    return cached;
  }

  const runsFolder = join(storyFolder, runsFolderName);
  if (isCreating) {
    await mkdir(runsFolder, { recursive: true });
  }

  const storyRoot = await realpath(dirname(storyFolder));
  const realRunsFolder = await realpath(runsFolder);
  const check = { checkedAt: Date.now(), storyRoot, realRunsFolder, isInsideStoryRoot: realRunsFolder.startsWith(`${storyRoot}${sep}`) };
  runsFolderCheckByStoryFolder.set(storyFolder, check);
  return check;
}

function parseRunId(statePath: string, stateText: string): string {
  const runMatch = runLinePattern.exec(stateText);
  if (runMatch === null) {
    throw new Error(`${statePath} has no "Run:" line, so there is no run to log to. The orchestrator writes "Run: <runId>" at step 0 before its first log.`);
  }

  const runId = runMatch[1].trim();
  if (!runIdPattern.test(runId) || runId.includes('..')) {
    throw new Error(`${statePath} has "Run: ${runId}", which is not a run id. Use letters, digits, ".", "_" and "-" only (1-64 characters, no ".."), for example "Run: 20261202-1".`);
  }

  return runId;
}

export async function readRunId(storyFolder: string): Promise<string> {
  const statePath = join(storyFolder, stateFileName);
  return parseRunId(statePath, await readFile(statePath, 'utf8'));
}

export async function appendRunEvent(storyFolder: string, event: RunEvent): Promise<LoggedRunEvent> {
  const path = runLogPath(storyFolder, event.runId);
  let line = `${JSON.stringify(event)}\n`;
  if (Buffer.byteLength(line) > maxRunLineBytes) {
    const shortenedEvent: RunEvent = { ...event };
    const truncatedFields: string[] = [];
    while (Buffer.byteLength(`${JSON.stringify(shortenedEvent)}\n`) > maxRunLineBytes) {
      const longestName = Object.keys(shortenedEvent)
        .filter(name => typeof shortenedEvent[name] === 'string' && (shortenedEvent[name] as string).length > shortenedFieldCharacters + 1)
        .sort((leftName, rightName) => (shortenedEvent[rightName] as string).length - (shortenedEvent[leftName] as string).length)[0];
      if (longestName === undefined) {
        break;
      }

      shortenedEvent[longestName] = `${(shortenedEvent[longestName] as string).slice(0, shortenedFieldCharacters)}…`;
      truncatedFields.push(longestName);
      shortenedEvent.truncatedFields = truncatedFields;
    }

    const markedNames = new Set<string>(['truncatedFields', ...coreFieldNames]);
    while (Buffer.byteLength(`${JSON.stringify(shortenedEvent)}\n`) > maxRunLineBytes) {
      const largestName = Object.keys(shortenedEvent)
        .filter(name => !markedNames.has(name) && !name.endsWith('Count') && shortenedEvent[name] !== undefined)
        .sort((leftName, rightName) => Buffer.byteLength(JSON.stringify(shortenedEvent[rightName])) - Buffer.byteLength(JSON.stringify(shortenedEvent[leftName])))[0];
      if (largestName === undefined) {
        break;
      }

      const largestValue = shortenedEvent[largestName];
      if (Array.isArray(largestValue) && largestValue.length > keptArrayItems) {
        shortenedEvent[largestName] = largestValue.slice(0, keptArrayItems);
        shortenedEvent[`${largestName}Count`] = largestValue.length;
      } else {
        shortenedEvent[largestName] = `<${typeof largestValue === 'string' ? 'long string' : Array.isArray(largestValue) ? 'array' : typeof largestValue} cut to fit ${maxRunLineBytes} bytes>`;
        markedNames.add(largestName);
      }

      if (!truncatedFields.includes(largestName)) {
        truncatedFields.push(largestName);
      }

      shortenedEvent.truncatedFields = truncatedFields;
    }

    line = `${JSON.stringify(shortenedEvent)}\n`;
  }

  const runsFolder = join(storyFolder, runsFolderName);
  const { storyRoot, realRunsFolder, isInsideStoryRoot } = await checkRunsFolder(storyFolder, true);
  if (!isInsideStoryRoot) {
    throw new Error(`${runsFolder} resolves to ${realRunsFolder}, outside the story root ${storyRoot}. Remove the junction or symlink at ${runsFolder} so run events stay inside the story root.`);
  }

  if (await pathExists(path)) {
    const runLogStats = await lstat(path);
    if (runLogStats.isSymbolicLink() || runLogStats.nlink > 1) {
      throw new Error(`${path} is a link (symbolic link: ${runLogStats.isSymbolicLink()}, hard links: ${runLogStats.nlink}), so appending would write through it to another file. Remove the link so the run log is a plain file.`);
    }
  }

  await appendFile(path, line);
  return { runId: event.runId, path };
}

const coreFieldNames = ['ts', 'runId', 'story', 'sessionId', 'source', 'kind'];

// The core fields always come from AiHub: fields cannot replace ts, runId, story, source or kind. sessionId is
// the Session: line of state.md, except that AiHub's own code (source 'aihub', or 'logger' for its agent runner)
// may name another session, as a handoff does for the session it replaces and a runner does for its parent.
// Orchestrator events can never choose their session id.
export async function logRunEvent(storyFolder: string, story: string, source: RunEventSource, kind: string, fields: Record<string, unknown>): Promise<LoggedRunEvent> {
  const statePath = join(storyFolder, stateFileName);
  const stateText = await readFile(statePath, 'utf8');
  const runId = parseRunId(statePath, stateText);
  const stateSessionId = parseState(stateText).session;
  const isSessionOverrideAllowed = source !== 'orchestrator' && typeof fields.sessionId === 'string';
  const sessionId = isSessionOverrideAllowed ? (fields.sessionId as string) : stateSessionId;
  const extraFields = Object.fromEntries(Object.entries(fields).filter(([name]) => !coreFieldNames.includes(name)));
  const droppedFieldNames = Object.keys(fields).filter(name => coreFieldNames.includes(name) && !(name === 'sessionId' && isSessionOverrideAllowed));
  if (droppedFieldNames.length > 0) {
    diagnostics.warn('run_event_core_fields_dropped', { storyFolder, source, kind, droppedFieldNames, stateSessionId, action: 'the event is logged with the core fields AiHub sets' });
  }

  return await appendRunEvent(storyFolder, { ts: new Date().toISOString(), runId, story, sessionId, source, kind, ...extraFields });
}

export async function logEvidence(storyFolder: string, story: string, kind: (typeof aihubEventKinds)[number], fields: Record<string, unknown>, serverDetails: Record<string, unknown>): Promise<void> {
  diagnostics.log(kind, serverDetails);
  try {
    await logRunEvent(storyFolder, story, 'aihub', kind, fields);
  } catch (error) {
    diagnostics.warn('run_log_evidence_failed', { storyFolder, story, kind, reason: String(error), action: 'the evidence is in the server log only; the launch or handoff goes on' });
  }
}

export async function readRunEvents(storyFolder: string): Promise<RunView[]> {
  const runsFolder = join(storyFolder, runsFolderName);
  const runs: RunView[] = [];
  if (!(await pathExists(runsFolder))) {
    return runs;
  }

  const { storyRoot, realRunsFolder, isInsideStoryRoot } = await checkRunsFolder(storyFolder, false);
  if (!isInsideStoryRoot) {
    diagnostics.warn('run_log_folder_skipped', { runsFolder, realRunsFolder, storyRoot, reason: 'runs folder resolves outside the story root' });
    return runs;
  }

  const runFileNames = await readdir(runsFolder);

  for (const runFileName of runFileNames.filter(fileName => fileName.endsWith(runLineSuffix)).sort()) {
    runs.push({ runId: runFileName.slice(0, -runLineSuffix.length), events: await readRunFile(join(runsFolder, runFileName)) });
  }

  return runs;
}

export async function readRun(storyFolder: string, runId: string): Promise<RunView | undefined> {
  const path = runLogPath(storyFolder, runId);
  if (!(await pathExists(path))) {
    return undefined;
  }

  const { storyRoot, realRunsFolder, isInsideStoryRoot } = await checkRunsFolder(storyFolder, false);
  if (!isInsideStoryRoot) {
    diagnostics.warn('run_log_folder_skipped', { runsFolder: join(storyFolder, runsFolderName), realRunsFolder, storyRoot, reason: 'runs folder resolves outside the story root' });
    return undefined;
  }

  return { runId, events: await readRunFile(path) };
}

async function readRunFile(path: string): Promise<RunEvent[]> {
  const { mtimeMs, size } = await stat(path);
  const cached = runsByPath.get(path);
  if (cached !== undefined && cached.size === size && cached.mtimeMs === mtimeMs) {
    cached.lastUsedAt = Date.now();
    return cached.events;
  }

  const isIncremental = cached !== undefined && size > cached.size;
  const rebuildReason = cached === undefined ? 'not cached' : size < cached.size ? 'file shrank' : 'mtime moved without growth';
  const startOffset = isIncremental ? cached.size : 0;
  const chunk = Buffer.alloc(size - startOffset);
  const fileHandle = await open(path, 'r');
  try {
    await fileHandle.read(chunk, 0, chunk.length, startOffset);
  } finally {
    await fileHandle.close();
  }

  const buffer = isIncremental ? Buffer.concat([cached.carried, chunk]) : chunk;
  const lastNewline = buffer.lastIndexOf(newlineByte);
  const newEvents: RunEvent[] = [];
  let lineCount = isIncremental ? cached.lineCount : 0;
  if (lastNewline >= 0) {
    for (const line of buffer.toString('utf8', 0, lastNewline).split('\n')) {
      lineCount += 1;
      if (line === '') {
        continue;
      }

      try {
        newEvents.push(JSON.parse(line) as RunEvent);
      } catch (error) {
        diagnostics.warn('run_log_line_skipped', { path, lineNumber: lineCount, characters: line.length, reason: String(error), action: 'this line is skipped; the other lines of the run log are still read' });
      }
    }
  }

  const events = isIncremental ? cached.events.concat(newEvents) : newEvents;
  const carried = Buffer.from(buffer.subarray(lastNewline + 1));
  runsByPath.set(path, { mtimeMs, size, carried, lineCount, events, lastUsedAt: Date.now() });
  diagnostics.detail('run_log_read', {
    path,
    mode: isIncremental ? 'incremental' : 'full rebuild',
    rebuildReason: isIncremental ? undefined : rebuildReason,
    previousBytes: cached?.size,
    fileBytes: size,
    startOffset,
    bytesRead: chunk.length,
    newEventCount: newEvents.length,
    eventCount: events.length,
    carriedBytes: carried.length,
  });
  return events;
}

export function findLastAgentEvents(events: RunEvent[]): Map<string, RunEvent> {
  const lastEventByAgentId = new Map<string, RunEvent>();
  for (const event of events) {
    if (agentLifecycleKinds.has(event.kind)) {
      lastEventByAgentId.set(String(event.agentId), event);
    }
  }

  return lastEventByAgentId;
}

export function isResumedAfterFinish(lastEvent: RunEvent | undefined, isMetadataFinished: boolean, lastActivityMilliseconds: number): boolean {
  return lastEvent?.kind === 'agent_finished' && !isMetadataFinished && lastActivityMilliseconds > Date.parse(lastEvent.ts) + agentResumeSlackMilliseconds;
}
