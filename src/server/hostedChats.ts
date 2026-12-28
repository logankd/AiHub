import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { listRecords } from './agents.ts';
import type { AgentRecord } from './agents.ts';
import { isDirectoryPath, pathExists } from './asyncFs.ts';
import * as diagnostics from './diagnostics.ts';
import { logEvidence } from './runLog.ts';
import { claudeSource, findTranscriptPath, listSessionsShared, readLastAssistantText, sessionIdPattern } from './sources/claudeSource.ts';
import { agySource, agyTranscriptPath, readAgyTurnState, refreshAgyBindings } from './sources/agySource.ts';
import type { SessionSummary, ToolName } from './sources/sessionSource.ts';
import { isStoryId, listStories } from './stories.ts';
import type { StoryState } from './stories.ts';
import { noGateValues } from './storyAlerts.ts';
import * as terminals from './terminals.ts';
import type { ExitCause, HostedTerminal, LaunchOptions, TerminalExit } from './terminals.ts';

export type ChatState = 'live' | 'live_at_shutdown' | 'lost';

export type LastLine = 'done' | 'waiting';

export type ExitOutcome = 'removed' | 'kept_live_at_shutdown' | 'lost' | 'forgotten_no_session' | 'unknown_pid';

export interface HostedChat {
  pid: number;
  cwd: string;
  startedAt: number;
  state: ChatState;
  tool?: ToolName;
  sessionId?: string;
  story?: string;
  parentSessionId?: string;
  isForeman?: boolean;
  lostReason?: string;
}

export interface ChatExitedEvent {
  storyFolder: string;
  story: string;
  fields: Record<string, unknown>;
}

export interface RunningAgentRow {
  agentId: string;
  role: string;
  kind: string;
  source: 'registry' | 'subagent';
}

export interface HostedChatRow {
  tool?: ToolName;
  sessionId?: string;
  pid: number;
  cwd: string;
  state: ChatState;
  parentSessionId?: string;
  isForeman?: boolean;
  lostReason?: string;
  lastLine?: LastLine;
  waitingText?: string;
  story?: { id: string; phase: string; gate: string };
  runningAgents: RunningAgentRow[];
}

export interface ReadoptPromptDecision {
  isPromptSent: boolean;
  reason: string;
  story?: string;
  gate?: string;
  stoppedAgentIds: string[];
  runningAgentIds: string[];
}

type RowStory = Pick<StoryState, 'id' | 'phase' | 'gate' | 'session'>;
type PromptStory = Pick<StoryState, 'id' | 'gate' | 'session' | 'isDone'>;
type PromptRecord = Pick<AgentRecord, 'agentId' | 'story' | 'sessionId' | 'kind' | 'state' | 'finishedAt'>;
type RowRecord = { agentId: string; story: string; role: string; kind: string; state: string };
type RowSession = Pick<SessionSummary, 'sessionId' | 'agents'>;

const repoFolder = join(import.meta.dirname, '..', '..');
const dataFolder = join(repoFolder, 'data');
const serverPort = Number(process.env.AIHUB_PORT ?? 4317);
const chatsPath = join(dataFolder, `hosted-chats-${serverPort}.json`);
const badChatsPath = `${chatsPath}.bad`;
const bindEveryMilliseconds = 5000;
const readoptEveryMilliseconds = 2000;
const readoptPrompt = 'AiHub restarted: re-ask the open gate, resume stopped agents';
// Agents that ended at or after this moment were stopped by this AiHub start, not by an earlier one.
const processStartedAt = Date.now() - performance.now();
const chatStateNames: ChatState[] = ['live', 'live_at_shutdown', 'lost'];
let chats: HostedChat[] = [];
let isBindingStarted = false;
let writeChain: Promise<void> = Promise.resolve();
const agyLastLineLogged = new Map<string, string>();
const pendingExits = new Set<Promise<void>>();
type SessionBoundListener = (entry: { pid: number; sessionId: string }) => void;
const sessionBoundListeners: SessionBoundListener[] = [];

export function onSessionBound(listener: SessionBoundListener): void {
  sessionBoundListeners.push(listener);
}

