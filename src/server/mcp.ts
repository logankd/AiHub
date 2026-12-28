import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { bootReady, launchAgent, listAgentStatuses } from './agents.ts';
import { launchModes, toolNames } from './agentProfiles.ts';
import * as config from './config.ts';
import * as diagnostics from './diagnostics.ts';
import { completedEscalationKind, createForemanLogStore, gateEscalationKind, questionEscalationKind } from './foremanLog.ts';
import { buildClaudeStartArgs, createSessionInboxHandler, registerForemanTools } from './foremanTools.ts';
import type { ForemanLaunchInput, ForemanLaunchResult } from './foremanTools.ts';
import { handoff, handoffPurposes, isHandoffInFlight } from './handoff.ts';
import * as hostedChats from './hostedChats.ts';
import { CommsRefusedError, applyProgressSummaries, orchestratorName, panelName, waitTargetEndedKind } from './agentComms.ts';
import type { StoryRef } from './agentComms.ts';
import { createFileStore } from './agentCommsFile.ts';
import { checkLiveness, linkAgent, registerAgent } from './agentIdentity.ts';
import { agentToolNames, createAgentInboxHandler, createAgentMcpServer, createCachedStatusReader, logRefusal, registerAgentTools, resolveRecipient } from './mcpAgent.ts';
import type { AgentMcpDeps } from './mcpAgent.ts';
import { agyRootConversationMetaKey, readMcpCaller, runTool } from './mcpTool.ts';
import type { McpCallContext, McpCaller } from './mcpTool.ts';
import { eventKinds, logRunEvent } from './runLog.ts';
import { agySource, listAgySessionsShared, readAgyTurnState } from './sources/agySource.ts';
import { claudeSource, listSessionsShared, readLastAssistantText } from './sources/claudeSource.ts';
import type { SessionSummary } from './sources/sessionSource.ts';
import { isStoryId, listStories } from './stories.ts';
import { applyStoryRules, createRuleStore } from './storyRules.ts';
import type { RuleDeps } from './storyRules.ts';
import * as terminals from './terminals.ts';

const serverVersion = '0.1.0';
const startedAt = new Date().toISOString();
const port = Number(process.env.AIHUB_PORT ?? 4317);
const serverInstructions = 'Only for /run-story. These tools let the run-story orchestrator log run events, check that AiHub is up and read the state of the agents of a story and exchange messages and access requests with them. The Foreman tools (claim_foreman, release_foreman, list_sessions, start_session, send_to_session, read_session_summary, stop_session, read_foreman_inbox, read_session_inbox, answer_foreman_escalation) are desk-only on /mcp. The agent tools (report_progress, send_message, read_messages, list_agents, request_access, register_wait, clear_wait, emit_contract_ready) are for run-story agents that hold a token in their brief. Do not call them for any other task.';
const storyIdError = 'must match ^[a-z0-9][a-z0-9-]{0,63}$';

let webStatus: { mode: string; indexEtag: string | null } = { mode: 'unknown', indexEtag: null };

export function setWebStatus(status: { mode: string; indexEtag: string | null }): void {
  webStatus = status;
}

export function readAiHubStatus() {
  return { isUp: true, version: serverVersion, port, startedAt, web: webStatus };
}

// A claude chat learns its own session id from CLAUDE_CODE_SESSION_ID (scripts/session-id.ts --self); an agy chat
// has no such variable, so aihub_status hands it the id AiHub read from the call's _meta.
function describeCaller(caller: McpCaller | undefined): { caller?: { tool: McpCaller['tool']; sessionId: string } } {
  return caller === undefined ? {} : { caller: { tool: caller.tool, sessionId: caller.conversationId } };
}

async function readDoneStoryIds(): Promise<Set<string>> {
  return new Set((await listStories()).filter(storyState => storyState.isDone).map(storyState => storyState.id));
}

