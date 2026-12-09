import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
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
import * as diagnostics from './diagnostics.ts';

export interface FileStoreOptions {
  dataFolder: string;
  port: number;
  now?: () => number;
}

interface Sidecar {
  agents: AgentIdentity[];
  cursors: Record<string, Record<string, Cursor>>;
  progress: Record<string, Record<string, ProgressRecord>>;
}

const journalFileName = 'messages.jsonl';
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

  if (existsSync(journalPath)) {
    const journalStats = await lstat(journalPath);
    if (journalStats.isSymbolicLink() || journalStats.nlink > 1) {
      throw new Error(`${journalPath} is a link (symbolic link: ${journalStats.isSymbolicLink()}, hard links: ${journalStats.nlink}), so reading or appending would go through it to another file. Remove the link so the journal is a plain file.`);
    }
  }
}

export function createFileStore({ dataFolder, port, now = Date.now }: FileStoreOptions): AgentCommsStore {
  const sidecarPath = join(dataFolder, `agent-comms-${port}.json`);
  const journalsByPath = new Map<string, { mtimeMs: number; size: number; items: CommsItem[] }>();
  const chainsByStory = new Map<string, Promise<unknown>>();
  const recentSendsByKey = new Map<string, RecentSend[]>();
  const sendTimesByKey = new Map<string, number[]>();
  let sidecarChain: Promise<unknown> = Promise.resolve();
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

  function persistSidecar(): Promise<void> {
    const written = sidecarChain.then(async () => {
      await mkdir(dataFolder, { recursive: true });
      const temporaryPath = `${sidecarPath}.${randomUUID()}.tmp`;
      const text = JSON.stringify(state, null, 2);
      await writeFile(temporaryPath, text);
      await rename(temporaryPath, sidecarPath);
      diagnostics.detail('agent_comms_sidecar_write', { sidecarPath, temporaryPath, bytes: text.length, agentCount: state.agents.length });
    });
    sidecarChain = written.catch(() => undefined);
    return written;
  }

  async function readJournal(storyFolder: string): Promise<CommsItem[]> {
    const journalPath = join(storyFolder, journalFileName);
    if (!existsSync(journalPath)) {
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
        await persistSidecar();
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
        await persistSidecar();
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
          await persistSidecar();
          return { isKept: false, droppedCount: previous.droppedCount };
        }

        progressByAgentId[agentId] = { text, ts: new Date(now()).toISOString(), droppedCount: previous === undefined ? 0 : previous.droppedCount };
        await persistSidecar();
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
        await appendJournalItem(storyRef.folder, item);
        if (newItem.kind === 'message') {
          recentSends.push({ to, textHash, itemId: id, ts: nowMilliseconds });
        }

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
          (state.cursors[storyRef.story] ??= {})[reader] = { lastItemId: items[items.length - 1].id, itemIndex: items.length - 1 };
          await persistSidecar();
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

        await appendJournalItem(storyRef.folder, item);
        return item;
      });
    },
  };
}