export function classifyLastLine(text: string | undefined): LastLine | undefined {
  const lastLine = text?.split('\n').map(line => line.trim().replace(/^\*\*(DONE:|WAITING:)\*\*/, '$1')).findLast(line => line.length > 0);
  if (lastLine === undefined) {
    return undefined;
  }

  if (lastLine.startsWith('DONE:')) {
    return 'done';
  }

  return lastLine.startsWith('WAITING:') ? 'waiting' : undefined;
}

export function describeLastLine(text: string | undefined): { lastLine?: LastLine; waitingText?: string } {
  const lastLine = classifyLastLine(text);
  if (lastLine !== 'waiting') {
    return { lastLine };
  }

  return { lastLine, waitingText: text?.split('\n').map(line => line.trim()).findLast(line => line.length > 0) };
}

export function addChat(entries: HostedChat[], chat: HostedChat): HostedChat[] {
  const keptEntries = entries.filter(entry => entry.pid !== chat.pid && (chat.sessionId === undefined || entry.sessionId !== chat.sessionId));
  return [...keptEntries, chat];
}

export function bindSessions(entries: HostedChat[], sessions: Pick<SessionSummary, 'pid' | 'sessionId'>[]): { entries: HostedChat[]; isChanged: boolean } {
  const sessionIdByPid = new Map(sessions.map(session => [session.pid, session.sessionId]));
  let isChanged = false;
  const boundEntries = entries.map(entry => {
    const sessionId = sessionIdByPid.get(entry.pid);
    if (entry.state !== 'live' || sessionId === undefined || sessionId === entry.sessionId) {
      return entry;
    }

    isChanged = true;
    return { ...entry, sessionId };
  });

  return { entries: boundEntries, isChanged };
}

export function applyExit(entries: HostedChat[], pid: number, cause: ExitCause, exitCode: number, signal?: number): { entries: HostedChat[]; outcome: ExitOutcome } {
  const entry = entries.find(candidate => candidate.pid === pid);
  if (entry === undefined) {
    return { entries, outcome: 'unknown_pid' };
  }

  if (cause === 'aihub_stopping') {
    return { entries, outcome: 'kept_live_at_shutdown' };
  }

  const isCleanExit = cause !== 'exited' || (exitCode === 0 && !signal);
  if (isCleanExit) {
    return { entries: entries.filter(candidate => candidate.pid !== pid), outcome: 'removed' };
  }

  if (entry.sessionId === undefined) {
    return { entries: entries.filter(candidate => candidate.pid !== pid), outcome: 'forgotten_no_session' };
  }

  const lostReason = signal ? `the chat ended by signal ${signal} without a close from AiHub` : `the chat exited with code ${exitCode} without a close from AiHub`;
  return { entries: entries.map(candidate => (candidate.pid === pid ? { ...candidate, state: 'lost' as const, lostReason } : candidate)), outcome: 'lost' };
}

export function markLiveAtShutdown(entries: HostedChat[]): { entries: HostedChat[]; droppedPids: number[] } {
  const droppedPids = entries
    .filter(entry => entry.state === 'live' && entry.sessionId === undefined)
    .map(entry => entry.pid);
  const markedEntries = entries
    .filter(entry => entry.state !== 'live' || entry.sessionId !== undefined)
    .map(entry => (entry.state === 'live' ? { ...entry, state: 'live_at_shutdown' as const } : entry));
  return { entries: markedEntries, droppedPids };
}

export function selectReadopt(
  entries: HostedChat[],
  checks: { isDirectory: (cwd: string) => boolean; hasTranscript: (sessionId: string) => boolean; liveSessionIds: Set<string> },
): { toResume: HostedChat[]; toLose: { entry: HostedChat; reason: string }[]; toDrop: { entry: HostedChat; reason: string }[] } {
  const toResume: HostedChat[] = [];
  const toLose: { entry: HostedChat; reason: string }[] = [];
  const toDrop: { entry: HostedChat; reason: string }[] = [];
  for (const entry of entries) {
    if (entry.state === 'lost') {
      continue;
    }

    if (entry.sessionId === undefined) {
      toDrop.push({ entry, reason: 'the chat has no session id, so it cannot be resumed and was forgotten' });
      continue;
    }

    if (!(typeof entry.sessionId === 'string' && sessionIdPattern.test(entry.sessionId))) {
      toLose.push({ entry, reason: 'the session id is not a UUID, so it is not replayed into a resume command' });
      continue;
    }

    if (checks.liveSessionIds.has(entry.sessionId)) {
      toDrop.push({ entry, reason: 'the session is already live (an orphaned chat that outlived a hard kill), so the entry was dropped' });
      continue;
    }

    if (!checks.isDirectory(entry.cwd)) {
      toLose.push({ entry, reason: `the working folder ${entry.cwd} is not a folder any more` });
      continue;
    }

    if (!checks.hasTranscript(entry.sessionId)) {
      toLose.push({ entry, reason: `no transcript was found for session ${entry.sessionId}` });
      continue;
    }

    toResume.push(entry);
  }

  return { toResume, toLose, toDrop };
}