const dataFolder = join(import.meta.dirname, '..', '..', 'data');
const activeHandoffStories = new Set<string>();

export const foremanLogStore = createForemanLogStore({ dataFolder, port });
export const agentCommsStore = createFileStore({
  dataFolder,
  port,
  readDoneStoryIds,
  onEscalation: async escalation => {
    await foremanLogStore.postEscalation(escalation);
  },
});
export const storyRuleStore = createRuleStore({ dataFolder, port, readDoneStoryIds });
export const handleSessionInbox = createSessionInboxHandler({ foremanLog: foremanLogStore });

const ruleDeps: RuleDeps = {
  store: agentCommsStore,
  rules: storyRuleStore,
  logRunEvent: (storyRef, kind, fields) => logRunEvent(storyRef.folder, storyRef.story, 'aihub', kind, fields).then(() => undefined),
};

async function readStoryState(story: string) {
  const storyState = (await listStories()).find(candidate => candidate.id === story);
  if (storyState === undefined) {
    throw new Error(`No story "${story}" with a Session: line in state.md under a configured story root`);
  }

  return storyState;
}

async function readStoryFolder(story: string): Promise<string> {
  const storyState = await readStoryState(story);
  return join(storyState.root, storyState.id);
}

async function logStoryEvent(story: string, kind: string, fields: Record<string, unknown>): Promise<void> {
  await logRunEvent(await readStoryFolder(story), story, 'aihub', kind, fields);
}

const agentMcpDeps: AgentMcpDeps = {
  store: agentCommsStore,
  readStatuses: createCachedStatusReader(story => listAgentStatuses(story)),
  readStoryFolder,
  logStoryEvent,
  applyStoryRules: (storyRef, item) => applyStoryRules(ruleDeps, storyRef, item.id, 'intake'),
  onEscalation: async escalation => {
    await foremanLogStore.postEscalation(escalation);
  },
};

export function resolveLiveAgent(story: string, agentId: string): Promise<string> {
  return resolveRecipient(agentMcpDeps, story, agentId);
}

export const handleAgentInbox = createAgentInboxHandler({
  store: agentCommsStore,
  readStatuses: agentMcpDeps.readStatuses,
  resolveStoryFolder: async story => {
    const storyState = (await listStories()).find(candidate => candidate.id === story);
    return storyState === undefined ? undefined : join(storyState.root, storyState.id);
  },
});

export async function reconcileForemanLease(claudeSessions: SessionSummary[]): Promise<void> {
  const snapshot = await foremanLogStore.readSnapshot();
  if (snapshot.activeForeman !== undefined) {
    const liveTerminalPids = new Set(terminals.list().map(terminal => terminal.pid));
    if (snapshot.activeForeman.pid === undefined || !liveTerminalPids.has(snapshot.activeForeman.pid)) {
      const liveSessionIds = new Set(claudeSessions.map(session => session.sessionId));
      if (!liveSessionIds.has(snapshot.activeForeman.sessionId)) {
        for (const agySession of await listAgySessionsShared()) {
          liveSessionIds.add(agySession.sessionId);
        }
      }

      await foremanLogStore.reconcileOwner(liveSessionIds, liveTerminalPids);
    }
  }

  await foremanLogStore.evictEndedSessionInboxes();
}

async function listAllLiveSessions(): Promise<SessionSummary[]> {
  const [claudeSessions, agySessions] = await Promise.all([listSessionsShared(), listAgySessionsShared()]);
  return [...claudeSessions, ...agySessions];
}

async function readSessionSnippet(session: SessionSummary): Promise<string | undefined> {
  if (session.tool === 'agy') {
    const turn = await readAgyTurnState(session.sessionId);
    return turn.lastAssistantText;
  }

  return await readLastAssistantText(session.sessionId);
}

