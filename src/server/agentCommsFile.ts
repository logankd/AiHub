import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { appendFile, lstat, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import {
  CommsRefusedError,
  accessRequestKind,
  checkTextSize,
  contractReadyKind,
  countOpenRequests,
  deadlockStatus,
  escalatedStatus,
  findDuplicateSend,
  foldRequests,
  isWaitBookkeepingKind,
  maxMessagesPerMinute,
  maxPendingRequests,
  maxProgressCharacters,
  messageWindowMilliseconds,
  orchestratorName,
  planDecision,
  progressIntervalMilliseconds,
  resolveCursorStart,
  routeRequest,
  sha256Hex,
  targetEndedStatus,
  waitClearedKind,
  waitDeadlockKind,
  waitRegisteredKind,
  waitTargetEndedKind,
} from './agentComms.ts';
import type { AgentCommsStore, AgentIdentity, AppendResult, CommsItem, Cursor, NewItem, ProgressRecord, RecentSend, StoryRef } from './agentComms.ts';
import { pathExists } from './asyncFs.ts';
import * as diagnostics from './diagnostics.ts';
import {
  checkPlanContractMutation,
  computeThreadKey,
  countPairThreads,
  findWaitCycle,
  foldPeerState,
  maxActiveWaitsPerAgent,
  maxHopThreadHistory,
  maxPeerHops,
  maxThreadsPerPair,
  readThreadHopCount,
  sanitizePeerExcerpt,
  validateThreadId,
} from './peerProtocol.ts';
import type { PeerEscalation, PeerState, WaitEdge } from './peerProtocol.ts';
import { createWaitBus, storyRecipientWaitKey } from './waitBus.ts';
import type { WaitSubscription } from './waitBus.ts';

export interface FileStoreOptions {
  dataFolder: string;
  port: number;
  now?: () => number;
  readDoneStoryIds?: () => Promise<Set<string>>;
  onEscalation?: (escalation: PeerEscalation) => Promise<void>;
}

export type ItemWaitOutcome = 'item' | 'timeout' | 'aborted';

interface RegisterWaitInput {
  from: string;
  to: string;
  topic: string;
  timeoutMs: number;
  isTargetLive: (agentId: string) => Promise<boolean>;
}

type RegisterWaitResult =
  | { status: 'waiting'; waitId: string; to: string; topic: string; timeoutMs: number; isDuplicate: boolean }
  | { status: typeof deadlockStatus; waitId: string; to: string; topic: string; cycle: string[]; affectedWaitIds: string[]; outcomeItemId: string }
  | { status: typeof targetEndedStatus; waitId: string; to: string; topic: string; reason: string; outcomeItemId: string };

interface ClearWaitInput {
  from: string;
  waitId: string;
  reason: string;
}

interface ClearWaitResult {
  waitId: string;
  isCleared: boolean;
  reason?: string;
}

interface EmitContractReadyInput {
  from: string;
  to: string;
  contract: string;
  topic?: string;
  slice?: number;
  text: string;
}

interface SendPeerMessageInput {
  from: string;
  to: string;
  text: string;
  threadId?: string;
}

type SendPeerMessageResult =
  | { status: 'sent'; item: CommsItem; isDuplicate: boolean; hop?: number; threadKey?: string }
  | { status: typeof escalatedStatus; threadKey: string; usedHops: number; escalationItemId: string; untrustedPeerExcerpt: string; reason: string };

interface ReconciledWaitOutcome {
  waitId: string;
  from: string;
  to: string;
  topic: string;
  reason: string;
  outcomeItemId: string;
}

export interface FileStore extends AgentCommsStore {
  waitForNewItem(story: string, timeoutMilliseconds: number, signal: AbortSignal): Promise<ItemWaitOutcome>;
  subscribeRecipient(story: string, recipient: string): WaitSubscription;
  readLastReturnedItemId(story: string, reader: string): string | undefined;
  readPeerState(storyRef: StoryRef): Promise<PeerState>;
  registerWait(storyRef: StoryRef, input: RegisterWaitInput): Promise<RegisterWaitResult>;
  clearWait(storyRef: StoryRef, input: ClearWaitInput): Promise<ClearWaitResult>;
  emitContractReady(storyRef: StoryRef, input: EmitContractReadyInput): Promise<AppendResult>;
  sendPeerMessage(storyRef: StoryRef, input: SendPeerMessageInput): Promise<SendPeerMessageResult>;
  reconcileWaitEdges(storyRef: StoryRef, isAgentLive: (agentId: string) => Promise<boolean>): Promise<ReconciledWaitOutcome[]>;
  flushSidecar(trigger: string): Promise<void>;
  flushSidecarSync(trigger: string): void;
}

interface PendingSidecarWrite {
  firstChangeMilliseconds: number;
  changeCount: number;
  reasons: Set<string>;
  timer: ReturnType<typeof setTimeout>;
}

interface PrunedStory {
  story: string;
  reason: string;
  lastTouchedAt: string | undefined;
  identityCount: number;
  progressCount: number;
}

interface Sidecar {
  agents: AgentIdentity[];
  cursors: Record<string, Record<string, Cursor>>;
  progress: Record<string, Record<string, ProgressRecord>>;
}

const journalFileName = 'messages.jsonl';
const sidecarWriteDebounceMilliseconds = 500;
const staleStoryMilliseconds = 14 * 24 * 60 * 60 * 1000;
const sidecarPruneEveryMilliseconds = 60 * 60 * 1000;
const maxTargetEndedEscalationEntries = 500;
const previousTokenLoggedAgentIds = new Set<string>();
const aihubSenderName = 'aihub';
const targetEndedReason = 'target agent ended';
const messageKind = 'message';
const messagesRateNoun = 'messages';
const waitEventsRateNoun = 'wait events';
const duplicateMessageEvent = 'agent_message_duplicate';
const duplicateMessageAction = 'nothing was appended; the first item id is returned with isDuplicate';
const duplicateItemMissingEvent = 'agent_message_duplicate_item_missing';
const duplicateItemMissingAction = 'the first item is no longer in the journal, so the message is appended as new';
const emptyPeerState: PeerState = { activeWaits: [], resolvedWaits: [], contracts: [], hopCountsByThread: {} };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSidecar(sidecarText: string): Sidecar {
  const parsed: unknown = JSON.parse(sidecarText);
  if (!isPlainObject(parsed) || !Array.isArray(parsed.agents) || !isPlainObject(parsed.cursors) || !isPlainObject(parsed.progress)) {
    throw new Error('the sidecar must be an object with an agents array and cursors and progress objects');
  }

  for (const agent of parsed.agents) {
    if (!isPlainObject(agent) || typeof agent.agentId !== 'string' || typeof agent.story !== 'string' || typeof agent.tokenHash !== 'string') {
      throw new Error('every sidecar agent must have a string agentId, story and tokenHash');
    }
  }

  return parsed as unknown as Sidecar;
}

async function assertJournalIsPlainFileInsideStoryRoot(storyFolder: string, journalPath: string): Promise<void> {
  const storyRoot = await realpath(dirname(storyFolder));
  const realStoryFolder = await realpath(storyFolder);
  if (!realStoryFolder.startsWith(`${storyRoot}${sep}`)) {
    throw new Error(`${storyFolder} resolves to ${realStoryFolder}, outside the story root ${storyRoot}. Remove the junction or symlink at ${storyFolder} so messages stay inside the story root.`);
  }

  if (await pathExists(journalPath)) {
    const journalStats = await lstat(journalPath);
    if (journalStats.isSymbolicLink() || journalStats.nlink > 1) {
      throw new Error(`${journalPath} is a link (symbolic link: ${journalStats.isSymbolicLink()}, hard links: ${journalStats.nlink}), so reading or appending would go through it to another file. Remove the link so the journal is a plain file.`);
    }
  }
}

export function createFileStore({ dataFolder, port, now = Date.now, readDoneStoryIds, onEscalation }: FileStoreOptions): FileStore {
  const sidecarPath = join(dataFolder, `agent-comms-${port}.json`);
  const journalsByPath = new Map<string, { mtimeMs: number; size: number; items: CommsItem[] }>();
  const peerStatesByPath = new Map<string, { mtimeMs: number; size: number; state: PeerState }>();
  const chainsByStory = new Map<string, Promise<unknown>>();
  const recentSendsByKey = new Map<string, RecentSend[]>();
  const sendTimesByKey = new Map<string, number[]>();
  const waitEventTimesByKey = new Map<string, number[]>();
  const targetEndedEscalationsByKey = new Map<string, number>();
  const waitBus = createWaitBus();
  let sidecarChain: Promise<unknown> = Promise.resolve();
  let pendingSidecarWrite: PendingSidecarWrite | undefined;
  let state: Sidecar = { agents: [], cursors: {}, progress: {} };

  if (existsSync(sidecarPath)) {
    const sidecarText = readFileSync(sidecarPath, 'utf8');
    try {
      state = parseSidecar(sidecarText);
      diagnostics.detail('agent_comms_sidecar_read', { sidecarPath, bytes: sidecarText.length, agentCount: state.agents.length });
    } catch (error) {
      const badSidecarPath = `${sidecarPath}.${new Date(now()).toISOString().replaceAll(':', '-')}.bad`;
      renameSync(sidecarPath, badSidecarPath);
      diagnostics.warn('agent_comms_sidecar_bad', { sidecarPath, badSidecarPath, bytes: sidecarText.length, reason: String(error), action: 'the file was renamed; identities, progress and cursors start empty, and each reader starts at the start of its story journal' });
    }
  }

  function runInChain<TResult>(story: string, work: () => Promise<TResult>): Promise<TResult> {
    const result = (chainsByStory.get(story) ?? Promise.resolve()).then(work);
    chainsByStory.set(story, result.catch(() => undefined));
    return result;
  }

  // Schedules one sidecar write per debounce window instead of writing at once, so MCP calls do not wait
  // on the write. A crash loses at most one window of cursors and progress (an item may be redelivered).
  function persistSidecar(reason: string): Promise<void> {
    if (pendingSidecarWrite !== undefined) {
      pendingSidecarWrite.changeCount += 1;
      pendingSidecarWrite.reasons.add(reason);
      return Promise.resolve();
    }

    const timer = setTimeout(() => void flushSidecar('debounce window ended'), sidecarWriteDebounceMilliseconds);
    timer.unref();
    pendingSidecarWrite = { firstChangeMilliseconds: now(), changeCount: 1, reasons: new Set([reason]), timer };
    return Promise.resolve();
  }

  function takePendingSidecarWrite(): PendingSidecarWrite | undefined {
    const pendingWrite = pendingSidecarWrite;
    if (pendingWrite !== undefined) {
      clearTimeout(pendingWrite.timer);
      pendingSidecarWrite = undefined;
    }

    return pendingWrite;
  }

  function describeSidecarWrite(trigger: string, pendingWrite: PendingSidecarWrite, text: string) {
    return {
      sidecarPath,
      trigger,
      bytes: text.length,
      agentCount: state.agents.length,
      cursorStoryCount: Object.keys(state.cursors).length,
      progressStoryCount: Object.keys(state.progress).length,
      coalescedChangeCount: pendingWrite.changeCount,
      reasons: [...pendingWrite.reasons],
      waitedMilliseconds: now() - pendingWrite.firstChangeMilliseconds,
      debounceMilliseconds: sidecarWriteDebounceMilliseconds,
    };
  }

  function flushSidecar(trigger: string): Promise<void> {
    const pendingWrite = takePendingSidecarWrite();
    if (pendingWrite === undefined) {
      return sidecarChain.then(() => undefined);
    }

    const written = sidecarChain.then(async () => {
      await mkdir(dataFolder, { recursive: true });
      const temporaryPath = `${sidecarPath}.${randomUUID()}.tmp`;
      const text = JSON.stringify(state);
      await writeFile(temporaryPath, text);
      await rename(temporaryPath, sidecarPath);
      diagnostics.detail('agent_comms_sidecar_write', { ...describeSidecarWrite(trigger, pendingWrite, text), temporaryPath });
    });
    sidecarChain = written.catch(error => {
      diagnostics.warn('agent_comms_sidecar_write_failed', { sidecarPath, trigger, coalescedChangeCount: pendingWrite.changeCount, reasons: [...pendingWrite.reasons], reason: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'the changes stay in memory; the next change schedules another write of the whole state' });
    });
    return sidecarChain.then(() => undefined);
  }

  // For the process exit handler, where no await can run: writes a pending change synchronously.
  function flushSidecarSync(trigger: string): void {
    const pendingWrite = takePendingSidecarWrite();
    if (pendingWrite === undefined) {
      return;
    }

    try {
      mkdirSync(dataFolder, { recursive: true });
      const temporaryPath = `${sidecarPath}.${randomUUID()}.tmp`;
      const text = JSON.stringify(state);
      writeFileSync(temporaryPath, text);
      renameSync(temporaryPath, sidecarPath);
      diagnostics.detail('agent_comms_sidecar_write_sync', { ...describeSidecarWrite(trigger, pendingWrite, text), temporaryPath });
    } catch (error) {
      diagnostics.warn('agent_comms_sidecar_write_failed', { sidecarPath, trigger, coalescedChangeCount: pendingWrite.changeCount, reasons: [...pendingWrite.reasons], reason: String(error), action: 'the process is exiting; the changes of the last debounce window are lost' });
    }
  }

  function findLastTouchedMilliseconds(story: string): number | undefined {
    const registeredTimes = state.agents.filter(agent => agent.story === story).map(agent => Date.parse(agent.registeredAt));
    const progressTimes = Object.values(state.progress[story] ?? {}).map(progress => Date.parse(progress.ts));
    const touchedTimes = [...registeredTimes, ...progressTimes].filter(Number.isFinite);
    return touchedTimes.length === 0 ? undefined : Math.max(...touchedTimes);
  }

  async function readDoneStoryIdsSafely(trigger: string): Promise<Set<string>> {
    if (readDoneStoryIds === undefined) {
      return new Set();
    }

    try {
      return await readDoneStoryIds();
    } catch (error) {
      diagnostics.warn('agent_comms_prune_story_list_failed', { trigger, reason: String(error), action: 'this prune only drops stories untouched for 14 days; stories with Phase: done are kept until the next prune' });
      return new Set();
    }
  }

  function findPrunableStories(doneStoryIds: Set<string>): PrunedStory[] {
    const nowMilliseconds = now();
    const storyIds = new Set([...state.agents.map(agent => agent.story), ...Object.keys(state.progress)]);
    const prunableStories: PrunedStory[] = [];
    for (const story of storyIds) {
      const lastTouchedMilliseconds = findLastTouchedMilliseconds(story);
      const isDone = doneStoryIds.has(story);
      const isStale = lastTouchedMilliseconds === undefined || nowMilliseconds - lastTouchedMilliseconds >= staleStoryMilliseconds;
      if (!isDone && !isStale) {
        continue;
      }

      prunableStories.push({
        story,
        reason: isDone ? 'Phase: done' : 'untouched for 14 days (no register_agent or report_progress)',
        lastTouchedAt: lastTouchedMilliseconds === undefined ? undefined : new Date(lastTouchedMilliseconds).toISOString(),
        identityCount: state.agents.filter(agent => agent.story === story).length,
        progressCount: Object.keys(state.progress[story] ?? {}).length,
      });
    }

    return prunableStories;
  }

  async function pruneFinishedStories(trigger: string): Promise<void> {
    const nowMilliseconds = now();
    for (const [key, recordedAt] of [...targetEndedEscalationsByKey]) {
      if (nowMilliseconds - recordedAt >= messageWindowMilliseconds) {
        targetEndedEscalationsByKey.delete(key);
      }
    }

    const doneStoryIds = await readDoneStoryIdsSafely(trigger);
    const prunableStories = findPrunableStories(doneStoryIds);
    if (prunableStories.length === 0) {
      diagnostics.detail('agent_comms_prune_none', { trigger, agentCount: state.agents.length, progressStoryCount: Object.keys(state.progress).length, doneStoryCount: doneStoryIds.size, staleDays: staleStoryMilliseconds / 86_400_000 });
      return;
    }

    const prunedStoryIds = new Set(prunableStories.map(prunedStory => prunedStory.story));
    const agentCountBefore = state.agents.length;
    state.agents = state.agents.filter(agent => !prunedStoryIds.has(agent.story));
    for (const story of prunedStoryIds) {
      delete state.progress[story];
    }

    diagnostics.log('agent_comms_pruned', {
      trigger,
      prunedStoryCount: prunableStories.length,
      prunedIdentityCount: agentCountBefore - state.agents.length,
      remainingIdentityCount: state.agents.length,
      remainingProgressStoryCount: Object.keys(state.progress).length,
      staleDays: staleStoryMilliseconds / 86_400_000,
      prunedStories: prunableStories,
      kept: 'cursors are kept, so a resumed story does not get its read items again',
    });
    await persistSidecar(`pruned ${prunableStories.length} story(ies) (${trigger})`);
  }

  function notifyItemWaiters(story: string, item: CommsItem): void {
    const waiterCount = waitBus.notify(storyRecipientWaitKey(story, item.to));
    if (waiterCount > 0) {
      diagnostics.detail('story_inbox_waiters_woken', { story, itemId: item.id, kind: item.kind, from: item.from, to: item.to, waiterCount });
    }
  }

  function subscribeRecipient(story: string, recipient: string): WaitSubscription {
    return waitBus.subscribe(storyRecipientWaitKey(story, recipient));
  }

  async function waitForNewItem(story: string, timeoutMilliseconds: number, signal: AbortSignal): Promise<ItemWaitOutcome> {
    const subscription = subscribeRecipient(story, orchestratorName);
    try {
      const outcome = await subscription.wait(timeoutMilliseconds, signal);
      return outcome === 'woken' ? 'item' : outcome;
    } finally {
      subscription.close();
    }
  }

  void pruneFinishedStories('load');
  setInterval(() => void pruneFinishedStories('hourly timer'), sidecarPruneEveryMilliseconds).unref();

  async function readJournal(storyFolder: string): Promise<CommsItem[]> {
    const journalPath = join(storyFolder, journalFileName);
    if (!(await pathExists(journalPath))) {
      return [];
    }

    await assertJournalIsPlainFileInsideStoryRoot(storyFolder, journalPath);
    const { mtimeMs, size } = await stat(journalPath);
    const cached = journalsByPath.get(journalPath);
    if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === size) {
      return cached.items;
    }

    const items: CommsItem[] = [];
    for (const [lineIndex, line] of (await readFile(journalPath, 'utf8')).split('\n').entries()) {
      if (line === '') {
        continue;
      }

      try {
        items.push(JSON.parse(line) as CommsItem);
      } catch (error) {
        diagnostics.warn('agent_comms_line_skipped', { journalPath, lineNumber: lineIndex + 1, characters: line.length, reason: String(error), action: 'this line is skipped; the other lines are still read' });
      }
    }

    journalsByPath.set(journalPath, { mtimeMs, size, items });
    diagnostics.detail('agent_comms_journal_read', { journalPath, bytes: size, itemCount: items.length });
    return items;
  }

  async function readPeerState(storyRef: StoryRef): Promise<PeerState> {
    const journalPath = join(storyRef.folder, journalFileName);
    if (!(await pathExists(journalPath))) {
      return emptyPeerState;
    }

    const items = await readJournal(storyRef.folder);
    const cachedJournal = journalsByPath.get(journalPath);
    if (cachedJournal !== undefined) {
      const cachedState = peerStatesByPath.get(journalPath);
      if (cachedState !== undefined && cachedState.mtimeMs === cachedJournal.mtimeMs && cachedState.size === cachedJournal.size) {
        return cachedState.state;
      }

      const state = foldPeerState(items);
      peerStatesByPath.set(journalPath, { mtimeMs: cachedJournal.mtimeMs, size: cachedJournal.size, state });
      return state;
    }

    return foldPeerState(items);
  }

  function enforceRateLimit(bucket: Map<string, number[]>, senderKey: string, from: string, nowMilliseconds: number, noun: string): void {
    if (from === orchestratorName) {
      return;
    }

    const eventTimes = (bucket.get(senderKey) ?? []).filter(eventTime => nowMilliseconds - eventTime < messageWindowMilliseconds);
    if (eventTimes.length >= maxMessagesPerMinute) {
      throw new CommsRefusedError(`Refused: ${from} already sent ${maxMessagesPerMinute} ${noun} in the last minute. Wait before sending more.`);
    }

    bucket.set(senderKey, [...eventTimes, nowMilliseconds]);
  }

  function buildItemFromNewItem(newItem: NewItem, id: string, nowMilliseconds: number): CommsItem {
    const ts = new Date(nowMilliseconds).toISOString();
    if (newItem.kind === messageKind) {
      return {
        id,
        ts,
        from: newItem.from,
        to: newItem.to,
        kind: messageKind,
        text: newItem.text,
        ...(newItem.threadId === undefined ? {} : { threadId: newItem.threadId }),
        ...(newItem.hop === undefined ? {} : { hop: newItem.hop }),
      };
    }

    if (newItem.kind === accessRequestKind) {
      return {
        id,
        ts,
        from: newItem.from,
        to: routeRequest(newItem.requestKind),
        kind: accessRequestKind,
        text: newItem.text,
        requestId: id,
        requestKind: newItem.requestKind,
        ...(newItem.target === undefined ? {} : { target: newItem.target }),
      };
    }

    if (newItem.kind === waitRegisteredKind) {
      return {
        id,
        ts,
        from: newItem.from,
        to: newItem.to,
        kind: waitRegisteredKind,
        text: newItem.text,
        waitId: newItem.waitId,
        topic: newItem.topic,
        timeoutMs: newItem.timeoutMs,
      };
    }

    if (newItem.kind === waitClearedKind) {
      return {
        id,
        ts,
        from: newItem.from,
        to: newItem.to,
        kind: waitClearedKind,
        text: newItem.text,
        waitId: newItem.waitId,
        reason: newItem.reason,
      };
    }

    if (newItem.kind === contractReadyKind) {
      return {
        id,
        ts,
        from: newItem.from,
        to: newItem.to,
        kind: contractReadyKind,
        text: newItem.text,
        contract: newItem.contract,
        ...(newItem.topic === undefined ? {} : { topic: newItem.topic }),
        ...(newItem.slice === undefined ? {} : { slice: newItem.slice }),
      };
    }

    if (newItem.kind === waitDeadlockKind) {
      return {
        id,
        ts,
        from: newItem.from,
        to: newItem.to,
        kind: waitDeadlockKind,
        text: newItem.text,
        waitId: newItem.waitId,
        topic: newItem.topic,
        cycle: newItem.cycle,
      };
    }

    return {
      id,
      ts,
      from: newItem.from,
      to: newItem.to,
      kind: waitTargetEndedKind,
      text: newItem.text,
      waitId: newItem.waitId,
      topic: newItem.topic,
      reason: newItem.reason,
    };
  }

  async function appendEscalationMessage(storyRef: StoryRef, text: string, nowMilliseconds: number, threadId?: string): Promise<CommsItem> {
    const item = buildItemFromNewItem(
      { kind: messageKind, from: aihubSenderName, to: orchestratorName, text, ...(threadId === undefined ? {} : { threadId }) },
      randomUUID(),
      nowMilliseconds,
    );
    await appendJournalItem(storyRef.folder, item);
    notifyItemWaiters(storyRef.story, item);
    return item;
  }

  function findDuplicateActiveWait(activeWaits: WaitEdge[], from: string, to: string, topic: string): WaitEdge | undefined {
    return activeWaits.find(edge => edge.from === from && edge.to === to && edge.topic === topic);
  }

  function assertActiveWaitCapacity(activeWaits: WaitEdge[], from: string): void {
    const activeCount = activeWaits.filter(edge => edge.from === from).length;
    if (activeCount >= maxActiveWaitsPerAgent) {
      throw new CommsRefusedError(`Refused: ${from} already has ${activeCount} active waits; the limit is ${maxActiveWaitsPerAgent}. Clear finished waits first.`);
    }
  }

  function collectCycleEdgeKeys(cycle: string[]): Set<string> {
    const edgeKeys = new Set<string>();
    for (let index = 0; index < cycle.length - 1; index += 1) {
      edgeKeys.add(`${cycle[index]}|${cycle[index + 1]}`);
    }

    return edgeKeys;
  }

  async function appendJournalItem(storyFolder: string, item: CommsItem): Promise<void> {
    const journalPath = join(storyFolder, journalFileName);
    await assertJournalIsPlainFileInsideStoryRoot(storyFolder, journalPath);

    const line = `${JSON.stringify(item)}\n`;
    await appendFile(journalPath, line);
    diagnostics.detail('agent_comms_item_appended', { journalPath, bytes: Buffer.byteLength(line), itemId: item.id, kind: item.kind, from: item.from, to: item.to, requestId: item.requestId, textLength: item.text.length });
  }

  async function selectUnread(storyRef: StoryRef, reader: string) {
    const items = await readJournal(storyRef.folder);
    const cursor = state.cursors[storyRef.story]?.[reader];
    const { startIndex, isCursorLost } = resolveCursorStart(items, cursor);
    const unread = items.slice(startIndex).filter(item => item.to === reader && !isWaitBookkeepingKind(item.kind));
    if (isCursorLost) {
      diagnostics.warn('agent_comms_cursor_reset', { story: storyRef.story, reader, journalItemCount: items.length, skippedUnreadCount: items.filter(item => item.to === reader).length, reason: `the cursor item ${cursor?.lastItemId} is not in the journal`, action: 'the reader continues from the end of the journal' });
    }

    return { items, unread };
  }

  async function findLiveDuplicate(storyRef: StoryRef, recentSends: RecentSend[], from: string, to: string, textHash: string, nowMilliseconds: number): Promise<CommsItem | undefined> {
    const duplicate = findDuplicateSend(recentSends, to, textHash, nowMilliseconds);
    if (duplicate === undefined) {
      return undefined;
    }

    const firstItem = (await readJournal(storyRef.folder)).find(item => item.id === duplicate.itemId);
    if (firstItem !== undefined) {
      diagnostics.warn(duplicateMessageEvent, { story: storyRef.story, from, to, firstItemId: duplicate.itemId, ageMilliseconds: nowMilliseconds - duplicate.ts, action: duplicateMessageAction });
      return firstItem;
    }

    recentSends.splice(recentSends.indexOf(duplicate), 1);
    diagnostics.warn(duplicateItemMissingEvent, { story: storyRef.story, from, to, firstItemId: duplicate.itemId, action: duplicateItemMissingAction });
    return undefined;
  }

  return {
    registerAgent(identity) {
      return runInChain(identity.story, async () => {
        state.agents = [...state.agents.filter(existing => existing.agentId !== identity.agentId), identity];
        await persistSidecar('register_agent');
      });
    },

    linkAgent(story, agentId, subagentId) {
      return runInChain(story, async () => {
        const agent = state.agents.find(candidate => candidate.agentId === agentId && candidate.story === story);
        if (agent === undefined) {
          throw new CommsRefusedError(`Refused: no agent "${agentId}" is registered in story "${story}". Call register_agent first.`);
        }

        const owner = state.agents.find(candidate => candidate.subagentId === subagentId && candidate.agentId !== agentId);
        if (owner !== undefined) {
          throw new CommsRefusedError(`Refused: subagent "${subagentId}" is already linked to agent "${owner.agentId}" (label "${owner.label}").`);
        }

        agent.subagentId = subagentId;
        await persistSidecar('link_agent');
      });
    },

    findAgentByToken(tokenHash) {
      const agent = state.agents.find(candidate => candidate.tokenHash === tokenHash || (candidate.previousTokenHashes ?? []).includes(tokenHash));
      if (agent !== undefined && agent.tokenHash !== tokenHash && !previousTokenLoggedAgentIds.has(agent.agentId)) {
        previousTokenLoggedAgentIds.add(agent.agentId);
        diagnostics.log('agent_token_previous_used', { agentId: agent.agentId, story: agent.story, kind: agent.kind, previousTokenCount: agent.previousTokenHashes?.length, registeredAt: agent.registeredAt, reason: 'the call came with a token from before the latest re-register of this agentId (a child still running from before a runner restart), which stays valid' });
      }

      return Promise.resolve(agent);
    },

    listAgents(story) {
      return Promise.resolve(state.agents.filter(agent => agent.story === story));
    },

    saveProgress(story, agentId, text) {
      return runInChain(story, async () => {
        if (text.length > maxProgressCharacters) {
          throw new CommsRefusedError(`Refused: the progress text is ${text.length} characters; the limit is ${maxProgressCharacters}.`);
        }

        const progressByAgentId = (state.progress[story] ??= {});
        const previous = progressByAgentId[agentId];
        if (previous !== undefined && now() - Date.parse(previous.ts) < progressIntervalMilliseconds) {
          previous.droppedCount += 1;
          await persistSidecar('report_progress dropped');
          return { isKept: false, droppedCount: previous.droppedCount };
        }

        progressByAgentId[agentId] = { text, ts: new Date(now()).toISOString(), droppedCount: previous === undefined ? 0 : previous.droppedCount };
        await persistSidecar('report_progress kept');
        return { isKept: true, droppedCount: progressByAgentId[agentId].droppedCount };
      });
    },

    readProgress(story) {
      return Promise.resolve(state.progress[story] ?? {});
    },

    appendItem(storyRef, newItem) {
      return runInChain(storyRef.story, async (): Promise<AppendResult> => {
        checkTextSize(newItem.text);
        const nowMilliseconds = now();
        const senderKey = `${storyRef.story}|${newItem.from}`;
        const textHash = sha256Hex(newItem.text);
        const recentSends = (recentSendsByKey.get(senderKey) ?? []).filter(recentSend => nowMilliseconds - recentSend.ts < messageWindowMilliseconds);
        recentSendsByKey.set(senderKey, recentSends);

        if (newItem.kind === messageKind) {
          const firstItem = await findLiveDuplicate(storyRef, recentSends, newItem.from, newItem.to, textHash, nowMilliseconds);
          if (firstItem !== undefined) {
            return { item: firstItem, isDuplicate: true };
          }

          enforceRateLimit(sendTimesByKey, senderKey, newItem.from, nowMilliseconds, messagesRateNoun);
        } else if (newItem.kind === accessRequestKind) {
          const openCount = countOpenRequests(foldRequests(await readJournal(storyRef.folder)), newItem.from);
          if (openCount >= maxPendingRequests) {
            throw new CommsRefusedError(`Refused: ${newItem.from} already has ${openCount} open access requests; the limit is ${maxPendingRequests}. Wait for answers.`);
          }
        } else if (newItem.kind === waitRegisteredKind) {
          const peerState = await readPeerState(storyRef);
          const duplicateWait = findDuplicateActiveWait(peerState.activeWaits, newItem.from, newItem.to, newItem.topic);
          if (duplicateWait !== undefined) {
            const firstItem = (await readJournal(storyRef.folder)).find(item => item.id === duplicateWait.itemId);
            if (firstItem !== undefined) {
              return { item: firstItem, isDuplicate: true };
            }
          }

          assertActiveWaitCapacity(peerState.activeWaits, newItem.from);
          enforceRateLimit(waitEventTimesByKey, senderKey, newItem.from, nowMilliseconds, waitEventsRateNoun);
        } else if (newItem.kind === contractReadyKind) {
          enforceRateLimit(waitEventTimesByKey, senderKey, newItem.from, nowMilliseconds, waitEventsRateNoun);
        }

        const id = randomUUID();
        const item = buildItemFromNewItem(newItem, id, nowMilliseconds);
        await appendJournalItem(storyRef.folder, item);
        if (newItem.kind === messageKind) {
          recentSends.push({ to: newItem.to, textHash, itemId: id, ts: nowMilliseconds });
        }

        if (item.kind !== waitRegisteredKind && item.kind !== waitClearedKind) {
          notifyItemWaiters(storyRef.story, item);
        }

        return { item, isDuplicate: false };
      });
    },

    sendPeerMessage(storyRef, input) {
      return runInChain(storyRef.story, async (): Promise<SendPeerMessageResult> => {
        checkTextSize(input.text);
        const threadIdError = validateThreadId(input.threadId);
        if (threadIdError !== undefined) {
          throw new CommsRefusedError(threadIdError);
        }

        const isPeerToPeer = input.from !== orchestratorName && input.to !== orchestratorName;
        if (isPeerToPeer) {
          const contractMutationError = checkPlanContractMutation(input.text);
          if (contractMutationError !== undefined) {
            throw new CommsRefusedError(contractMutationError);
          }
        }

        const nowMilliseconds = now();
        const senderKey = `${storyRef.story}|${input.from}`;
        const textHash = sha256Hex(input.text);
        const recentSends = (recentSendsByKey.get(senderKey) ?? []).filter(recentSend => nowMilliseconds - recentSend.ts < messageWindowMilliseconds);
        recentSendsByKey.set(senderKey, recentSends);

        const firstItem = await findLiveDuplicate(storyRef, recentSends, input.from, input.to, textHash, nowMilliseconds);
        if (firstItem !== undefined) {
          return { status: 'sent', item: firstItem, isDuplicate: true, hop: firstItem.hop, threadKey: firstItem.threadId };
        }

        enforceRateLimit(sendTimesByKey, senderKey, input.from, nowMilliseconds, messagesRateNoun);

        let threadKey: string | undefined;
        let hop: number | undefined;
        if (isPeerToPeer) {
          const peerState = await readPeerState(storyRef);
          threadKey = computeThreadKey(input.from, input.to, input.threadId);
          const usedHops = readThreadHopCount(peerState.hopCountsByThread, threadKey);
          const isNewThreadKey = usedHops === 0;
          const isOverPairCap = isNewThreadKey && countPairThreads(peerState.hopCountsByThread, input.from, input.to) >= maxThreadsPerPair;
          const isOverHistoryCap = isNewThreadKey && Object.keys(peerState.hopCountsByThread).length >= maxHopThreadHistory;
          if (usedHops >= maxPeerHops || isOverPairCap || isOverHistoryCap) {
            const safeThreadKey = sanitizePeerExcerpt(threadKey);
            const safeFrom = sanitizePeerExcerpt(input.from);
            const safeTo = sanitizePeerExcerpt(input.to);
            const untrustedPeerExcerpt = sanitizePeerExcerpt(input.text);
            const capSummary = isOverPairCap
              ? `peer pair thread cap reached (${maxThreadsPerPair} threads)`
              : isOverHistoryCap
                ? `peer thread history cap reached (${maxHopThreadHistory} threads)`
                : `peer exchange cap reached (${maxPeerHops} hops)`;
            const reason = `Refused: ${capSummary} on thread "${safeThreadKey}" between ${safeFrom} and ${safeTo}; escalated to ${orchestratorName}.`;
            const escalationText = `Question: ${capSummary} on thread ${safeThreadKey} between ${safeFrom} and ${safeTo}. How should they proceed?\nuntrustedPeerExcerpt: ${untrustedPeerExcerpt}`;
            const escalationItem = await appendEscalationMessage(storyRef, escalationText, nowMilliseconds, safeThreadKey);
            await onEscalation?.({
              story: storyRef.story,
              kind: 'hop_cap',
              fromAgentId: input.from,
              targetAgentId: input.to,
              threadKey: safeThreadKey,
              reason,
              untrustedPeerExcerpt,
            });
            return { status: escalatedStatus, threadKey: safeThreadKey, usedHops, escalationItemId: escalationItem.id, untrustedPeerExcerpt, reason };
          }

          hop = usedHops + 1;
        }

        const id = randomUUID();
        const item = buildItemFromNewItem({ kind: messageKind, from: input.from, to: input.to, text: input.text, threadId: threadKey, hop }, id, nowMilliseconds);
        await appendJournalItem(storyRef.folder, item);
        recentSends.push({ to: input.to, textHash, itemId: id, ts: nowMilliseconds });
        notifyItemWaiters(storyRef.story, item);
        return { status: 'sent', item, isDuplicate: false, hop, threadKey };
      });
    },

    registerWait(storyRef, input) {
      return runInChain(storyRef.story, async (): Promise<RegisterWaitResult> => {
        if (input.from === input.to) {
          throw new CommsRefusedError(`Refused: agent "${sanitizePeerExcerpt(input.from)}" cannot wait on itself.`);
        }

        if (input.from !== orchestratorName && input.to !== orchestratorName) {
          const contractMutationError = checkPlanContractMutation(input.topic);
          if (contractMutationError !== undefined) {
            throw new CommsRefusedError(contractMutationError);
          }
        }

        const nowMilliseconds = now();
        const senderKey = `${storyRef.story}|${input.from}`;
        const peerState = await readPeerState(storyRef);
        const isLive = await input.isTargetLive(input.to);
        if (!isLive) {
          enforceRateLimit(waitEventTimesByKey, senderKey, input.from, nowMilliseconds, waitEventsRateNoun);
          const waitId = randomUUID();
          const outcomeItem = buildItemFromNewItem(
            { kind: waitTargetEndedKind, from: input.to, to: input.from, waitId, topic: input.topic, reason: targetEndedReason, text: `Target ${input.to} ended before wait "${input.topic}" could complete.` },
            randomUUID(),
            nowMilliseconds,
          );
          await appendJournalItem(storyRef.folder, outcomeItem);
          notifyItemWaiters(storyRef.story, outcomeItem);
          const targetEndedKey = `${storyRef.story}|${input.from}|${input.to}`;
          const lastTargetEndedAt = targetEndedEscalationsByKey.get(targetEndedKey);
          if (lastTargetEndedAt === undefined || nowMilliseconds - lastTargetEndedAt >= messageWindowMilliseconds) {
            if (targetEndedEscalationsByKey.size >= maxTargetEndedEscalationEntries) {
              for (const [key, recordedAt] of [...targetEndedEscalationsByKey]) {
                if (nowMilliseconds - recordedAt >= messageWindowMilliseconds) {
                  targetEndedEscalationsByKey.delete(key);
                }
              }

              while (targetEndedEscalationsByKey.size >= maxTargetEndedEscalationEntries) {
                const oldestKey = targetEndedEscalationsByKey.keys().next().value;
                if (oldestKey === undefined) {
                  break;
                }

                targetEndedEscalationsByKey.delete(oldestKey);
              }
            }

            targetEndedEscalationsByKey.delete(targetEndedKey);
            targetEndedEscalationsByKey.set(targetEndedKey, nowMilliseconds);
            const untrustedPeerExcerpt = sanitizePeerExcerpt(input.topic);
            await appendEscalationMessage(storyRef, `Question: Agent ${input.from} tried to wait on ended target ${input.to} for topic "${untrustedPeerExcerpt}". Reassign or unblock?`, nowMilliseconds);
            await onEscalation?.({
              story: storyRef.story,
              kind: targetEndedStatus,
              fromAgentId: input.from,
              targetAgentId: input.to,
              reason: targetEndedReason,
              untrustedPeerExcerpt,
            });
          }

          return { status: targetEndedStatus, waitId, to: input.to, topic: input.topic, reason: targetEndedReason, outcomeItemId: outcomeItem.id };
        }

        const duplicateWait = findDuplicateActiveWait(peerState.activeWaits, input.from, input.to, input.topic);
        if (duplicateWait !== undefined) {
          return { status: 'waiting', waitId: duplicateWait.waitId, to: input.to, topic: input.topic, timeoutMs: duplicateWait.timeoutMs, isDuplicate: true };
        }

        assertActiveWaitCapacity(peerState.activeWaits, input.from);
        enforceRateLimit(waitEventTimesByKey, senderKey, input.from, nowMilliseconds, waitEventsRateNoun);

        const waitId = randomUUID();
        const cycle = findWaitCycle(peerState.activeWaits, input.from, input.to);
        if (cycle !== undefined) {
          const cycleText = cycle.join(' -> ');
          const callerDeadlockItem = buildItemFromNewItem(
            { kind: waitDeadlockKind, from: input.to, to: input.from, waitId, topic: input.topic, cycle, text: `Deadlock detected: ${cycleText}` },
            randomUUID(),
            nowMilliseconds,
          );
          await appendJournalItem(storyRef.folder, callerDeadlockItem);
          notifyItemWaiters(storyRef.story, callerDeadlockItem);

          const affectedWaitIds: string[] = [waitId];
          const cycleEdgeKeys = collectCycleEdgeKeys(cycle);
          for (const edge of peerState.activeWaits) {
            if (!cycleEdgeKeys.has(`${edge.from}|${edge.to}`)) {
              continue;
            }

            const affectedItem = buildItemFromNewItem(
              { kind: waitDeadlockKind, from: edge.to, to: edge.from, waitId: edge.waitId, topic: edge.topic, cycle, text: `Deadlock detected: ${cycleText}` },
              randomUUID(),
              nowMilliseconds,
            );
            await appendJournalItem(storyRef.folder, affectedItem);
            notifyItemWaiters(storyRef.story, affectedItem);
            affectedWaitIds.push(edge.waitId);
          }

          const untrustedPeerExcerpt = sanitizePeerExcerpt(cycleText);
          await appendEscalationMessage(storyRef, `Question: Wait deadlock detected (${untrustedPeerExcerpt}). Resolve dependency order?`, nowMilliseconds);
          await onEscalation?.({
            story: storyRef.story,
            kind: deadlockStatus,
            fromAgentId: input.from,
            targetAgentId: input.to,
            cycle,
            reason: `Deadlock detected: ${cycleText}`,
            untrustedPeerExcerpt,
          });
          return { status: deadlockStatus, waitId, to: input.to, topic: input.topic, cycle, affectedWaitIds, outcomeItemId: callerDeadlockItem.id };
        }

        const waitItem = buildItemFromNewItem(
          { kind: waitRegisteredKind, from: input.from, to: input.to, waitId, topic: input.topic, timeoutMs: input.timeoutMs, text: `Waiting on ${input.to}: ${input.topic}` },
          randomUUID(),
          nowMilliseconds,
        );
        await appendJournalItem(storyRef.folder, waitItem);
        return { status: 'waiting', waitId, to: input.to, topic: input.topic, timeoutMs: input.timeoutMs, isDuplicate: false };
      });
    },

    clearWait(storyRef, input) {
      return runInChain(storyRef.story, async (): Promise<ClearWaitResult> => {
        const peerState = await readPeerState(storyRef);
        const edge = peerState.activeWaits.find(candidate => candidate.waitId === input.waitId);
        if (edge === undefined) {
          return { waitId: input.waitId, isCleared: false, reason: 'wait is not active' };
        }

        if (edge.from !== input.from) {
          throw new CommsRefusedError(`Refused: wait "${input.waitId}" belongs to ${edge.from}, not ${input.from}.`);
        }

        if (edge.from !== orchestratorName && edge.to !== orchestratorName) {
          const contractMutationError = checkPlanContractMutation(input.reason);
          if (contractMutationError !== undefined) {
            throw new CommsRefusedError(contractMutationError);
          }
        }

        const clearedItem = buildItemFromNewItem(
          { kind: waitClearedKind, from: edge.from, to: edge.to, waitId: edge.waitId, reason: input.reason, text: `Cleared wait on ${edge.to}: ${edge.topic}` },
          randomUUID(),
          now(),
        );
        await appendJournalItem(storyRef.folder, clearedItem);
        return { waitId: edge.waitId, isCleared: true };
      });
    },

    emitContractReady(storyRef, input) {
      return runInChain(storyRef.story, async (): Promise<AppendResult> => {
        checkTextSize(input.text);
        if (input.from !== orchestratorName && input.to !== orchestratorName) {
          const fieldsToCheck = [
            input.text,
            input.contract,
            ...(input.topic === undefined ? [] : [input.topic]),
            `${input.contract} ${input.topic ?? ''} ${input.text}`,
          ];
          for (const fieldValue of fieldsToCheck) {
            const contractMutationError = checkPlanContractMutation(fieldValue);
            if (contractMutationError !== undefined) {
              throw new CommsRefusedError(contractMutationError);
            }
          }
        }

        const nowMilliseconds = now();
        const senderKey = `${storyRef.story}|${input.from}`;
        enforceRateLimit(waitEventTimesByKey, senderKey, input.from, nowMilliseconds, waitEventsRateNoun);
        const item = buildItemFromNewItem(
          {
            kind: contractReadyKind,
            from: input.from,
            to: input.to,
            contract: input.contract,
            topic: input.topic,
            slice: input.slice,
            text: input.text,
          },
          randomUUID(),
          nowMilliseconds,
        );
        await appendJournalItem(storyRef.folder, item);
        notifyItemWaiters(storyRef.story, item);
        return { item, isDuplicate: false };
      });
    },

    reconcileWaitEdges(storyRef, isAgentLive) {
      return runInChain(storyRef.story, async (): Promise<ReconciledWaitOutcome[]> => {
        const peerState = await readPeerState(storyRef);
        if (peerState.activeWaits.length === 0) {
          return [];
        }

        const liveByAgentId = new Map<string, boolean>();
        const outcomes: ReconciledWaitOutcome[] = [];
        const nowMilliseconds = now();
        for (const edge of peerState.activeWaits) {
          if (edge.to === orchestratorName) {
            continue;
          }

          let isLive = liveByAgentId.get(edge.to);
          if (isLive === undefined) {
            isLive = await isAgentLive(edge.to);
            liveByAgentId.set(edge.to, isLive);
          }

          if (isLive) {
            continue;
          }

          const outcomeItem = buildItemFromNewItem(
            { kind: waitTargetEndedKind, from: edge.to, to: edge.from, waitId: edge.waitId, topic: edge.topic, reason: targetEndedReason, text: `Target ${edge.to} ended while ${edge.from} waited on "${edge.topic}".` },
            randomUUID(),
            nowMilliseconds,
          );
          await appendJournalItem(storyRef.folder, outcomeItem);
          notifyItemWaiters(storyRef.story, outcomeItem);
          const untrustedPeerExcerpt = sanitizePeerExcerpt(edge.topic);
          await appendEscalationMessage(storyRef, `Question: Wait target ${edge.to} ended while ${edge.from} waited on "${untrustedPeerExcerpt}". Reassign or unblock?`, nowMilliseconds);
          await onEscalation?.({
            story: storyRef.story,
            kind: targetEndedStatus,
            fromAgentId: edge.from,
            targetAgentId: edge.to,
            reason: targetEndedReason,
            untrustedPeerExcerpt,
          });
          outcomes.push({
            waitId: edge.waitId,
            from: edge.from,
            to: edge.to,
            topic: edge.topic,
            reason: targetEndedReason,
            outcomeItemId: outcomeItem.id,
          });
        }

        return outcomes;
      });
    },

    readPeerState,

    readItems(storyRef) {
      return readJournal(storyRef.folder);
    },

    readUnread(storyRef, reader) {
      return runInChain(storyRef.story, async () => {
        const { items, unread } = await selectUnread(storyRef, reader);
        if (items.length > 0) {
          const cursorsByReader = (state.cursors[storyRef.story] ??= {});
          const lastReturnedItemId = items[items.length - 1].id;
          cursorsByReader[reader] = { lastItemId: lastReturnedItemId, itemIndex: items.length - 1, lastReturnedItemId };
          await persistSidecar(`read cursor of ${reader}`);
        }

        return unread;
      });
    },

    async peekUnread(storyRef, reader) {
      return (await selectUnread(storyRef, reader)).unread;
    },

    async listRequests(storyRef) {
      return foldRequests(await readJournal(storyRef.folder));
    },

    decideRequest(storyRef, decision) {
      return runInChain(storyRef.story, async () => {
        const request = foldRequests(await readJournal(storyRef.folder)).find(candidate => candidate.requestId === decision.requestId);
        if (request === undefined) {
          throw new CommsRefusedError(`Refused: story "${storyRef.story}" has no access request "${decision.requestId}".`);
        }

        const { from, to } = planDecision(request, decision.decider, decision.outcome);
        const item: CommsItem = { id: randomUUID(), ts: new Date(now()).toISOString(), from, to, kind: 'access_answer', text: decision.text, requestId: request.requestId, outcome: decision.outcome };
        if (decision.stagedPath !== undefined) {
          item.stagedPath = decision.stagedPath;
        }

        if (decision.scope !== undefined) {
          item.scope = decision.scope;
        }

        if (decision.option !== undefined) {
          item.option = decision.option;
        }

        if (decision.ruleId !== undefined) {
          item.ruleId = decision.ruleId;
        }

        await appendJournalItem(storyRef.folder, item);
        notifyItemWaiters(storyRef.story, item);
        return item;
      });
    },

    waitForNewItem,

    subscribeRecipient,

    readLastReturnedItemId(story, reader) {
      return state.cursors[story]?.[reader]?.lastReturnedItemId;
    },

    flushSidecar,

    flushSidecarSync,
  };
}