export function filterLoadedChats(entries: HostedChat[]): { kept: HostedChat[]; dropped: { entry: HostedChat; reason: string }[] } {
  const kept: HostedChat[] = [];
  const dropped: { entry: HostedChat; reason: string }[] = [];
  for (const entry of entries) {
    if (entry.tool !== undefined && entry.tool !== 'claude' && entry.tool !== 'agy') {
      dropped.push({ entry, reason: 'the tool is not claude or agy' });
    } else if (entry.state === 'lost' && entry.sessionId === undefined) {
      dropped.push({ entry, reason: 'a lost chat with no session id cannot be resumed or dismissed, so it was forgotten' });
    } else if (entry.sessionId !== undefined && !(typeof entry.sessionId === 'string' && sessionIdPattern.test(entry.sessionId))) {
      dropped.push({ entry, reason: 'the session id is not a UUID' });
    } else if (typeof entry.cwd !== 'string') {
      dropped.push({ entry, reason: 'the working folder is not a string' });
    } else if (entry.story !== undefined && !(typeof entry.story === 'string' && isStoryId(entry.story))) {
      dropped.push({ entry, reason: 'the story is not a valid story id' });
    } else if (entry.parentSessionId !== undefined && !(typeof entry.parentSessionId === 'string' && sessionIdPattern.test(entry.parentSessionId))) {
      dropped.push({ entry, reason: 'the parent session id is not a UUID' });
    } else if (entry.isForeman !== undefined && typeof entry.isForeman !== 'boolean') {
      dropped.push({ entry, reason: 'the isForeman flag is not a boolean' });
    } else {
      kept.push({ ...entry, tool: entry.tool ?? 'claude' });
    }
  }

  return { kept, dropped };
}

export function buildReadoptArgs(tool: ToolName, sessionId: string, isPromptSent: boolean): string[] {
  if (tool === 'agy') {
    return isPromptSent ? ['--conversation', sessionId, '-i', readoptPrompt] : ['--conversation', sessionId];
  }

  return isPromptSent ? ['--resume', sessionId, readoptPrompt] : ['--resume', sessionId];
}

export function buildReadoptCommand(sessionId: string, isPromptSent = true, tool: ToolName = 'claude'): { file: string; args: string[] } {
  const source = tool === 'agy' ? agySource : claudeSource;
  return source.newChatCommand(buildReadoptArgs(tool, sessionId, isPromptSent));
}

export async function isEntrySessionLive(entry: HostedChat): Promise<boolean> {
  if (entry.sessionId === undefined) {
    return false;
  }

  if (entry.tool === 'agy') {
    return (await refreshAgyBindings()).some(binding => binding.conversationId === entry.sessionId);
  }

  return (await listSessionsShared()).some(session => session.sessionId === entry.sessionId);
}

export async function hasEntryTranscript(entry: HostedChat): Promise<boolean> {
  if (entry.sessionId === undefined) {
    return false;
  }

  if (entry.tool === 'agy') {
    return await pathExists(agyTranscriptPath(entry.sessionId));
  }

  return (await findTranscriptPath(entry.sessionId)) !== undefined;
}

// A visible agent that was running is ended by this boot's reconcile (it may not have run yet), so it counts as
// stopped. A headless agent that is still running survived the restart; the chat must wait for it again.
function isStoppedByThisBoot(record: PromptRecord, bootStartedAt: number): boolean {
  if (record.state === 'running') {
    return record.kind === 'visible';
  }

  return record.state === 'ended (AiHub restarted)' && record.finishedAt !== undefined && Date.parse(record.finishedAt) >= bootStartedAt;
}