async function launchForemanSession(input: ForemanLaunchInput): Promise<ForemanLaunchResult> {
  const launchOptions = { ...hostedChats.launchOptions(), parentSessionId: input.parentSessionId };
  if (input.tool === 'claude') {
    const sessionId = randomUUID();
    const claudeArgs = buildClaudeStartArgs(sessionId, input.prompt, input.model);
    const terminal = await terminals.launch(claudeSource.newChatCommand(claudeArgs), input.cwd, 'claude', launchOptions);
    await hostedChats.track(terminal, { sessionId, story: input.story, parentSessionId: input.parentSessionId, isForeman: false });
    terminals.requestFocus(terminal.pid);
    return { pid: terminal.pid, sessionId, tool: 'claude', cwd: input.cwd, ...(input.model === undefined ? {} : { model: input.model }), terminal };
  }

  const agyModelArgs = input.model === undefined ? [] : ['--model', input.model];
  const agyPromptArgs = input.prompt !== undefined && input.prompt !== '' ? ['-i', input.prompt] : [];
  const agyArgs = [...agyModelArgs, ...agyPromptArgs];
  const terminal = await terminals.launch(agySource.newChatCommand(agyArgs), input.cwd, 'agy', launchOptions);
  await hostedChats.track(terminal, { story: input.story, parentSessionId: input.parentSessionId, isForeman: false });
  terminals.requestFocus(terminal.pid);
  return { pid: terminal.pid, tool: 'agy', cwd: input.cwd, ...(input.model === undefined ? {} : { model: input.model }), terminal };
}

export async function reconcileStoryWaitEdges(storyRef: StoryRef): Promise<void> {
  const agents = await agentCommsStore.listAgents(storyRef.story);
  const agentsById = new Map(agents.map(agent => [agent.agentId, agent]));
  const outcomes = await agentCommsStore.reconcileWaitEdges(storyRef, async agentId => {
    const agent = agentsById.get(agentId);
    if (agent === undefined) {
      return false;
    }

    return (await checkLiveness(agentCommsStore, agent, agentMcpDeps.readStatuses, Date.now())).isLive;
  });
  for (const outcome of outcomes) {
    await logStoryEvent(storyRef.story, waitTargetEndedKind, {
      waitId: outcome.waitId,
      from: outcome.from,
      to: outcome.to,
      topic: outcome.topic,
      reason: outcome.reason,
    });
  }
}

export async function withProgressSummaries<TStatus extends { story: string; agentId: string; state: string; summary: string }>(statuses: TStatus[]): Promise<TStatus[]> {
  const summarizedByKey = new Map<string, TStatus>();
  for (const story of new Set(statuses.map(status => status.story))) {
    const storyStatuses = applyProgressSummaries(statuses.filter(status => status.story === story), await agentCommsStore.listAgents(story), await agentCommsStore.readProgress(story));
    for (const summarized of storyStatuses) {
      summarizedByKey.set(`${story}|${summarized.agentId}`, summarized);
    }
  }

  return statuses.map(status => summarizedByKey.get(`${status.story}|${status.agentId}`) as TStatus);
}

async function readOrchestratorStory(story: string, sessionId: string, action: string): Promise<StoryRef> {
  if (!isStoryId(story)) {
    throw new Error(`Story id "${story}" ${storyIdError}`);
  }

  const storyState = await readStoryState(story);
  if (sessionId !== storyState.session) {
    throw new Error(`Refused: session ${sessionId} is not the Session: line of state.md (${storyState.session}), so it cannot ${action} for story "${story}".`);
  }

  return { story, folder: join(storyState.root, storyState.id) };
}

async function applyRulesAfterEscalation(storyRef: StoryRef, requestId: string) {
  try {
    return await applyStoryRules(ruleDeps, storyRef, requestId, 'escalation');
  } catch (error) {
    if (!(error instanceof CommsRefusedError)) {
      throw error;
    }

    diagnostics.log('story_rule_skipped', { requestId, story: storyRef.story, step: 'escalation', reason: error.message });
    return undefined;
  }
}

