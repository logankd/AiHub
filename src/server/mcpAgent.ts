import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Request, Response } from 'express';
import { z } from 'zod';
import {
  CommsRefusedError,
  contractReadyKind,
  deadlockStatus,
  escalatedStatus,
  orchestratorName,
  panelName,
  peerHopEscalatedEvent,
  routeRequest,
  sha256Hex,
  targetEndedStatus,
  waitClearedKind,
  waitDeadlockKind,
  waitRegisteredKind,
  waitTargetEndedKind,
} from './agentComms.ts';
import type { AgentIdentity, CommsItem, StoryRef } from './agentComms.ts';
import type { FileStore } from './agentCommsFile.ts';
import { checkLiveness, findLiveAgent } from './agentIdentity.ts';
import type { ReadStatuses } from './agentIdentity.ts';
import * as diagnostics from './diagnostics.ts';
import { blockerEscalationKind, questionEscalationKind } from './foremanLog.ts';
import type { ForemanEscalationInput } from './foremanLog.ts';
import { dropIdleEntries, idleCacheMilliseconds, registerIdleCachePruner } from './idleCaches.ts';
import { runTool } from './mcpTool.ts';
import type { McpCallContext } from './mcpTool.ts';
import { canEmitContractReady, checkPeerRoute, threadIdPattern } from './peerProtocol.ts';
import type { ResolvedWait, WaitEdge } from './peerProtocol.ts';
import { isBlockerText, isQuestionText } from './requestText.ts';
import { computeTarget } from './storyRules.ts';
import type { AutoDecision } from './storyRules.ts';

export interface AgentMcpDeps {
  store: FileStore;
  readStatuses: ReadStatuses;
  readStoryFolder: (story: string) => Promise<string>;
  logStoryEvent: (story: string, kind: string, fields: Record<string, unknown>) => Promise<void>;
  applyStoryRules?: (storyRef: StoryRef, item: CommsItem) => Promise<AutoDecision | undefined>;
  onEscalation?: (escalation: ForemanEscalationInput) => Promise<void>;
}

const sendMessageToolName = 'send_message';
const registerWaitToolName = 'register_wait';
const clearWaitToolName = 'clear_wait';
const emitContractReadyToolName = 'emit_contract_ready';
const tokenDescription = 'Token from your brief';
const defaultClearWaitReason = 'cleared by waiter';

export const agentToolNames = [
  'report_progress',
  sendMessageToolName,
  'read_messages',
  'list_agents',
  'request_access',
  registerWaitToolName,
  clearWaitToolName,
  emitContractReadyToolName,
];

const statusCacheMilliseconds = 5000;
const uncachedShareMilliseconds = 1000;
const maxLastBlockerEntries = 500;
const defaultWaitTimeoutMilliseconds = 60_000;
const maxInboxWaitSeconds = 60;
const maxAgentInboxGlobal = 50;
const maxAgentInboxPerStory = 20;
const maxAgentInboxPerAgent = 2;
const inboxItemIdPattern = /^[A-Za-z0-9-]{1,128}$/;
const bearerPrefix = 'bearer ';
const storyIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const agentServerInstructions = 'Only for run-story agents. Every tool takes the token from your brief. report_progress, send_message, read_messages, list_agents, request_access, register_wait, clear_wait and emit_contract_ready reach the other agents of your story and the orchestrator. Do not call them for any other task.';
const lastBlockerByAgentId = new Map<string, { text: string; seenAt: number }>();

registerIdleCachePruner('mcpAgent.lastBlockerByAgentId', nowMilliseconds => dropIdleEntries(
  lastBlockerByAgentId,
  entry => nowMilliseconds - entry.seenAt > idleCacheMilliseconds,
  'agent blocker progress not seen in the last hour',
));