export function decideReadoptPrompt(entry: HostedChat, stories: PromptStory[], records: PromptRecord[], bootStartedAt: number): ReadoptPromptDecision {
  const story = stories.find(candidate => entry.sessionId !== undefined && candidate.session === entry.sessionId) ?? stories.find(candidate => candidate.id === entry.story);
  const chatRecords = records.filter(record => (story !== undefined && record.story === story.id) || (entry.sessionId !== undefined && record.sessionId === entry.sessionId));
  const stoppedAgentIds = chatRecords.filter(record => isStoppedByThisBoot(record, bootStartedAt)).map(record => record.agentId);
  const runningAgentIds = chatRecords.filter(record => record.state === 'running' && record.kind === 'headless').map(record => record.agentId);
  const isGateOpen = story !== undefined && !story.isDone && !noGateValues.has(story.gate);
  const reasons: string[] = [];
  if (isGateOpen) {
    reasons.push(`story ${story.id} has an open gate: ${story.gate}`);
  }

  if (stoppedAgentIds.length > 0) {
    reasons.push(`${stoppedAgentIds.length} agent(s) stopped by the restart: ${stoppedAgentIds.join(', ')}`);
  }

  if (runningAgentIds.length > 0) {
    reasons.push(`${runningAgentIds.length} headless agent(s) still running whose results the chat waits for: ${runningAgentIds.join(', ')}`);
  }

  const reason = reasons.length > 0
    ? reasons.join('; ')
    : story === undefined
      ? 'a plain chat with no story and no agents, so it is resumed with no prompt'
      : `story ${story.id} has no open gate (gate '${story.gate}', done ${story.isDone}) and no stopped or running agents, so it is resumed with no prompt`;
  return { isPromptSent: reasons.length > 0, reason, story: story?.id, gate: story?.gate, stoppedAgentIds, runningAgentIds };
}

export function buildChatExited(entry: HostedChat | undefined, stories: Pick<StoryState, 'id' | 'root' | 'session'>[], exit: TerminalExit, outcome: ExitOutcome): ChatExitedEvent | undefined {
  if (entry === undefined) {
    return undefined;
  }

  const story = stories.find(candidate => candidate.session === entry.sessionId) ?? stories.find(candidate => candidate.id === entry.story);
  if (story === undefined) {
    return undefined;
  }

  return {
    storyFolder: join(story.root, story.id),
    story: story.id,
    fields: { sessionId: entry.sessionId, cause: exit.cause, pid: exit.pid, exitCode: exit.exitCode, signal: exit.signal, outcome },
  };
}

export function buildHostedChatRows(entries: HostedChat[], stories: RowStory[], records: RowRecord[], sessions: RowSession[]): HostedChatRow[] {
  const storyBySession = new Map(stories.map(story => [story.session, story]));
  const storyById = new Map(stories.map(story => [story.id, story]));
  const sessionById = new Map(sessions.map(session => [session.sessionId, session]));
  const runningRecordsByStory = new Map<string, RowRecord[]>();
  for (const record of records) {
    if (record.state !== 'running') {
      continue;
    }

    runningRecordsByStory.set(record.story, [...(runningRecordsByStory.get(record.story) ?? []), record]);
  }

  return entries.filter(entry => entry.state !== 'lost' || entry.sessionId !== undefined).map(entry => {
    const story = (entry.sessionId === undefined ? undefined : storyBySession.get(entry.sessionId)) ?? (entry.story === undefined ? undefined : storyById.get(entry.story));
    const runningAgents: RunningAgentRow[] = (story === undefined ? [] : (runningRecordsByStory.get(story.id) ?? [])).map(record => ({ agentId: record.agentId, role: record.role, kind: record.kind, source: 'registry' as const }));
    const session = entry.sessionId === undefined ? undefined : sessionById.get(entry.sessionId);
    for (const agent of session?.agents ?? []) {
      if (!agent.isFinished) {
        runningAgents.push({ agentId: agent.agentId, role: agent.roleName ?? agent.agentType, kind: 'subagent', source: 'subagent' });
      }
    }

    return {
      tool: entry.tool,
      sessionId: entry.sessionId,
      pid: entry.pid,
      cwd: entry.cwd,
      state: entry.state,
      ...(entry.parentSessionId === undefined ? {} : { parentSessionId: entry.parentSessionId }),
      ...(entry.isForeman === undefined ? {} : { isForeman: entry.isForeman }),
      lostReason: entry.lostReason,
      story: story === undefined ? undefined : { id: story.id, phase: story.phase, gate: story.gate },
      runningAgents,
    };
  });
}