function createMcpServer(context: McpCallContext = {}): McpServer {
  const server = new McpServer({ name: 'aihub', version: serverVersion }, { instructions: serverInstructions });

  server.registerTool(
    'aihub_status',
    { description: 'run-story only: reports that AiHub is up, with its version, port and start time. For an agy caller it also returns caller.sessionId, its own agy conversation id, to pass as sessionId to the other tools.' },
    () => runTool('aihub_status', { callerTool: context.caller?.tool }, async () => ({ ...readAiHubStatus(), ...describeCaller(context.caller) })),
  );

  server.registerTool(
    'log_event',
    {
      description: 'run-story only: appends one event to the story run log under the Run: id in state.md. Fails, writing nothing, when state.md has no Run: line.',
      inputSchema: {
        story: z.string().describe('Story id'),
        sessionId: z.string().describe('Session id of the calling orchestrator. Events are always logged under the Session: line of state.md; only that session may log run_ended'),
        kind: z.enum(eventKinds),
        text: z.string().describe('One line saying what happened'),
        details: z.record(z.string(), z.unknown()).optional().describe('Review detail: files, decision ids, paths, answers'),
      },
    },
    ({ story, sessionId, kind, text, details }) =>
      runTool('log_event', { story, sessionId, kind, textLength: text.length, detailKeys: Object.keys(details ?? {}) }, async () => {
        if (!isStoryId(story)) {
          throw new Error(`Story id "${story}" ${storyIdError}`);
        }

        const storyState = (await listStories()).find(candidate => candidate.id === story);
        if (storyState === undefined) {
          throw new Error(`No story "${story}" with a Session: line in state.md under a configured story root`);
        }

        // The event is always logged under the Session: line of state.md, never under the caller's id, so a
        // caller cannot write events as another session. A caller that is not the story's session may still log
        // progress (it is recorded as callerSessionId), but only the story's own session can end the run.
        const isStorySession = sessionId === storyState.session;
        if (!isStorySession && kind === 'run_ended') {
          diagnostics.warn('log_event_run_ended_refused', { story, callerSessionId: sessionId, storySessionId: storyState.session, reason: 'only the Session: line of state.md may log run_ended' });
          throw new Error(`Refused: session ${sessionId} is not the Session: line of state.md (${storyState.session}), so it cannot log run_ended for story "${story}".`);
        }

        const fields: Record<string, unknown> = { text, details };
        if (!isStorySession) {
          fields.callerSessionId = sessionId;
          diagnostics.warn('log_event_session_mismatch', { story, kind, callerSessionId: sessionId, storySessionId: storyState.session, action: 'logged under the state.md session, with the caller id kept as callerSessionId' });
        }

        const { runId, path } = await logRunEvent(join(storyState.root, storyState.id), story, 'orchestrator', kind, fields);
        if (isStorySession && kind === 'gate_asked') {
          await foremanLogStore.postEscalation({
            kind: gateEscalationKind,
            story,
            fromAgentId: sessionId,
            reason: `Gate asked in story ${story}`,
            untrustedPeerExcerpt: text,
          });
        } else if (isStorySession && kind === 'run_ended') {
          await foremanLogStore.postEscalation({
            kind: completedEscalationKind,
            story,
            fromAgentId: sessionId,
            reason: `Run ended for story ${story}`,
            untrustedPeerExcerpt: text,
          });
        }
        return { isLogged: true, runId, path, loggedSessionId: storyState.session, isCallerSessionMismatched: !isStorySession };
      }),
  );

  server.registerTool(
    'launch_agent',
    {
      description: 'run-story only: launches a headless or visible agent run (claude or agy) for a story and returns at once with its agent id and pid. Poll agent_status for the outcome.',
      inputSchema: {
        story: z.string().describe('Story id'),
        sessionId: z.string().describe('Session id of the calling orchestrator'),
        tool: z.enum(toolNames),
        role: z.string().describe('Role profile: reviewer, planner, challenger, security or scout'),
        cwd: z.string().describe('Working folder, under the parent of a configured story root'),
        argsFile: z.string().describe('File holding the prompt, under the parent of a configured story root'),
        outputPath: z.string().describe('Existing folder inside the story folder (<storyRoot>\\<story>\\) plus a file name ending in .md; no segment below the story folder may start with "." or contain ":", and the name may not be CLAUDE.md, CLAUDE.local.md or AGENTS.md'),
        mode: z.enum(launchModes),
        model: z.string().optional().describe('Model from the role allow-list; the default is the first'),
      },
    },
    ({ story, sessionId, tool, role, cwd, argsFile, outputPath, mode, model }) =>
      runTool('launch_agent', { story, sessionId, tool, role, cwd, argsFile, outputPath, mode, model }, () => launchAgent({ story, sessionId, tool, role, cwd, argsFile, outputPath, mode, model })),
  );

  server.registerTool(
    'agent_status',
    {
      description: 'run-story only: lists the agents of a story (subagents, hosted and headless runs) with state, one-line summary and seconds of silence.',
      inputSchema: {
        story: z.string().describe('Story id'),
        sessionId: z.string().optional().describe('Only the agents of this session'),
      },
    },
    ({ story, sessionId }) =>
      runTool('agent_status', { story, sessionId }, async () => {
        if (!isStoryId(story)) {
          throw new Error(`Story id "${story}" ${storyIdError}`);
        }

        return { agents: await withProgressSummaries(await listAgentStatuses(story, sessionId)) };
      }),
  );

  server.registerTool(
    'handoff',
    {
      description: 'run-story only: opens a fresh hosted claude chat for the story and returns at once. Refuses while a subagent or visible run of the session runs. Call it as the last call of the turn; a hosted old tab closes about 5 s after the new session starts.',
      inputSchema: {
        story: z.string().describe('Story id'),
        sessionId: z.string().describe('Session id (UUID) of the calling orchestrator'),
        cwd: z.string().describe('Working folder of the new chat, under the parent of a configured story root but not inside the story root itself'),
        purpose: z.enum(handoffPurposes).describe('resume opens /run-story <id>; wrap-up opens a plain chat seeded with a summary request'),
      },
    },
    ({ story, sessionId, cwd, purpose }) => runTool('handoff', { story, sessionId, cwd, purpose }, async () => {
      activeHandoffStories.add(story);
      try {
        return await handoff({ story, sessionId, cwd, purpose });
      } finally {
        activeHandoffStories.delete(story);
      }
    }),
  );

  server.registerTool(
    'register_agent',
    {
      description: 'run-story only: registers a run-story agent for a story before it is spawned and returns its agentId and token. Put both in the agent brief. Refuses a label that is already live in the story.',
      inputSchema: {
        story: z.string().describe('Story id'),
        sessionId: z.string().describe('Session id of the calling orchestrator; must be the Session: line of state.md'),
        role: z.string().describe('Role of the agent, for example implementer'),
        label: z.string().describe('Label of the agent; the Agent tool description of its spawn must equal it'),
        slice: z.number().int().positive().optional().describe('Optional slice number owned by this agent, used for peer routing'),
        ownerAgentId: z.string().min(1).max(128).optional().describe('Optional owning implementer agentId for slice-tester, verifier or test-updater'),
      },
    },
    ({ story, sessionId, role, label, slice, ownerAgentId }) =>
      runTool(
        'register_agent',
        { story, sessionId, role, label, ...(slice === undefined ? {} : { slice }), ...(ownerAgentId === undefined ? {} : { ownerAgentId }) },
        async () => {
          await readOrchestratorStory(story, sessionId, 'register agents');
          const registered = await registerAgent(agentCommsStore, { story, sessionId, kind: 'subagent', role, label }, story => listAgentStatuses(story));
          if (slice !== undefined || ownerAgentId !== undefined) {
            const identity = (await agentCommsStore.listAgents(story)).find(candidate => candidate.agentId === registered.agentId);
            if (identity !== undefined) {
              await agentCommsStore.registerAgent({
                ...identity,
                ...(slice === undefined ? {} : { slice }),
                ...(ownerAgentId === undefined ? {} : { ownerAgentId }),
              });
            }
          }

          await logStoryEvent(story, 'agent_registered', { agentId: registered.agentId, role, label, ...(slice === undefined ? {} : { slice }), ...(ownerAgentId === undefined ? {} : { ownerAgentId }) });
          return registered;
        },
        result => ({ agentId: (result as { agentId: string }).agentId, token: '<redacted>' }),
      ),
  );

  server.registerTool(
    'link_agent',
    {
      description: 'run-story only: links an agent registered with register_agent to the subagent id the Agent tool returned for its spawn. Call it right after every spawn. Refused when the subagent is not in the story session or is linked to another agent.',
      inputSchema: {
        story: z.string().describe('Story id'),
        sessionId: z.string().describe('Session id of the calling orchestrator; must be the Session: line of state.md'),
        agentId: z.string().describe('agentId returned by register_agent'),
        subagentId: z.string().describe('The subagent id the Agent tool returned, the same id agent_status rows carry'),
      },
    },
    ({ story, sessionId, agentId, subagentId }) =>
      runTool('link_agent', { story, sessionId, agentId, subagentId }, async () => {
        await readOrchestratorStory(story, sessionId, 'link agents');
        const linked = await linkAgent(agentCommsStore, { story, agentId, subagentId }, statusStory => listAgentStatuses(statusStory));
        await logStoryEvent(story, 'agent_linked', { agentId, subagentId });
        return linked;
      }),
  );

  registerAgentTools(server, agentMcpDeps, context);
  registerForemanTools(server, {
    foremanLog: foremanLogStore,
    readStoryRoots: async () => (await config.readConfig()).config.storyRoots,
    readDefaultChatTool: async () => config.readDefaultChatTool((await config.readConfig()).config),
    listStories: () => listStories(),
    listSessions: listAllLiveSessions,
    listHostedChats: () => hostedChats.listEntries(),
    listTerminals: () => terminals.list(),
    listAgentCommsRequests: storyRef => agentCommsStore.listRequests(storyRef),
    decideAgentCommsRequest: (storyRef, decision) => agentCommsStore.decideRequest(storyRef, decision),
    logStoryEvent,
    launchSession: launchForemanSession,
    readSessionSnippet,
    isHandoffInFlight: (story, pid) => isHandoffInFlight(story, pid) || (story !== undefined && activeHandoffStories.has(story)),
  });

  server.registerTool(
    'read_inbox',
    {
      description: 'run-story only: returns the messages and access requests sent to the orchestrator that you have not read yet. Each is returned once.',
      inputSchema: {
        story: z.string().describe('Story id'),
        sessionId: z.string().describe('Session id of the calling orchestrator; must be the Session: line of state.md'),
      },
    },
    ({ story, sessionId }) =>
      runTool('read_inbox', { story, sessionId }, async () => {
        const storyRef = await readOrchestratorStory(story, sessionId, 'read the inbox');
        const items = await agentCommsStore.readUnread(storyRef, orchestratorName);
        context.batchItemIds = items.map(item => item.id);
        return { items };
      }),
  );

  server.registerTool(
    'message_agent',
    {
      description: 'run-story only: sends a message to a live agent of the story, by agentId or label. At most 4,096 bytes.',
      inputSchema: {
        story: z.string().describe('Story id'),
        sessionId: z.string().describe('Session id of the calling orchestrator; must be the Session: line of state.md'),
        to: z.string().describe('agentId or label of the recipient'),
        text: z.string().describe('Message text, at most 4,096 bytes'),
      },
    },
    ({ story, sessionId, to, text }) =>
      runTool('message_agent', { story, sessionId, to, textLength: text.length }, async () => {
        const storyRef = await readOrchestratorStory(story, sessionId, 'message agents');
        try {
          const recipient = await resolveRecipient(agentMcpDeps, story, to);
          const { item, isDuplicate } = await agentCommsStore.appendItem(storyRef, { kind: 'message', from: orchestratorName, to: recipient, text });
          await logStoryEvent(story, isDuplicate ? 'agent_message_duplicate' : 'agent_message', { itemId: item.id, from: orchestratorName, to: recipient, text });
          return { id: item.id, isDuplicate };
        } catch (error) {
          if (error instanceof CommsRefusedError) {
            await logRefusal(agentMcpDeps, 'message_agent', story, orchestratorName, error.message);
          }

          throw error;
        }
      }),
  );

  server.registerTool(
    'answer_request',
    {
      description: 'run-story only: answers an access request once. granted on a kind other request is refused unless the panel approved it.',
      inputSchema: {
        story: z.string().describe('Story id'),
        sessionId: z.string().describe('Session id of the calling orchestrator; must be the Session: line of state.md'),
        requestId: z.string().describe('requestId from the access request'),
        outcome: z.enum(['granted', 'refused', 'escalated']),
        text: z.string().describe('Answer for the agent, or the reason for the panel when escalating'),
        stagedPath: z.string().optional().describe('Path of the staged copy when the grant is a copy'),
      },
    },
    ({ story, sessionId, requestId, outcome, text, stagedPath }) =>
      runTool('answer_request', { story, sessionId, requestId, outcome, textLength: text.length, stagedPath }, async () => {
        const storyRef = await readOrchestratorStory(story, sessionId, 'answer requests');
        try {
          const answer = await agentCommsStore.decideRequest(storyRef, { requestId, decider: 'orchestrator', outcome, text, stagedPath });
          await logStoryEvent(story, 'access_answer', { itemId: answer.id, requestId, from: answer.from, to: answer.to, outcome, text, stagedPath });
          if (outcome === 'escalated') {
            await foremanLogStore.postEscalation({
              kind: questionEscalationKind,
              story,
              fromAgentId: orchestratorName,
              targetAgentId: panelName,
              reason: `Escalated read-file request ${requestId} in story ${story}`,
              untrustedPeerExcerpt: text,
            });
          }
          const autoDecision = outcome === 'escalated' ? await applyRulesAfterEscalation(storyRef, requestId) : undefined;
          return { id: answer.id, ...(autoDecision === undefined ? {} : { autoDecision }) };
        } catch (error) {
          if (error instanceof CommsRefusedError) {
            await logRefusal(agentMcpDeps, 'answer_request', story, orchestratorName, error.message);
          }

          throw error;
        }
      }),
  );

  return server;
}