export function createCachedStatusReader(readStatuses: ReadStatuses, now: () => number = Date.now): ReadStatuses {
  const cacheByStory = new Map<string, { readAt: number; statuses: ReturnType<ReadStatuses> }>();
  // An entry is only served for five seconds, so one read over an hour ago only holds a stale status list.
  registerIdleCachePruner('mcpAgent.statusCacheByStory', nowMilliseconds => dropIdleEntries(
    cacheByStory,
    cached => nowMilliseconds - cached.readAt > idleCacheMilliseconds,
    'story statuses not read in the last hour',
  ));
  return (story, isUncached = false) => {
    const cached = cacheByStory.get(story);
    const maximumAgeMilliseconds = isUncached ? uncachedShareMilliseconds : statusCacheMilliseconds;
    if (cached !== undefined && now() - cached.readAt < maximumAgeMilliseconds) {
      if (isUncached) {
        diagnostics.detail('agent_status_uncached_read_shared', { story, cacheAgeMilliseconds: now() - cached.readAt, uncachedShareMilliseconds, reason: 'an uncached status read was asked for within a second of the last read of this story, so that read is served instead of a new one' });
      }

      return cached.statuses;
    }

    const statuses = readStatuses(story);
    cacheByStory.set(story, { readAt: now(), statuses });
    statuses.catch(() => {
      if (cacheByStory.get(story)?.statuses === statuses) {
        cacheByStory.delete(story);
      }
    });
    return statuses;
  };
}

export async function logRefusal(deps: AgentMcpDeps, toolName: string, story: string | undefined, agentId: string | undefined, reason: string): Promise<void> {
  diagnostics.warn('agent_call_refused', { toolName, story, agentId, reason });
  if (story !== undefined) {
    await deps.logStoryEvent(story, 'agent_call_refused', { toolName, agentId, reason });
  }
}

export async function resolveRecipient(deps: AgentMcpDeps, story: string, to: string): Promise<string> {
  if (to === orchestratorName) {
    return orchestratorName;
  }

  const agents = await deps.store.listAgents(story);
  const idMatches = agents.filter(agent => agent.agentId === to);
  const candidates = idMatches.length > 0 ? idMatches : agents.filter(agent => agent.label === to);
  if (candidates.length === 0) {
    throw new CommsRefusedError(`Refused: no agent "${to}" (agentId or label) is registered in story "${story}". Call list_agents for the agents of the story.`);
  }

  const liveCandidates: AgentIdentity[] = [];
  for (const candidate of candidates) {
    if ((await checkLiveness(deps.store, candidate, deps.readStatuses, Date.now())).isLive) {
      liveCandidates.push(candidate);
    }
  }

  if (liveCandidates.length === 0) {
    throw new CommsRefusedError(`Refused: agent "${to}" has ended, so it cannot receive messages.`);
  }

  if (liveCandidates.length > 1) {
    throw new CommsRefusedError(`Refused: "${to}" matches ${liveCandidates.length} live agents (${liveCandidates.map(candidate => candidate.agentId).join(', ')}). Send to an agentId instead.`);
  }

  return liveCandidates[0].agentId;
}

async function resolveWaitTarget(deps: AgentMcpDeps, story: string, to: string): Promise<{ agent: AgentIdentity; isLive: boolean }> {
  const agents = await deps.store.listAgents(story);
  const idMatches = agents.filter(agent => agent.agentId === to);
  const candidates = idMatches.length > 0 ? idMatches : agents.filter(agent => agent.label === to);
  if (candidates.length === 0) {
    throw new CommsRefusedError(`Refused: no agent "${to}" (agentId or label) is registered in story "${story}". Call list_agents for the agents of the story.`);
  }

  const liveCandidates: AgentIdentity[] = [];
  for (const candidate of candidates) {
    if ((await checkLiveness(deps.store, candidate, deps.readStatuses, Date.now())).isLive) {
      liveCandidates.push(candidate);
    }
  }

  if (liveCandidates.length > 1) {
    throw new CommsRefusedError(`Refused: "${to}" matches ${liveCandidates.length} live agents (${liveCandidates.map(candidate => candidate.agentId).join(', ')}). Use an agentId instead.`);
  }

  if (liveCandidates.length === 1) {
    return { agent: liveCandidates[0], isLive: true };
  }

  const latestEnded = [...candidates].sort((leftCandidate, rightCandidate) => Date.parse(rightCandidate.registeredAt) - Date.parse(leftCandidate.registeredAt))[0];
  return { agent: latestEnded, isLive: false };
}