function writeChats(reason: string): Promise<void> {
  writeChain = writeChain.then(async () => {
    const temporaryPath = `${chatsPath}.${randomUUID()}.tmp`;
    await mkdir(dataFolder, { recursive: true });
    await writeFile(temporaryPath, JSON.stringify(chats, null, 2));
    await rename(temporaryPath, chatsPath);
    diagnostics.detail('hosted_chats_written', { chatsPath, temporaryPath, chatCount: chats.length, reason, pids: chats.map(chat => chat.pid) });
  });
  return writeChain;
}

export async function loadChats(): Promise<void> {
  if (await pathExists(chatsPath)) {
    const text = await readFile(chatsPath, 'utf8');
    let loadedChats: HostedChat[] | undefined;
    let problem = '';
    try {
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed)) {
        problem = 'the top level is not a list';
      } else if (!parsed.every(entry => typeof entry === 'object' && entry !== null && Number.isInteger(entry.pid) && chatStateNames.includes(entry.state))) {
        problem = 'an entry is not an object with an integer pid and a valid state';
      } else {
        loadedChats = parsed;
      }
    } catch (error) {
      problem = `invalid JSON: ${String(error)}`;
    }

    if (loadedChats === undefined) {
      await rename(chatsPath, badChatsPath);
      diagnostics.warn('hosted_chats_invalid', { chatsPath, keptAsidePath: badChatsPath, bytes: text.length, problem, action: 'started with no remembered chats; the bad file was renamed so the next save does not overwrite it' });
    } else {
      const filtered = filterLoadedChats(loadedChats);
      chats = filtered.kept;
      for (const { entry, reason } of filtered.dropped) {
        diagnostics.warn('hosted_chat_load_dropped', { chatsPath, pid: entry.pid, sessionId: entry.sessionId, cwd: entry.cwd, story: entry.story, reason, action: 'the entry was left out of the remembered chats' });
      }
    }
  }

  diagnostics.log('hosted_chats_loaded', { chatsPath, serverPort, chatCount: chats.length, states: chats.map(chat => ({ pid: chat.pid, sessionId: chat.sessionId, state: chat.state })) });
}

async function processExit(exit: TerminalExit): Promise<void> {
  const entry = chats.find(candidate => candidate.pid === exit.pid);
  const result = applyExit(chats, exit.pid, exit.cause, exit.exitCode, exit.signal);
  chats = result.entries;
  if (entry?.sessionId !== undefined) {
    agyLastLineLogged.delete(entry.sessionId);
  }

  diagnostics.log('hosted_chat_exit_applied', { pid: exit.pid, cause: exit.cause, exitCode: exit.exitCode, signal: exit.signal, outcome: result.outcome, tool: entry?.tool, sessionId: entry?.sessionId, story: entry?.story, remainingChatCount: chats.length });
  if (result.outcome === 'forgotten_no_session') {
    diagnostics.warn('hosted_chat_forgotten_no_session', { pid: exit.pid, cause: exit.cause, exitCode: exit.exitCode, signal: exit.signal, tool: entry?.tool, cwd: entry?.cwd, story: entry?.story, reason: 'the chat ended without a close from AiHub before a session id was bound to its pid, so it cannot be resumed and no lost row is kept' });
  }

  await writeChats(`exit of pid ${exit.pid} (${exit.cause}, ${result.outcome})`);
  const event = buildChatExited(entry, await listStories(), exit, result.outcome);
  if (event !== undefined) {
    const serverDetails = { ...event.fields, story: event.story, storyFolder: event.storyFolder };
    await logEvidence(event.storyFolder, event.story, 'chat_exited', event.fields, serverDetails);
  }
}

export function launchOptions(): Pick<LaunchOptions, 'onExit'> {
  return {
    onExit: exit => {
      const pending: Promise<void> = processExit(exit)
        .catch(error => {
          diagnostics.warn('hosted_chat_exit_failed', { pid: exit.pid, cause: exit.cause, reason: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'the remembered chats may still list this pid until the next write' });
        })
        .finally(() => pendingExits.delete(pending));
      pendingExits.add(pending);
    },
  };
}