// How long a request may wait for the agent registry to load. A client that connects while AiHub is still
// booting gets a quick 503, which its reconnect logic retries, instead of a connection that hangs (D1, D2).
const bootWaitMilliseconds = 3000;
let isBooted = false;
void bootReady.then(() => {
  isBooted = true;
});

async function waitForBoot(): Promise<boolean> {
  if (isBooted) {
    return true;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<false>(resolve => {
    timer = setTimeout(() => resolve(false), bootWaitMilliseconds);
  });
  try {
    return await Promise.race([bootReady.then(() => true as const), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

const slowToolMilliseconds = 2000;

// One line per tools/call saying who called: an agy chat or agy run (root conversation id from _meta) or a
// caller that sent no id (Claude Code, which names its session through the sessionId argument instead).
function logMcpCaller(endpoint: string, toolName: string, caller: McpCaller | undefined, toolArguments: unknown): void {
  if (caller === undefined) {
    diagnostics.detail('mcp_caller_unnamed', { endpoint, toolName, meaning: `no ${agyRootConversationMetaKey} in _meta, so the caller is not agy (a claude chat or agent); it is known only by its sessionId argument or token` });
    return;
  }

  diagnostics.log('mcp_caller_identified', { endpoint, toolName, callerTool: caller.tool, conversationId: caller.conversationId, metaKey: agyRootConversationMetaKey, meaning: 'an agy conversation called this tool; its conversation id is its session id in AiHub (the hosted agy chat row, or the agy run result conversationId)' });
  const sessionIdArgument = typeof toolArguments === 'object' && toolArguments !== null ? (toolArguments as Record<string, unknown>).sessionId : undefined;
  if (typeof sessionIdArgument === 'string' && sessionIdArgument !== caller.conversationId) {
    diagnostics.warn('mcp_caller_session_mismatch', { endpoint, toolName, callerTool: caller.tool, conversationId: caller.conversationId, sessionIdArgument, action: 'the call goes on with the sessionId argument, as it does for claude callers; aihub_status returns the caller its own id (caller.sessionId)' });
  }
}

export function createPostHandler(createServer: (context: McpCallContext) => McpServer, allowedToolNames?: string[]) {
  return async function handlePost(request: Request, response: Response): Promise<void> {
    const startedMilliseconds = performance.now();
    if (!(await waitForBoot())) {
      const rpcId = typeof request.body === 'object' && request.body !== null && 'id' in request.body ? request.body.id : null;
      diagnostics.warn('mcp_refused_booting', { rpcMethod: request.body?.method, rpcId, waitedMilliseconds: Math.round(performance.now() - startedMilliseconds), bootWaitMilliseconds, action: 'answered 503 with Retry-After: 1 so the client retries instead of waiting on a booting server' });
      response
        .status(503)
        .set('Retry-After', '1')
        .json({ jsonrpc: '2.0', error: { code: -32000, message: 'AiHub is starting; retry in a second.' }, id: rpcId });
      return;
    }

    const rpcMethod = request.body?.method;
    const toolName = rpcMethod === 'tools/call' ? request.body.params?.name : undefined;
    const context: McpCallContext = { caller: readMcpCaller(request.body?.params) };
    if (toolName !== undefined) {
      logMcpCaller(request.path, toolName, context.caller, request.body.params?.arguments);
    }

    if (allowedToolNames !== undefined && toolName !== undefined) {
      const toolArguments = request.body.params?.arguments;
      const refusal = !allowedToolNames.includes(toolName) ? `Refused: ${toolName} is not an agent tool; orchestrator tools are called on /mcp.` : typeof toolArguments?.token !== 'string' ? `Refused: ${toolName} was called without a token.` : undefined;
      if (refusal !== undefined) {
        const argumentStory = toolArguments?.story;
        const knownStory = typeof argumentStory === 'string' && (await listStories()).some(candidate => candidate.id === argumentStory) ? argumentStory : undefined;
        await logRefusal(agentMcpDeps, toolName, knownStory, undefined, refusal);
      }
    }

    const server = createServer(context);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on('close', () => {
      const milliseconds = Math.round(performance.now() - startedMilliseconds);
      if (!response.writableFinished) {
        diagnostics.warn('mcp_request_closed_early', { rpcMethod, toolName, milliseconds, batchItemIds: context.batchItemIds, action: 'the client closed the connection before the answer was written; any batchItemIds were already marked read' });
      }

      if (toolName !== undefined && milliseconds > slowToolMilliseconds) {
        diagnostics.warn('mcp_tool_slow', { rpcMethod, toolName, milliseconds, slowToolMilliseconds });
      }

      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request, response, request.body);
  };
}

export const handlePost = createPostHandler(createMcpServer);
export const handleAgentPost = createPostHandler(context => createAgentMcpServer(agentMcpDeps, context), agentToolNames);

export function rejectMethod(_request: Request, response: Response): void {
  response
    .status(405)
    .set('Allow', 'POST')
    .json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. This MCP server is stateless; use POST.' }, id: null });
}
