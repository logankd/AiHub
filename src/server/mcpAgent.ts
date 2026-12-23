import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CommsRefusedError, orchestratorName, routeRequest } from './agentComms.ts';
import type { AgentCommsStore, AgentIdentity, CommsItem, StoryRef } from './agentComms.ts';
import { checkLiveness, findLiveAgent } from './agentIdentity.ts';
import type { ReadStatuses } from './agentIdentity.ts';
import * as diagnostics from './diagnostics.ts';
import { dropIdleEntries, idleCacheMilliseconds, registerIdleCachePruner } from './idleCaches.ts';
import { runTool } from './mcpTool.ts';
import type { McpCallContext } from './mcpTool.ts';
import { computeTarget } from './storyRules.ts';
import type { AutoDecision } from './storyRules.ts';

export interface AgentMcpDeps {
  store: AgentCommsStore;
  readStatuses: ReadStatuses;
  readStoryFolder: (story: string) => Promise<string>;
  logStoryEvent: (story: string, kind: string, fields: Record<string, unknown>) => Promise<void>;
  applyStoryRules?: (storyRef: StoryRef, item: CommsItem) => Promise<AutoDecision | undefined>;
}

export const agentToolNames = ['report_progress', 'send_message', 'read_messages', 'list_agents', 'request_access'];

const statusCacheMilliseconds = 5000;
const uncachedShareMilliseconds = 1000;
const agentServerInstructions = 'Only for run-story agents. Every tool takes the token from your brief. report_progress, send_message, read_messages, list_agents and request_access reach the other agents of your story and the orchestrator. Do not call them for any other task.';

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
        }

        return result;
      }),
  );

  server.registerTool(
    'send_message',
    {
      description: 'run-story agents: sends a message to another agent of your story or to the orchestrator. At most 4,096 bytes. Sending the same text to the same recipient twice within 60 seconds stores it once.',
      inputSchema: {
        token: z.string().describe('Token from your brief'),
        to: z.string().describe('agentId or label of the recipient, or "orchestrator"'),
        text: z.string().describe('Message text, at most 4,096 bytes'),
      },
    },
    ({ token, to, text }) =>
      callAgentTool('send_message', token, { to, textLength: text.length }, async (agent, storyRef) => {
        const recipient = await resolveRecipient(deps, agent.story, to);
        const { item, isDuplicate } = await deps.store.appendItem(storyRef, { kind: 'message', from: agent.agentId, to: recipient, text });
        await deps.logStoryEvent(agent.story, isDuplicate ? 'agent_message_duplicate' : 'agent_message', { itemId: item.id, from: agent.agentId, to: recipient, text });
        return { id: item.id, isDuplicate };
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
          agents.push({ agentId: other.agentId, label: other.label, role: other.role, state: liveness.isLive ? 'running' : 'ended' });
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