export function isHostedTerminalVisibleInSessions(terminal: { agentId?: string; parentSessionId?: string }, hostedChat: { parentSessionId?: string } | undefined): boolean {
  const isForemanChildChat = terminal.agentId === undefined && hostedChat?.parentSessionId !== undefined;
  return terminal.parentSessionId === undefined || isForemanChildChat;
}

export function track(terminal: HostedTerminal, details: { sessionId?: string; story?: string; parentSessionId?: string; isForeman?: boolean }): Promise<void> {
  const tool: ToolName = terminal.kind === 'agy' ? 'agy' : 'claude';
  const parentSessionId = details.parentSessionId ?? terminal.parentSessionId;
  chats = addChat(chats, {
    pid: terminal.pid,
    cwd: terminal.cwd,
    startedAt: terminal.startedAt,
    state: 'live',
    tool,
    sessionId: details.sessionId,
    story: details.story,
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
    ...(details.isForeman === undefined ? {} : { isForeman: details.isForeman }),
  });
  diagnostics.log('hosted_chat_tracked', { pid: terminal.pid, tool, cwd: terminal.cwd, sessionId: details.sessionId, story: details.story, parentSessionId, isForeman: details.isForeman, chatCount: chats.length });
  return writeChats(`tracked pid ${terminal.pid}`);
}

export function forget(sessionId: string, reason: string): Promise<void> {
  const forgotten = chats.filter(chat => chat.sessionId === sessionId);
  chats = chats.filter(chat => chat.sessionId !== sessionId);
  diagnostics.log('hosted_chat_forgotten', { sessionId, reason, forgottenPids: forgotten.map(chat => chat.pid), chatCount: chats.length });
  return writeChats(`forgot session ${sessionId} (${reason})`);
}

export function findChat(sessionId: string): HostedChat | undefined {
  return chats.find(chat => chat.sessionId === sessionId);
}

// A copy of the remembered chats, for lookups such as the session resolver (A48) that must not change them.
export function listEntries(): HostedChat[] {
  return [...chats];
}

export async function resumeLost(entry: HostedChat): Promise<number> {
  const sessionId = entry.sessionId;
  if (sessionId === undefined) {
    throw new Error(`The hosted chat with pid ${entry.pid} has no session id, so it cannot be resumed.`);
  }

  const tool: ToolName = entry.tool ?? 'claude';
  let command: { file: string; args: string[] } | undefined;
  chats = chats.map(chat => (chat === entry ? { ...chat, state: 'live' as const, lostReason: undefined } : chat));
  try {
    command = buildReadoptCommand(sessionId, true, tool);
    const terminal = await terminals.launch(command, entry.cwd, tool, launchOptions());
    await track(terminal, { sessionId, story: entry.story });
    diagnostics.log('hosted_chat_resume_clicked', { pid: terminal.pid, previousPid: entry.pid, tool, sessionId, cwd: entry.cwd, story: entry.story, file: command.file, args: command.args });
    return terminal.pid;
  } catch (error) {
    const reason = `the resume launch failed: ${String(error)}`;
    chats = chats.map(chat => (chat.sessionId === sessionId && chat.pid === entry.pid ? { ...chat, state: 'lost' as const, lostReason: reason } : chat));
    await writeChats(`resume launch failed for session ${sessionId}`);
    diagnostics.warn('hosted_chat_resume_failed', { pid: entry.pid, tool, sessionId, cwd: entry.cwd, story: entry.story, reason, argv: command?.args });
    throw error;
  }
}

export function dismissLost(entry: HostedChat): Promise<void> {
  chats = chats.filter(chat => chat !== entry);
  diagnostics.log('hosted_chat_dismissed', { pid: entry.pid, sessionId: entry.sessionId, cwd: entry.cwd, story: entry.story, lostReason: entry.lostReason, chatCount: chats.length });
  return writeChats(`dismissed lost session ${entry.sessionId}`);
}