export function parseInboxWaitQuery(query: Record<string, unknown>): { afterItemId: string | undefined; waitSeconds: number } | { error: string } {
  const { after, waitSeconds } = query;
  if (after !== undefined && (typeof after !== 'string' || !inboxItemIdPattern.test(after))) {
    return { error: 'after must be one item id (1 to 128 letters, digits or hyphens)' };
  }

  if (waitSeconds !== undefined && (typeof waitSeconds !== 'string' || !/^\d{1,6}$/.test(waitSeconds))) {
    return { error: `waitSeconds must be a whole number of seconds; values over ${maxInboxWaitSeconds} are capped at ${maxInboxWaitSeconds}` };
  }

  return { afterItemId: after, waitSeconds: waitSeconds === undefined ? 0 : Math.min(Number(waitSeconds), maxInboxWaitSeconds) };
}

function readAgentTokenHeader(request: Request): string | undefined {
  const authorizationHeader = request.headers.authorization;
  if (typeof authorizationHeader === 'string' && authorizationHeader.toLowerCase().startsWith(bearerPrefix)) {
    const bearerToken = authorizationHeader.slice(bearerPrefix.length).trim();
    if (bearerToken.length > 0) {
      return bearerToken;
    }
  }

  const tokenHeader = request.headers['x-agent-token'];
  if (typeof tokenHeader === 'string' && tokenHeader.trim().length > 0) {
    return tokenHeader.trim();
  }

  return undefined;
}

interface AgentInboxSelection {
  items: CommsItem[];
  waitOutcomes: ResolvedWait[];
  activeWaits: WaitEdge[];
}

