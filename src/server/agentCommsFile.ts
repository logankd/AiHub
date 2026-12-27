import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { appendFile, lstat, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import {
  CommsRefusedError,
  checkTextSize,
  countOpenRequests,
  findDuplicateSend,
  foldRequests,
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
} from './agentComms.ts';
import type { AgentCommsStore, AgentIdentity, AppendResult, CommsItem, Cursor, ProgressRecord, RecentSend, StoryRef } from './agentComms.ts';
import { pathExists } from './asyncFs.ts';
import * as diagnostics from './diagnostics.ts';

export interface FileStoreOptions {
  dataFolder: string;
  port: number;
  now?: () => number;
  readDoneStoryIds?: () => Promise<Set<string>>;
}

export type ItemWaitOutcome = 'item' | 'timeout' | 'aborted';

export interface FileStore extends AgentCommsStore {
  waitForNewItem(story: string, timeoutMilliseconds: number, signal: AbortSignal): Promise<ItemWaitOutcome>;
  readLastReturnedItemId(story: string, reader: string): string | undefined;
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
const previousTokenLoggedAgentIds = new Set<string>();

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

export function createFileStore({ dataFolder, port, now = Date.now, readDoneStoryIds }: FileStoreOptions): FileStore {
  const sidecarPath = join(dataFolder, `agent-comms-${port}.json`);
  const journalsByPath = new Map<string, { mtimeMs: number; size: number; items: CommsItem[] }>();
  const chainsByStory = new Map<string, Promise<unknown>>();
  const recentSendsByKey = new Map<string, RecentSend[]>();
  const sendTimesByKey = new Map<string, number[]>();
  const itemWaitersByStory = new Map<string, Set<() => void>>();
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
    const waiters = itemWaitersByStory.get(story);
    if (waiters === undefined || waiters.size === 0) {
      return;
    }

    diagnostics.detail('story_inbox_waiters_woken', { story, itemId: item.id, kind: item.kind, from: item.from, to: item.to, waiterCount: waiters.size });
    for (const wake of [...waiters]) {
      wake();
    }
  }

  function waitForNewItem(story: string, timeoutMilliseconds: number, signal: AbortSignal): Promise<ItemWaitOutcome> {
    if (signal.aborted) {
      return Promise.resolve('aborted');
    }

    return new Promise(resolve => {
      const waiters = itemWaitersByStory.get(story) ?? new Set<() => void>();
      itemWaitersByStory.set(story, waiters);
      const finish = (outcome: ItemWaitOutcome) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        waiters.delete(onItem);
        if (waiters.size === 0) {
          itemWaitersByStory.delete(story);
        }

        resolve(outcome);
      };
      const onItem = () => finish('item');
      const onAbort = () => finish('aborted');
      const timer = setTimeout(() => finish('timeout'), timeoutMilliseconds);
      waiters.add(onItem);
      signal.addEventListener('abort', onAbort, { once: true });
    });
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
    const unread = items.slice(startIndex).filter(item => item.to === reader);
    if (isCursorLost) {
      diagnostics.warn('agent_comms_cursor_reset', { story: storyRef.story, reader, journalItemCount: items.length, skippedUnreadCount: items.filter(item => item.to === reader).length, reason: `the cursor item ${cursor?.lastItemId} is not in the journal`, action: 'the reader continues from the end of the journal' });
    }

    return { items, unread };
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
        const to = newItem.kind === 'message' ? newItem.to : routeRequest(newItem.requestKind);
        const textHash = sha256Hex(newItem.text);
        const recentSends = (recentSendsByKey.get(senderKey) ?? []).filter(recentSend => nowMilliseconds - recentSend.ts < messageWindowMilliseconds);
        recentSendsByKey.set(senderKey, recentSends);

        if (newItem.kind === 'message') {
          const duplicate = findDuplicateSend(recentSends, to, textHash, nowMilliseconds);
          if (duplicate !== undefined) {
            const firstItem = (await readJournal(storyRef.folder)).find(item => item.id === duplicate.itemId);
            if (firstItem !== undefined) {
              diagnostics.warn('agent_message_duplicate', { story: storyRef.story, from: newItem.from, to, firstItemId: duplicate.itemId, ageMilliseconds: nowMilliseconds - duplicate.ts, action: 'nothing was appended; the first item id is returned with isDuplicate' });
              return { item: firstItem, isDuplicate: true };
            }

            recentSends.splice(recentSends.indexOf(duplicate), 1);
            diagnostics.warn('agent_message_duplicate_item_missing', { story: storyRef.story, from: newItem.from, to, firstItemId: duplicate.itemId, action: 'the first item is no longer in the journal, so the message is appended as new' });
          }

          if (newItem.from !== orchestratorName) {
            const sendTimes = (sendTimesByKey.get(senderKey) ?? []).filter(sendTime => nowMilliseconds - sendTime < messageWindowMilliseconds);
            if (sendTimes.length >= maxMessagesPerMinute) {
              throw new CommsRefusedError(`Refused: ${newItem.from} already sent ${maxMessagesPerMinute} messages in the last minute. Wait before sending more.`);
            }

            sendTimesByKey.set(senderKey, [...sendTimes, nowMilliseconds]);
          }
        } else {
          const openCount = countOpenRequests(foldRequests(await readJournal(storyRef.folder)), newItem.from);
          if (openCount >= maxPendingRequests) {
            throw new CommsRefusedError(`Refused: ${newItem.from} already has ${openCount} open access requests; the limit is ${maxPendingRequests}. Wait for answers.`);
          }
        }

        const id = randomUUID();
        const item: CommsItem =
          newItem.kind === 'message'
            ? { id, ts: new Date(nowMilliseconds).toISOString(), from: newItem.from, to, kind: 'message', text: newItem.text }
            : { id, ts: new Date(nowMilliseconds).toISOString(), from: newItem.from, to, kind: 'access_request', text: newItem.text, requestId: id, requestKind: newItem.requestKind };
        if (newItem.kind === 'access_request' && newItem.target !== undefined) {
          item.target = newItem.target;
        }

        await appendJournalItem(storyRef.folder, item);
        if (newItem.kind === 'message') {
          recentSends.push({ to, textHash, itemId: id, ts: nowMilliseconds });
        }

        notifyItemWaiters(storyRef.story, item);
        return { item, isDuplicate: false };
      });
    },

    readItems(storyRef) {
      return readJournal(storyRef.folder);
    },

    readUnread(storyRef, reader) {
      return runInChain(storyRef.story, async () => {
        const { items, unread } = await selectUnread(storyRef, reader);
        if (items.length > 0) {
          const cursorsByReader = (state.cursors[storyRef.story] ??= {});
          const lastReturnedItemId = unread.length > 0 ? unread[unread.length - 1].id : cursorsByReader[reader]?.lastReturnedItemId;
          cursorsByReader[reader] = { lastItemId: items[items.length - 1].id, itemIndex: items.length - 1, lastReturnedItemId };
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

    readLastReturnedItemId(story, reader) {
      return state.cursors[story]?.[reader]?.lastReturnedItemId;
    },

    flushSidecar,

    flushSidecarSync,
  };
}