export async function bindNow(sessions?: SessionSummary[]): Promise<void> {
  if (!isBindingStarted) {
    diagnostics.detail('hosted_chats_bind_skipped', { reason: 'binding starts only after the boot re-adopt, so a reused dead pid cannot overwrite a remembered session id' });
    return;
  }

  const claudeSessions = sessions ?? (await listSessionsShared());
  const agyPairs = (await refreshAgyBindings())
    .filter(binding => binding.conversationId !== undefined)
    .map(binding => ({ pid: binding.ptyPid, sessionId: binding.conversationId as string }));
  const previousSessionByPid = new Map(chats.map(chat => [chat.pid, chat.sessionId]));
  const bound = bindSessions(chats, [...claudeSessions, ...agyPairs]);
  if (!bound.isChanged) {
    return;
  }

  chats = bound.entries;
  for (const chat of chats) {
    if (chat.sessionId !== undefined && chat.sessionId !== previousSessionByPid.get(chat.pid)) {
      for (const listener of sessionBoundListeners) {
        listener({ pid: chat.pid, sessionId: chat.sessionId });
      }
    }
  }
  diagnostics.detail('hosted_chats_bound', { agyPairCount: agyPairs.length, chats: chats.map(chat => ({ pid: chat.pid, tool: chat.tool ?? 'claude', sessionId: chat.sessionId, state: chat.state })) });
  await writeChats('bound session ids to pids');
}

export async function markAtShutdown(reason: string): Promise<void> {
  const marked = markLiveAtShutdown(chats);
  chats = marked.entries;
  diagnostics.log('hosted_chats_marked_live_at_shutdown', { reason, markedPids: chats.filter(chat => chat.state === 'live_at_shutdown').map(chat => chat.pid), droppedPids: marked.droppedPids, dropReason: 'a live chat with no session id cannot be resumed after the restart' });
  await writeChats(`marked live at shutdown (${reason})`);
}

export async function readoptAtBoot(): Promise<void> {
  const candidates = chats.filter(chat => chat.state === 'live_at_shutdown' || chat.state === 'live');
  const liveSessionIds = new Set((await listSessionsShared()).map(session => session.sessionId));
  for (const binding of await refreshAgyBindings()) {
    if (binding.conversationId !== undefined) {
      liveSessionIds.add(binding.conversationId);
    }
  }

  const transcriptSessionIds = new Set<string>();
  for (const candidate of candidates) {
    if (candidate.sessionId !== undefined && (await hasEntryTranscript(candidate))) {
      transcriptSessionIds.add(candidate.sessionId);
    }
  }

  const directoryCwds = new Set<string>();
  for (const candidate of candidates) {
    if (await isDirectoryPath(candidate.cwd)) {
      directoryCwds.add(candidate.cwd);
    }
  }

  const selection = selectReadopt(candidates, {
    isDirectory: cwd => directoryCwds.has(cwd),
    hasTranscript: sessionId => transcriptSessionIds.has(sessionId),
    liveSessionIds,
  });
  diagnostics.log('hosted_chat_readopt_started', { candidateCount: candidates.length, resumeSessionIds: selection.toResume.map(entry => entry.sessionId), lostCount: selection.toLose.length, droppedCount: selection.toDrop.length });

  for (const { entry, reason } of selection.toDrop) {
    chats = chats.filter(chat => chat !== entry);
    diagnostics.log('hosted_chat_readopt_skipped', { pid: entry.pid, sessionId: entry.sessionId, cwd: entry.cwd, story: entry.story, reason });
  }

  for (const { entry, reason } of selection.toLose) {
    chats = chats.map(chat => (chat === entry ? { ...chat, state: 'lost' as const, lostReason: reason } : chat));
    diagnostics.log('hosted_chat_readopt_skipped', { pid: entry.pid, sessionId: entry.sessionId, cwd: entry.cwd, story: entry.story, reason });
  }

  await writeChats('readopt selection at boot');
  const promptStories = selection.toResume.length > 0 ? await listStories() : [];

  for (const [index, entry] of selection.toResume.entries()) {
    if (index > 0) {
      await sleep(readoptEveryMilliseconds);
    }

    const sessionId = entry.sessionId;
    if (sessionId === undefined) {
      diagnostics.warn('hosted_chat_readopt_skipped', { pid: entry.pid, cwd: entry.cwd, story: entry.story, reason: 'the selected entry has no session id, so it cannot be resumed' });
      continue;
    }

    const tool: ToolName = entry.tool ?? 'claude';
    const promptDecision = decideReadoptPrompt(entry, promptStories, listRecords(), processStartedAt);
    diagnostics.log('hosted_chat_readopt_prompt_decided', {
      pid: entry.pid,
      tool,
      sessionId,
      cwd: entry.cwd,
      entryStory: entry.story,
      matchedStory: promptDecision.story,
      gate: promptDecision.gate,
      isPromptSent: promptDecision.isPromptSent,
      prompt: promptDecision.isPromptSent ? readoptPrompt : undefined,
      stoppedAgentIds: promptDecision.stoppedAgentIds,
      runningAgentIds: promptDecision.runningAgentIds,
      processStartedAt: new Date(processStartedAt).toISOString(),
      reason: promptDecision.reason,
    });
    let command: { file: string; args: string[] } | undefined;
    chats = chats.map(chat => (chat === entry ? { ...chat, state: 'live' as const } : chat));
    try {
      command = buildReadoptCommand(sessionId, promptDecision.isPromptSent, tool);
      const terminal = await terminals.launch(command, entry.cwd, tool, launchOptions());
      await track(terminal, { sessionId, story: entry.story });
      diagnostics.log('hosted_chat_readopt_done', { pid: terminal.pid, tool, sessionId, cwd: entry.cwd, story: entry.story, isPromptSent: promptDecision.isPromptSent, file: command.file, args: command.args });
    } catch (error) {
      const reason = `the re-adopt launch failed: ${String(error)}`;
      chats = chats.map(chat => (chat.sessionId === sessionId && chat.pid === entry.pid ? { ...chat, state: 'lost' as const, lostReason: reason } : chat));
      await writeChats(`readopt launch failed for session ${sessionId}`);
      diagnostics.warn('hosted_chat_readopt_skipped', { pid: entry.pid, tool, sessionId, cwd: entry.cwd, story: entry.story, reason, argv: command?.args });
    }
  }
}