export function createAgentInboxHandler(deps: { store: FileStore; readStatuses: ReadStatuses; resolveStoryFolder: (story: string) => Promise<string | undefined> }) {
  let activeGlobalCount = 0;
  const activeCountByStory = new Map<string, number>();
  const activeCountByAgent = new Map<string, number>();

  function tryAcquireSlot(story: string, agentId: string): (() => void) | string {
    if (activeGlobalCount >= maxAgentInboxGlobal) {
      return `Too many concurrent agent-inbox requests globally (limit ${maxAgentInboxGlobal}).`;
    }

    const storyCount = activeCountByStory.get(story) ?? 0;
    if (storyCount >= maxAgentInboxPerStory) {
      return `Too many concurrent agent-inbox requests for story "${story}" (limit ${maxAgentInboxPerStory}).`;
    }

    const agentCount = activeCountByAgent.get(agentId) ?? 0;
    if (agentCount >= maxAgentInboxPerAgent) {
      return `Too many concurrent agent-inbox requests for this agent (limit ${maxAgentInboxPerAgent}).`;
    }

    activeGlobalCount += 1;
    activeCountByStory.set(story, storyCount + 1);
    activeCountByAgent.set(agentId, agentCount + 1);

    let isReleased = false;
    return () => {
      if (isReleased) {
        return;
      }

      isReleased = true;
      activeGlobalCount -= 1;
      const nextStoryCount = (activeCountByStory.get(story) ?? 1) - 1;
      if (nextStoryCount <= 0) {
        activeCountByStory.delete(story);
      } else {
        activeCountByStory.set(story, nextStoryCount);
      }

      const nextAgentCount = (activeCountByAgent.get(agentId) ?? 1) - 1;
      if (nextAgentCount <= 0) {
        activeCountByAgent.delete(agentId);
      } else {
        activeCountByAgent.set(agentId, nextAgentCount);
      }
    };
  }

  async function selectAgentInbox(storyRef: StoryRef, agentId: string, afterItemId: string | undefined, isDefaultCursor: boolean): Promise<AgentInboxSelection> {
    const unreadItems = await deps.store.peekUnread(storyRef, agentId);
    const peerState = await deps.store.readPeerState(storyRef);
    const activeWaits = peerState.activeWaits.filter(edge => edge.from === agentId);
    const terminalOutcomes = peerState.resolvedWaits.filter(resolved => resolved.from === agentId && (resolved.outcome === deadlockStatus || resolved.outcome === targetEndedStatus));
    const needsJournalScan = (afterItemId !== undefined && (unreadItems.length > 0 || terminalOutcomes.length > 0))
      || (isDefaultCursor && terminalOutcomes.length > 0);
    if (!needsJournalScan) {
      return { items: unreadItems, waitOutcomes: terminalOutcomes, activeWaits };
    }

    const journalItems = await deps.store.readItems(storyRef);
    const indexByItemId = new Map<string, number>();
    for (let index = 0; index < journalItems.length; index += 1) {
      indexByItemId.set(journalItems[index].id, index);
    }

    const afterIndex = afterItemId === undefined ? -1 : (indexByItemId.get(afterItemId) ?? -1);
    const filteredItems = afterIndex === -1
      ? unreadItems
      : unreadItems.filter(item => (indexByItemId.get(item.id) ?? -1) > afterIndex);

    let outcomeFloorIndex = afterIndex;
    if (isDefaultCursor) {
      const latestWaitRegisteredIndex = journalItems.findLastIndex(item => item.kind === waitRegisteredKind && item.from === agentId);
      if (latestWaitRegisteredIndex > outcomeFloorIndex) {
        outcomeFloorIndex = latestWaitRegisteredIndex;
      }
    }

    const filteredOutcomes = outcomeFloorIndex === -1
      ? terminalOutcomes
      : terminalOutcomes.filter(outcome => (indexByItemId.get(outcome.outcomeItemId) ?? -1) > outcomeFloorIndex);

    return {
      items: filteredItems,
      waitOutcomes: filteredOutcomes,
      activeWaits,
    };
  }

  return async function handleAgentInbox(request: Request, response: Response): Promise<void> {
    const story = String(request.params.story ?? '');
    if (!storyIdPattern.test(story)) {
      response.status(400).json({ error: 'Story id must match ^[a-z0-9][a-z0-9-]{0,63}$' });
      return;
    }

    if (request.query.token !== undefined) {
      response.status(400).json({ error: 'Pass the agent token in Authorization: Bearer or x-agent-token, never in the query string.' });
      return;
    }

    const storyFolder = await deps.resolveStoryFolder(story);
    if (storyFolder === undefined) {
      response.status(404).json({ error: 'No story with a Session: line under a configured root' });
      return;
    }

    const token = readAgentTokenHeader(request);
    if (token === undefined) {
      response.status(401).json({ error: 'Missing Authorization: Bearer or x-agent-token header.' });
      return;
    }

    const agent = await deps.store.findAgentByToken(sha256Hex(token));
    if (agent === undefined) {
      response.status(401).json({ error: 'Unknown agent token.' });
      return;
    }

    if (agent.story !== story) {
      response.status(403).json({ error: 'Agent token does not belong to this story.' });
      return;
    }

    const liveness = await checkLiveness(deps.store, agent, deps.readStatuses, Date.now());
    if (!liveness.isLive) {
      response.status(401).json({ error: liveness.reason });
      return;
    }

    const waitQuery = parseInboxWaitQuery(request.query as Record<string, unknown>);
    if ('error' in waitQuery) {
      response.status(400).json({ error: waitQuery.error });
      return;
    }

    const acquired = tryAcquireSlot(story, agent.agentId);
    if (typeof acquired === 'string') {
      response.status(429).json({ error: acquired });
      return;
    }

    const release = acquired;
    const abortController = new AbortController();
    response.on('close', () => {
      if (!response.writableFinished) {
        abortController.abort();
      }

      release();
    });
    response.on('finish', release);

    const storyRef: StoryRef = { story, folder: storyFolder };
    const isDefaultCursor = waitQuery.afterItemId === undefined;
    const afterItemId = waitQuery.afterItemId ?? deps.store.readLastReturnedItemId(story, agent.agentId);
    const heldSince = performance.now();
    response.locals.longPollHeldSince = heldSince;
    const subscription = deps.store.subscribeRecipient(story, agent.agentId);
    try {
      const deadline = heldSince + waitQuery.waitSeconds * 1000;
      let selection = await selectAgentInbox(storyRef, agent.agentId, afterItemId, isDefaultCursor);
      while (selection.items.length === 0 && selection.waitOutcomes.length === 0 && !abortController.signal.aborted) {
        const remainingMilliseconds = deadline - performance.now();
        if (remainingMilliseconds <= 0) {
          break;
        }

        const outcome = await subscription.wait(remainingMilliseconds, abortController.signal);
        if (outcome === 'woken') {
          selection = await selectAgentInbox(storyRef, agent.agentId, afterItemId, isDefaultCursor);
        }
      }

      const heldMilliseconds = Math.round(performance.now() - heldSince);
      response.locals.longPollHeldMilliseconds = heldMilliseconds;
      if (abortController.signal.aborted) {
        return;
      }

      response.json({
        items: selection.items,
        waitOutcomes: selection.waitOutcomes,
        activeWaits: selection.activeWaits,
        afterItemId: afterItemId ?? null,
        heldMilliseconds,
        waitSeconds: waitQuery.waitSeconds,
      });
    } finally {
      subscription.close();
      release();
    }
  };
}

export function registerAgentTools(server: McpServer, deps: AgentMcpDeps, context: McpCallContext = {}): void {
  async function callAgentTool(toolName: string, token: string, loggedInputs: Record<string, unknown>, work: (agent: AgentIdentity, storyRef: StoryRef) => Promise<unknown>) {
    // An agy agent (C4) is known by its token like a claude agent; its agy conversation id rides along in the
    // logged inputs so a reviewer can tie the agentId to the conversation the agy run result names.
    if (context.caller !== undefined) {
      loggedInputs.callerTool = context.caller.tool;
      loggedInputs.callerConversationId = context.caller.conversationId;
    }

    return await runTool(toolName, loggedInputs, async () => {
      const liveness = await findLiveAgent(deps.store, token, deps.readStatuses);
      if (!liveness.isLive) {
        const reason = `Refused: ${liveness.reason}.`;
        await logRefusal(deps, toolName, undefined, undefined, reason);
        throw new CommsRefusedError(reason);
      }

      const agent = liveness.agent;
      loggedInputs.agentId = agent.agentId;
      loggedInputs.story = agent.story;
      if (context.caller !== undefined) {
        diagnostics.log('agy_agent_tool_call', { toolName, agentId: agent.agentId, story: agent.story, role: agent.role, conversationId: context.caller.conversationId, meaning: 'an agy run used its token on the agent tools (C4); conversationId is the agy conversation of that run' });
      }

      const storyRef = { story: agent.story, folder: await deps.readStoryFolder(agent.story) };
      try {
        return await work(agent, storyRef);
      } catch (error) {
        if (error instanceof CommsRefusedError) {
          await logRefusal(deps, toolName, agent.story, agent.agentId, error.message);
        }

        throw error;
      }
    });
  }

  server.registerTool(
    'report_progress',
    {
      description: 'run-story agents: sets the one-line progress shown as your summary in agent_status and on the panel. At most 200 characters; a second report within 15 seconds is dropped and counted.',
      inputSchema: {
        token: z.string().describe('Token from your brief'),
        text: z.string().describe('One line saying what you are doing now, at most 200 characters'),
      },
    },
    ({ token, text }) =>
      callAgentTool('report_progress', token, { textLength: text.length }, async (agent, storyRef) => {
        const result = await deps.store.saveProgress(agent.story, agent.agentId, text);
        if (result.isKept) {
          await deps.logStoryEvent(storyRef.story, 'progress', { agentId: agent.agentId, text });
          const blockerKey = `${agent.story}|${agent.agentId}`;
          if (isBlockerText(text)) {
            const previous = lastBlockerByAgentId.get(blockerKey);
            if (previous?.text !== text) {
              lastBlockerByAgentId.delete(blockerKey);
              if (lastBlockerByAgentId.size >= maxLastBlockerEntries) {
                const oldestKey = lastBlockerByAgentId.keys().next().value;
                if (oldestKey !== undefined) {
                  lastBlockerByAgentId.delete(oldestKey);
                }
              }

              lastBlockerByAgentId.set(blockerKey, { text, seenAt: Date.now() });
              await deps.onEscalation?.({
                kind: blockerEscalationKind,
                story: agent.story,
                fromAgentId: agent.agentId,
                targetAgentId: orchestratorName,
                reason: `Agent ${agent.label} reported a blocker in story ${agent.story}`,
                untrustedPeerExcerpt: text,
              });
            }
          } else {
            lastBlockerByAgentId.delete(blockerKey);
          }
        }

        return result;
      }),
  );

  server.registerTool(
    sendMessageToolName,
    {
      description: 'run-story agents: sends a message to another allowed agent of your story or to the orchestrator. Enforces the typed peer routing matrix, read-only plan.md contracts, and a 2-hop peer exchange cap before escalating. At most 4,096 bytes.',
      inputSchema: {
        token: z.string().describe(tokenDescription),
        to: z.string().describe('agentId or label of the recipient, or "orchestrator"'),
        text: z.string().describe('Message text, at most 4,096 bytes'),
        threadId: z.string().regex(threadIdPattern, 'threadId must be 1 to 64 characters starting with alphanumeric and containing only letters, digits, ".", "_", or "-"').optional().describe('Optional thread id for hop tracking'),
      },
    },
    ({ token, to, text, threadId }) =>
      callAgentTool(sendMessageToolName, token, { to, textLength: text.length, ...(threadId === undefined ? {} : { threadId }) }, async (agent, storyRef) => {
        const recipient = await resolveRecipient(deps, agent.story, to);
        if (recipient !== orchestratorName) {
          const storyAgents = await deps.store.listAgents(agent.story);
          const recipientAgent = storyAgents.find(candidate => candidate.agentId === recipient) as AgentIdentity;
          const liveAgentIds = new Set<string>();
          for (const candidate of storyAgents) {
            if ((await checkLiveness(deps.store, candidate, deps.readStatuses, Date.now())).isLive) {
              liveAgentIds.add(candidate.agentId);
            }
          }

          const route = checkPeerRoute(agent, recipientAgent, storyAgents, liveAgentIds);
          if (!route.isAllowed) {
            throw new CommsRefusedError(route.reason);
          }
        }

        const result = await deps.store.sendPeerMessage(storyRef, { from: agent.agentId, to: recipient, text, threadId });
        if (result.status === escalatedStatus) {
          await deps.logStoryEvent(agent.story, peerHopEscalatedEvent, {
            from: agent.agentId,
            to: recipient,
            threadKey: result.threadKey,
            usedHops: result.usedHops,
            escalationItemId: result.escalationItemId,
            untrustedPeerExcerpt: result.untrustedPeerExcerpt,
          });
          throw new CommsRefusedError(result.reason);
        }

        await deps.logStoryEvent(agent.story, result.isDuplicate ? 'agent_message_duplicate' : 'agent_message', {
          itemId: result.item.id,
          from: agent.agentId,
          to: recipient,
          text,
          ...(result.hop === undefined ? {} : { hop: result.hop, threadId: result.threadKey }),
        });
        if (recipient === orchestratorName && !result.isDuplicate) {
          if (isBlockerText(text)) {
            await deps.onEscalation?.({
              kind: blockerEscalationKind,
              story: agent.story,
              fromAgentId: agent.agentId,
              targetAgentId: orchestratorName,
              reason: `Agent ${agent.label} reported a blocker in story ${agent.story}`,
              untrustedPeerExcerpt: text,
            });
          } else if (isQuestionText(text)) {
            await deps.onEscalation?.({
              kind: questionEscalationKind,
              story: agent.story,
              fromAgentId: agent.agentId,
              targetAgentId: orchestratorName,
              reason: `Agent ${agent.label} asked a question in story ${agent.story}`,
              untrustedPeerExcerpt: text,
            });
          }
        }
        return {
          id: result.item.id,
          isDuplicate: result.isDuplicate,
          ...(result.hop === undefined ? {} : { hop: result.hop, threadId: result.threadKey }),
        };
      }),
  );

  server.registerTool(
    registerWaitToolName,
    {
      description: 'run-story agents: registers a non-blocking waiting-on dependency edge (alias: wait_for_dependency), runs immediate full-graph cycle/deadlock and dead-target checks, and returns in under 1 second. Use scripts/wait-peer-reply.ts to wait on GET /api/stories/:story/agent-inbox.',
      inputSchema: {
        token: z.string().describe(tokenDescription),
        to: z.string().describe('agentId or label of the target agent to wait on'),
        topic: z.string().min(1).max(200).describe('Short topic describing what you are waiting for'),
        timeoutMs: z.number().int().min(1000).max(600_000).optional().describe('Expected wait timeout in milliseconds (default 60000)'),
      },
    },
    ({ token, to, topic, timeoutMs }) =>
      callAgentTool(registerWaitToolName, token, { to, topic, timeoutMs: timeoutMs ?? defaultWaitTimeoutMilliseconds }, async (agent, storyRef) => {
        const target = await resolveWaitTarget(deps, agent.story, to);
        if (target.agent.agentId === agent.agentId) {
          throw new CommsRefusedError(`Refused: agent "${agent.agentId}" cannot wait on itself.`);
        }

        const storyAgents = await deps.store.listAgents(agent.story);
        const liveAgentIds = new Set<string>();
        for (const candidate of storyAgents) {
          if ((await checkLiveness(deps.store, candidate, deps.readStatuses, Date.now())).isLive) {
            liveAgentIds.add(candidate.agentId);
          }
        }

        const route = checkPeerRoute(agent, target.agent, storyAgents, liveAgentIds, { isTargetEnded: !target.isLive });
        if (!route.isAllowed) {
          throw new CommsRefusedError(route.reason);
        }

        const result = await deps.store.registerWait(storyRef, {
          from: agent.agentId,
          to: target.agent.agentId,
          topic,
          timeoutMs: timeoutMs ?? defaultWaitTimeoutMilliseconds,
          isTargetLive: async agentId => {
            const candidate = (await deps.store.listAgents(agent.story)).find(entry => entry.agentId === agentId);
            if (candidate === undefined) {
              return false;
            }

            return (await checkLiveness(deps.store, candidate, deps.readStatuses, Date.now())).isLive;
          },
        });
        if (result.status === deadlockStatus) {
          await deps.logStoryEvent(agent.story, waitDeadlockKind, { waitId: result.waitId, from: agent.agentId, to: result.to, topic, cycle: result.cycle, affectedWaitIds: result.affectedWaitIds });
        } else if (result.status === targetEndedStatus) {
          await deps.logStoryEvent(agent.story, waitTargetEndedKind, { waitId: result.waitId, from: agent.agentId, to: result.to, topic, reason: result.reason });
        } else if (!result.isDuplicate) {
          await deps.logStoryEvent(agent.story, waitRegisteredKind, { waitId: result.waitId, from: agent.agentId, to: result.to, topic, timeoutMs: result.timeoutMs });
        }

        return result;
      }),
  );

  server.registerTool(
    clearWaitToolName,
    {
      description: 'run-story agents: clears an active waiting-on edge you previously registered.',
      inputSchema: {
        token: z.string().describe(tokenDescription),
        waitId: z.string().min(1).max(128).describe('waitId returned by register_wait'),
        reason: z.string().max(500).optional().describe('Optional short reason for clearing the wait'),
      },
    },
    ({ token, waitId, reason }) =>
      callAgentTool(clearWaitToolName, token, { waitId }, async (agent, storyRef) => {
        const result = await deps.store.clearWait(storyRef, { from: agent.agentId, waitId, reason: reason ?? defaultClearWaitReason });
        if (result.isCleared) {
          await deps.logStoryEvent(agent.story, waitClearedKind, { waitId, from: agent.agentId, reason: reason ?? defaultClearWaitReason });
        }

        return result;
      }),
  );

  server.registerTool(
    emitContractReadyToolName,
    {
      description: 'run-story agents: emits a typed contract_ready signal waking downstream waiters without consuming a peer exchange hop. Restricted to implementer or orchestrator; text at most 4,096 bytes.',
      inputSchema: {
        token: z.string().describe(tokenDescription),
        to: z.string().describe('agentId or label of the downstream waiter, or "orchestrator"'),
        contract: z.string().min(1).max(200).describe('Contract identifier or name that is now ready'),
        topic: z.string().min(1).max(200).optional().describe('Optional wait topic to resolve'),
        slice: z.number().int().positive().optional().describe('Optional slice number'),
        text: z.string().describe('Compact contract summary or file path, at most 4,096 bytes'),
      },
    },
    ({ token, to, contract, topic, slice, text }) =>
      callAgentTool(emitContractReadyToolName, token, { to, contract, ...(topic === undefined ? {} : { topic }), ...(slice === undefined ? {} : { slice }), textLength: text.length }, async (agent, storyRef) => {
        if (!canEmitContractReady(agent.role)) {
          throw new CommsRefusedError(`Refused: role "${agent.role}" cannot emit contract_ready. Only implementer or ${orchestratorName} may emit contract_ready.`);
        }

        const recipient = await resolveRecipient(deps, agent.story, to);
        const { item } = await deps.store.emitContractReady(storyRef, {
          from: agent.agentId,
          to: recipient,
          contract,
          topic,
          slice,
          text,
        });
        await deps.logStoryEvent(agent.story, contractReadyKind, { itemId: item.id, from: agent.agentId, to: recipient, contract, topic, slice, text });
        return { id: item.id, to: recipient, contract, ...(topic === undefined ? {} : { topic }), ...(slice === undefined ? {} : { slice }) };
      }),
  );

  server.registerTool(
    'read_messages',
    {
      description: 'run-story agents: returns the messages and request answers sent to you that you have not read yet. Each is returned once.',
      inputSchema: {
        token: z.string().describe('Token from your brief'),
      },
    },
    ({ token }) =>
      callAgentTool('read_messages', token, {}, async (agent, storyRef) => {
        const messages = await deps.store.readUnread(storyRef, agent.agentId);
        context.batchItemIds = messages.map(message => message.id);
        return { messages };
      }),
  );

  server.registerTool(
    'list_agents',
    {
      description: 'run-story agents: lists the agents of your story with agentId, label, role and state (running or ended).',
      inputSchema: {
        token: z.string().describe('Token from your brief'),
      },
    },
    ({ token }) =>
      callAgentTool('list_agents', token, {}, async agent => {
        const agents = [];
        for (const other of await deps.store.listAgents(agent.story)) {
          const liveness = await checkLiveness(deps.store, other, deps.readStatuses, Date.now());
          agents.push({
            agentId: other.agentId,
            label: other.label,
            role: other.role,
            state: liveness.isLive ? 'running' : 'ended',
            ...(other.slice === undefined ? {} : { slice: other.slice }),
            ...(other.ownerAgentId === undefined ? {} : { ownerAgentId: other.ownerAgentId }),
          });
        }

        return { agents };
      }),
  );

  server.registerTool(
    'request_access',
    {
      description: 'run-story agents: asks for access you do not have. AiHub routes the request; a story rule the user set can grant or refuse it at once; read the answer with read_messages. At most 5 requests may wait at once.',
      inputSchema: {
        token: z.string().describe('Token from your brief'),
        kind: z.enum(['read-file', 'other']).describe('read-file goes to the orchestrator, other goes to the user'),
        what: z.string().describe('What you need, for example the path to read'),
        why: z.string().describe('Why you need it'),
        risk: z.string().describe('What could go wrong if it is granted'),
      },
    },
    ({ token, kind, what, why, risk }) =>
      callAgentTool('request_access', token, { kind, textLength: what.length + why.length + risk.length }, async (agent, storyRef) => {
        const text = `what: ${what}\nwhy: ${why}\nrisk: ${risk}`;
        const target = computeTarget(kind, what, storyRef.folder);
        const { item } = await deps.store.appendItem(storyRef, { kind: 'access_request', from: agent.agentId, requestKind: kind, text, target });
        await deps.logStoryEvent(agent.story, 'access_request', { requestId: item.id, from: agent.agentId, requestKind: kind, target, text });
        if (kind === 'other') {
          await deps.onEscalation?.({
            kind: questionEscalationKind,
            story: agent.story,
            fromAgentId: agent.agentId,
            targetAgentId: panelName,
            reason: `Access request (${kind}) awaiting approval in story ${agent.story} (requestId ${item.id})`,
            untrustedPeerExcerpt: text,
          });
        }
        let autoDecision: AutoDecision | undefined;
        try {
          autoDecision = await deps.applyStoryRules?.(storyRef, item);
        } catch (error) {
          if (!(error instanceof CommsRefusedError)) {
            throw error;
          }

          diagnostics.log('story_rule_skipped', { requestId: item.id, story: agent.story, requestKind: kind, target, step: 'intake', reason: error.message });
        }

        return { requestId: item.id, routedTo: routeRequest(kind), ...(autoDecision === undefined ? {} : { autoDecision }) };
      }),
  );
}

export function createAgentMcpServer(deps: AgentMcpDeps, context: McpCallContext = {}): McpServer {
  const server = new McpServer({ name: 'aihub-agent', version: '0.1.0' }, { instructions: agentServerInstructions });
  registerAgentTools(server, deps, context);
  return server;
}