export async function flush(timeoutMilliseconds: number): Promise<void> {
  const drained = Promise.all([...pendingExits]).then(() => writeChain);
  const outcome = await Promise.race([drained.then(() => 'drained' as const), sleep(timeoutMilliseconds).then(() => 'timed_out' as const)]);
  diagnostics.log('hosted_chats_flushed', { outcome, timeoutMilliseconds, pendingExitCount: pendingExits.size });
}

export async function listChats(): Promise<HostedChatRow[]> {
  const sessions = await listSessionsShared();
  await bindNow(sessions);
  const rows = buildHostedChatRows(chats, await listStories(), listRecords(), sessions);
  const statusBySession = new Map(sessions.map(session => [session.sessionId, session.status]));
  for (const row of rows) {
    if (row.state === 'live' && row.sessionId !== undefined && statusBySession.get(row.sessionId) === 'idle') {
      try {
        const described = describeLastLine(await readLastAssistantText(row.sessionId));
        row.lastLine = described.lastLine;
        row.waitingText = described.waitingText;
      } catch (error) {
        diagnostics.warn('hosted_chat_last_line_failed', { sessionId: row.sessionId, pid: row.pid, reason: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'the row is returned without a last line' });
      }
    } else if (row.state === 'live' && row.sessionId !== undefined && row.tool === 'agy') {
      try {
        const turn = await readAgyTurnState(row.sessionId);
        if (turn.state === 'finished') {
          const described = describeLastLine(turn.lastAssistantText);
          row.lastLine = described.lastLine;
          row.waitingText = described.waitingText;
        }

        const logKey = `${row.sessionId}|${turn.state}|${row.lastLine ?? ''}`;
        if (agyLastLineLogged.get(row.sessionId) !== logKey) {
          agyLastLineLogged.set(row.sessionId, logKey);
          diagnostics.detail('hosted_chat_agy_last_line', { sessionId: row.sessionId, pid: row.pid, state: turn.state, lastStepType: turn.lastStepType, lastLine: row.lastLine });
        }
      } catch (error) {
        diagnostics.warn('hosted_chat_last_line_failed', { sessionId: row.sessionId, pid: row.pid, reason: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'the row is returned without a last line' });
      }
    }
  }

  return rows;
}

export function startBinding(): void {
  isBindingStarted = true;
  setInterval(() => {
    bindNow().catch(error => {
      diagnostics.warn('hosted_chats_bind_failed', { reason: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'the next 5 s tick tries again' });
    });
  }, bindEveryMilliseconds).unref();
}
