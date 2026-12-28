import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { CommsRefusedError, maxTextBytes, orchestratorName, planDecision } from './agentComms.ts';
import type { CommsItem, Decision, DecisionOutcome, RequestView, StoryRef } from './agentComms.ts';
import { assertRealPathUnder, isUnder, toolNames } from './agentProfiles.ts';
import { findDeskRefusal } from './deskGate.ts';
import type { ForemanLogStore } from './foremanLog.ts';
import type { HostedChat } from './hostedChats.ts';
import { parseInboxWaitQuery } from './mcpAgent.ts';
import { runTool } from './mcpTool.ts';
import type { ProcessProbe } from './processes.ts';
import { maximumSeedCharacters } from './seededChat.ts';
import { resolveSessions } from './sessionResolve.ts';
import type { ResolvedSession } from './sessionResolve.ts';
import { sessionIdPattern } from './sources/claudeSource.ts';
import type { SessionSummary, ToolName } from './sources/sessionSource.ts';
import { isStoryId } from './stories.ts';
import type { StoryState } from './stories.ts';
import * as terminals from './terminals.ts';
import type { HostedTerminal, LiveProcessResult } from './terminals.ts';

const tokenDescription = 'Foreman token returned by claim_foreman';
const epochDescription = 'Exact active leaseEpoch returned by claim_foreman';
const storyIdError = 'must match ^[a-z0-9][a-z0-9-]{0,63}$';
const sessionIdError = 'must be a lowercase UUID';
const inboxItemIdPattern = /^[A-Za-z0-9-]{1,128}$/;
const positivePidPattern = /^\d{1,10}$/;
const instructionFileNames = ['claude.md', 'claude.local.md', 'agents.md'];
const maxSnippetCharacters = 400;
const maxTerminalTailCharacters = 2000;
const maxModelCharacters = 64;
const defaultTailLines = 15;
const maxTailLines = 40;
const maxSessionInboxGlobal = 50;
const maxSessionInboxPerSession = 2;
const answerOutcomeValues = ['granted', 'refused', 'escalated'] as const;
const deliveryModeValues = ['inbox', 'pty', 'auto'] as const;
const numericSessionError = 'sessionId must be a lowercase UUID';
const targetDescription = 'Target sessionId UUID, story id, or live session name';
const claimForemanToolName = 'claim_foreman';
const releaseForemanToolName = 'release_foreman';
const listSessionsToolName = 'list_sessions';
const startSessionToolName = 'start_session';
const sendToSessionToolName = 'send_to_session';
const readSessionSummaryToolName = 'read_session_summary';
const stopSessionToolName = 'stop_session';
const readForemanInboxToolName = 'read_foreman_inbox';
const readSessionInboxToolName = 'read_session_inbox';
const answerForemanEscalationToolName = 'answer_foreman_escalation';

export const foremanSessionModels: Record<ToolName, readonly string[]> = {
  claude: ['opus', 'sonnet', 'haiku'],
  agy: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low', 'gemini-3.8-flash-high', 'gemini-3.8-flash-low'],
};

const startSessionTools = [...toolNames, 'auto'] as const;

export interface ForemanLaunchInput {
  tool: ToolName;
  cwd: string;
  story?: string;
  prompt?: string;
  model?: string;
  parentSessionId: string;
}

export interface ForemanLaunchResult {
  pid: number;
  sessionId?: string;
  tool: ToolName;
  cwd: string;
  model?: string;
  terminal?: HostedTerminal;
}

interface ForemanToolDeps {
  foremanLog: ForemanLogStore;
  readStoryRoots: () => Promise<string[]>;
  readDefaultChatTool?: () => Promise<ToolName>;
  listStories: () => Promise<StoryState[]>;
  listSessions: () => Promise<SessionSummary[]>;
  listHostedChats: () => HostedChat[];
  listTerminals: () => HostedTerminal[];
  listAgentCommsRequests: (storyRef: StoryRef) => Promise<RequestView[]>;
  decideAgentCommsRequest: (storyRef: StoryRef, decision: Decision) => Promise<CommsItem>;
  logStoryEvent: (story: string, kind: string, fields: Record<string, unknown>) => Promise<void>;
  launchSession: (input: ForemanLaunchInput) => Promise<ForemanLaunchResult>;
  readSessionSnippet?: (session: SessionSummary) => Promise<string | undefined>;
  checkLiveProcess?: (pid: number) => Promise<LiveProcessResult>;
  sendGuardedInput?: typeof terminals.sendGuardedInput;
  sendSoftInterrupt?: typeof terminals.sendSoftInterrupt;
  killTerminal?: typeof terminals.killTerminalVerified;
  probeStartTime?: (pid: number) => Promise<ProcessProbe>;
  isHandoffInFlight?: (story: string | undefined, pid: number) => boolean;
  selfPid?: number;
}

function assertValidSessionId(sessionId: string): void {
  if (!sessionIdPattern.test(sessionId)) {
    throw new CommsRefusedError(`Refused: sessionId "${sessionId}" ${sessionIdError}.`);
  }
}

function assertValidAfterItemId(afterItemId: string | undefined): void {
  if (afterItemId !== undefined && !inboxItemIdPattern.test(afterItemId)) {
    throw new CommsRefusedError('Refused: afterItemId must be 1 to 128 letters, digits or hyphens.');
  }
}

async function resolveLaunchCwd(cwd: string, story: string | undefined, deps: ForemanToolDeps): Promise<string> {
  const configuredRoots = await deps.readStoryRoots();
  if (configuredRoots.length === 0) {
    throw new CommsRefusedError('Refused: no story roots are configured.');
  }

  let matchedStoryRoot: string | undefined;
  if (story !== undefined) {
    if (!isStoryId(story)) {
      throw new CommsRefusedError(`Refused: story "${story}" ${storyIdError}.`);
    }

    const storyState = (await deps.listStories()).find(candidate => candidate.id === story);
    if (storyState === undefined) {
      throw new CommsRefusedError(`Refused: no story "${story}" exists under a configured story root.`);
    }

    matchedStoryRoot = storyState.root;
  }

  const candidateRoots = matchedStoryRoot === undefined ? configuredRoots : [matchedStoryRoot];
  let realCwd: string | undefined;
  let lastError = '';
  for (const storyRoot of candidateRoots) {
    try {
      realCwd = await assertRealPathUnder(cwd, dirname(storyRoot), 'cwd');
      break;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  if (realCwd === undefined) {
    throw new CommsRefusedError(`Refused: ${lastError}`);
  }

  for (const storyRoot of configuredRoots) {
    let realStoryRoot: string;
    try {
      realStoryRoot = await realpath(storyRoot);
    } catch {
      continue;
    }

    if (isUnder(realCwd, realStoryRoot)) {
      throw new CommsRefusedError(`Refused: cwd "${cwd}" resolves inside story root ${realStoryRoot}. Use a repository folder beside the story root.`);
    }
  }

  if (instructionFileNames.includes(basename(cwd).toLowerCase()) || instructionFileNames.includes(basename(realCwd).toLowerCase())) {
    throw new CommsRefusedError(`Refused: cwd "${cwd}" names an agent instruction file.`);
  }

  const cwdStats = await stat(realCwd);
  if (!cwdStats.isDirectory()) {
    throw new CommsRefusedError(`Refused: cwd "${cwd}" is not a directory.`);
  }

  return realCwd;
}

function resolveTargetMatches(target: string, liveSessions: SessionSummary[], stories: StoryState[], hostedChats: HostedChat[]): ResolvedSession[] {
  if (sessionIdPattern.test(target)) {
    return resolveSessions({ kind: 'id', value: target }, liveSessions, stories, hostedChats);
  }

  if (isStoryId(target)) {
    const byStory = resolveSessions({ kind: 'story', value: target }, liveSessions, stories, hostedChats);
    if (byStory.length > 0) {
      return byStory;
    }
  }

  return resolveSessions({ kind: 'name', value: target }, liveSessions, stories, hostedChats);
}

function pickSingleTarget(target: string, matches: ResolvedSession[]): ResolvedSession {
  if (matches.length === 0) {
    throw new CommsRefusedError(`Refused: no session matched "${target}". Call list_sessions for active targets.`);
  }

  if (matches.length > 1) {
    throw new CommsRefusedError(`Refused: "${target}" matched ${matches.length} sessions (${matches.map(match => match.sessionId).join(', ')}). Specify an exact sessionId.`);
  }

  return matches[0];
}

function findTerminalForSession(match: ResolvedSession, hostedChats: HostedChat[], terminalList: HostedTerminal[]): HostedTerminal | undefined {
  if (match.pid !== undefined) {
    const direct = terminalList.find(terminal => terminal.pid === match.pid);
    if (direct !== undefined) {
      return direct;
    }
  }

  const hostedChat = hostedChats.find(entry => entry.sessionId === match.sessionId);
  if (hostedChat === undefined) {
    return undefined;
  }

  return terminalList.find(terminal => terminal.pid === hostedChat.pid);
}

function readBoundedTerminalTail(terminal: HostedTerminal | undefined, tailLines: number): string {
  if (terminal === undefined) {
    return '';
  }

  const cleaned = terminals.stripTerminalControlSequences(terminal.replay.slice(-(maxTerminalTailCharacters * 3)));
  if (cleaned === '') {
    return '';
  }

  const segments = terminal.replay.slice(-(maxTerminalTailCharacters * 3)).split(/\r?\n/);
  const tailText = segments
    .slice(-tailLines)
    .map(line => terminals.stripTerminalControlSequences(line))
    .filter(line => line !== '')
    .join('\n');
  return tailText.slice(-maxTerminalTailCharacters);
}

export function buildClaudeStartArgs(sessionId: string, prompt: string | undefined, model?: string): string[] {
  const modelArgs = model === undefined ? [] : ['--model', model];
  return prompt !== undefined && prompt !== ''
    ? [...modelArgs, '--session-id', sessionId, '--', prompt]
    : [...modelArgs, '--session-id', sessionId];
}

function countActiveChildSessionsByTool(
  hostedChats: HostedChat[],
  terminalList: HostedTerminal[],
  liveSessions: SessionSummary[],
  activeForemanSessionId: string | undefined,
): Record<ToolName, number> {
  const counts: Record<ToolName, number> = { claude: 0, agy: 0 };
  const terminalByPid = new Map(terminalList.map(terminal => [terminal.pid, terminal]));
  const liveTerminalPids = new Set(terminalList.map(terminal => terminal.pid));
  const liveSessionByPid = new Map(liveSessions.map(session => [session.pid, session]));
  const countedPids = new Set<number>();
  const foremanPids = new Set<number>();
  const activeForemanPid = activeForemanSessionId === undefined
    ? undefined
    : liveSessions.find(session => session.sessionId === activeForemanSessionId)?.pid;
  if (activeForemanPid !== undefined) {
    foremanPids.add(activeForemanPid);
  }

  for (const hostedChat of hostedChats) {
    const isForemanChat = hostedChat.isForeman === true
      || (activeForemanSessionId !== undefined && hostedChat.sessionId === activeForemanSessionId)
      || (activeForemanPid !== undefined && hostedChat.pid === activeForemanPid);
    if (isForemanChat) {
      foremanPids.add(hostedChat.pid);
      continue;
    }

    if (hostedChat.state !== 'live' || hostedChat.parentSessionId === undefined || !liveTerminalPids.has(hostedChat.pid)) {
      continue;
    }

    const matchedTerminal = terminalByPid.get(hostedChat.pid);
    if (matchedTerminal === undefined || matchedTerminal.kind === 'shell' || matchedTerminal.agentId !== undefined) {
      continue;
    }

    const resolvedTool = hostedChat.tool ?? matchedTerminal.kind;
    counts[resolvedTool] += 1;
    countedPids.add(hostedChat.pid);
  }

  for (const terminal of terminalList) {
    if (countedPids.has(terminal.pid) || foremanPids.has(terminal.pid)) {
      continue;
    }

    if (terminal.kind === 'shell' || terminal.agentId !== undefined || terminal.parentSessionId === undefined) {
      continue;
    }

    const matchedSession = liveSessionByPid.get(terminal.pid);
    if (activeForemanSessionId !== undefined && matchedSession?.sessionId === activeForemanSessionId) {
      continue;
    }

    counts[terminal.kind] += 1;
    countedPids.add(terminal.pid);
  }

  return counts;
}

function findForemanTool(
  hostedChats: HostedChat[],
  terminalList: HostedTerminal[],
  liveSessions: SessionSummary[],
  activeForemanSessionId: string | undefined,
): ToolName | undefined {
  if (activeForemanSessionId === undefined) {
    return undefined;
  }

  const liveForemanSession = liveSessions.find(session => session.sessionId === activeForemanSessionId);
  if (liveForemanSession !== undefined) {
    return liveForemanSession.tool;
  }

  const hostedForemanChat = hostedChats.find(entry => entry.sessionId === activeForemanSessionId);
  if (hostedForemanChat === undefined) {
    return undefined;
  }

  if (hostedForemanChat.tool !== undefined) {
    return hostedForemanChat.tool;
  }

  const foremanTerminal = terminalList.find(terminal => terminal.pid === hostedForemanChat.pid);
  if (foremanTerminal !== undefined && foremanTerminal.kind !== 'shell') {
    return foremanTerminal.kind;
  }

  return undefined;
}

export function chooseBalancedSessionTool(
  hostedChats: HostedChat[],
  terminalList: HostedTerminal[],
  liveSessions: SessionSummary[],
  activeForemanSessionId: string | undefined,
  defaultTool: ToolName,
  pendingCounts?: Record<ToolName, number>,
): ToolName {
  const counts = countActiveChildSessionsByTool(hostedChats, terminalList, liveSessions, activeForemanSessionId);
  const claudeCount = counts.claude + (pendingCounts?.claude ?? 0);
  const agyCount = counts.agy + (pendingCounts?.agy ?? 0);
  if (claudeCount < agyCount) {
    return 'claude';
  }

  if (agyCount < claudeCount) {
    return 'agy';
  }

  const foremanTool = findForemanTool(hostedChats, terminalList, liveSessions, activeForemanSessionId);
  if (foremanTool === 'claude') {
    return 'agy';
  }

  if (foremanTool === 'agy') {
    return 'claude';
  }

  return defaultTool;
}

function sanitizeModelText(model: string): string {
  return terminals.stripTerminalControlSequences(model.slice(0, maxModelCharacters));
}

export function validateSessionModel(tool: ToolName, model: string | undefined): void {
  if (model === undefined) {
    return;
  }

  const allowedModels = foremanSessionModels[tool];
  if (model.length > maxModelCharacters || !allowedModels.includes(model)) {
    throw new CommsRefusedError(`Refused: model "${sanitizeModelText(model)}" is not allowed for ${tool}; allowed: ${allowedModels.join(', ')}.`);
  }
}

function validatePrompt(tool: ToolName, prompt: string | undefined): void {
  if (prompt === undefined) {
    return;
  }

  if (prompt.includes('\u0000')) {
    throw new CommsRefusedError('Refused: prompt must not contain null bytes.');
  }

  if (prompt.length > maximumSeedCharacters) {
    throw new CommsRefusedError(`Refused: prompt has ${prompt.length} characters; limit is ${maximumSeedCharacters}.`);
  }

  const trimmedPrompt = prompt.trimStart();
  if (tool === 'claude' && trimmedPrompt.startsWith('-')) {
    throw new CommsRefusedError('Refused: claude prompt must not start with "-".');
  }

  if (tool === 'agy') {
    if (trimmedPrompt.startsWith('/')) {
      throw new CommsRefusedError('Refused: agy prompt must not start with "/".');
    }

    if (trimmedPrompt.startsWith('-')) {
      throw new CommsRefusedError('Refused: agy prompt must not start with "-".');
    }
  }
}

export function registerForemanTools(server: McpServer, deps: ForemanToolDeps): void {
  const sendGuarded = deps.sendGuardedInput ?? terminals.sendGuardedInput;
  const sendInterrupt = deps.sendSoftInterrupt ?? terminals.sendSoftInterrupt;
  const killManagedTerminal = deps.killTerminal ?? terminals.killTerminalVerified;
  const checkLiveProcess = deps.checkLiveProcess ?? terminals.isLiveChatProcess;
  const selfPid = deps.selfPid ?? process.pid;
  const pendingAutoCounts: Record<ToolName, number> = { claude: 0, agy: 0 };

  server.registerTool(
    claimForemanToolName,
    {
      description: 'run-story desk-only: claims the single active Foreman lease and returns a one-time foremanToken and monotonic leaseEpoch. Pass force: true to take over from an existing Foreman (revokes the old token and posts an audit notice).',
      inputSchema: {
        sessionId: z.string().describe('Session UUID claiming the Foreman lease'),
        force: z.boolean().optional().describe('Set true to take over an existing lease and revoke the previous token'),
      },
    },
    ({ sessionId, force }) =>
      runTool(
        claimForemanToolName,
        { sessionId, force: force === true },
        async () => {
          assertValidSessionId(sessionId);
          const hostedChat = deps.listHostedChats().find(entry => entry.sessionId === sessionId);
          const matchedTerminal = hostedChat === undefined ? undefined : deps.listTerminals().find(terminal => terminal.pid === hostedChat.pid);
          return await deps.foremanLog.claimForeman({
            sessionId,
            ...(matchedTerminal === undefined ? {} : { pid: matchedTerminal.pid }),
            force: force === true,
          });
        },
        result => ({ ...(result as Record<string, unknown>), foremanToken: '<redacted>' }),
      ),
  );

  server.registerTool(
    releaseForemanToolName,
    {
      description: 'run-story desk-only: releases the active Foreman lease using foremanToken and exact leaseEpoch.',
      inputSchema: {
        foremanToken: z.string().describe(tokenDescription),
        leaseEpoch: z.number().int().positive().describe(epochDescription),
      },
    },
    ({ foremanToken, leaseEpoch }) =>
      runTool(releaseForemanToolName, { leaseEpoch }, async () => await deps.foremanLog.releaseForeman({ foremanToken, leaseEpoch })),
  );

  server.registerTool(
    listSessionsToolName,
    {
      description: 'run-story desk-only: lists live sessions, hosted Foreman/child links, and the active Foreman epoch without exposing tokens.',
      inputSchema: {
        story: z.string().optional().describe('Optional story id filter'),
      },
    },
    ({ story }) =>
      runTool(listSessionsToolName, { ...(story === undefined ? {} : { story }) }, async () => {
        if (story !== undefined && !isStoryId(story)) {
          throw new CommsRefusedError(`Refused: story "${story}" ${storyIdError}.`);
        }

        const [liveSessions, stories, snapshot] = await Promise.all([
          deps.listSessions(),
          deps.listStories(),
          deps.foremanLog.readSnapshot(),
        ]);
        const hostedChats = deps.listHostedChats();
        const activeChildCounts = countActiveChildSessionsByTool(hostedChats, deps.listTerminals(), liveSessions, snapshot.activeForeman?.sessionId);
        const storyBySession = new Map(stories.map(candidate => [candidate.session, candidate]));
        const chatBySession = new Map(hostedChats.filter(entry => entry.sessionId !== undefined).map(entry => [entry.sessionId as string, entry]));
        const childLinkBySession = new Map(snapshot.childLinks.map(link => [link.childSessionId, link]));
        const sessions = liveSessions
          .map(session => {
            const chat = chatBySession.get(session.sessionId);
            const matchedStory = storyBySession.get(session.sessionId);
            const childLink = childLinkBySession.get(session.sessionId);
            const sessionStory = matchedStory?.id ?? chat?.story ?? childLink?.story;
            return {
              sessionId: session.sessionId,
              tool: session.tool,
              pid: session.pid,
              name: session.name,
              cwd: session.cwd,
              status: session.status,
              isHosted: chat !== undefined,
              isForeman: snapshot.activeForeman?.sessionId === session.sessionId || chat?.isForeman === true,
              parentSessionId: chat?.parentSessionId ?? childLink?.parentSessionId,
              story: sessionStory,
              phase: matchedStory?.phase,
            };
          })
          .filter(session => story === undefined || session.story === story);
        return { activeForeman: snapshot.activeForeman ?? null, leaseEpoch: snapshot.leaseEpoch, isReadFileDelegated: snapshot.isReadFileDelegated, activeChildCounts, sessions };
      }),
  );

  server.registerTool(
    startSessionToolName,
    {
      description: 'run-story desk-only: starts a hosted claude or agy child chat linked to the active Foreman. Supports tool: "auto" to balance active children across claude and agy, optional model allow-list selection, realpath cwd containment under dirname(storyRoot), rejects cwd inside storyRoot or instruction files, and caps prompts at 16,000 characters.',
      inputSchema: {
        foremanToken: z.string().describe(tokenDescription),
        leaseEpoch: z.number().int().positive().describe(epochDescription),
        tool: z.enum(startSessionTools).describe('Tool to launch: claude, agy, or auto'),
        cwd: z.string().describe('Absolute repository folder under dirname(storyRoot), outside storyRoot'),
        story: z.string().optional().describe('Optional story id to bind the child session to'),
        prompt: z.string().optional().describe('Optional initial prompt, at most 16,000 characters'),
        model: z.string().max(maxModelCharacters).optional().describe('Optional model from the resolved tool allow-list'),
      },
    },
    ({ foremanToken, leaseEpoch, tool, cwd, story, prompt, model }) =>
      runTool(
        startSessionToolName,
        {
          leaseEpoch,
          tool,
          cwd,
          ...(story === undefined ? {} : { story }),
          ...(model === undefined ? {} : { model: sanitizeModelText(model) }),
          promptLength: prompt?.length ?? 0,
        },
        async () => {
          const auth = { foremanToken, leaseEpoch };
          const initialActive = await deps.foremanLog.verifyAuth(auth);
          let resolvedTool: ToolName;
          if (tool === 'auto') {
            const [liveSessions, defaultTool] = await Promise.all([
              deps.listSessions(),
              deps.readDefaultChatTool === undefined ? Promise.resolve<ToolName>('claude') : deps.readDefaultChatTool(),
            ]);
            resolvedTool = chooseBalancedSessionTool(deps.listHostedChats(), deps.listTerminals(), liveSessions, initialActive.sessionId, defaultTool, pendingAutoCounts);
          } else {
            resolvedTool = tool;
          }

          validateSessionModel(resolvedTool, model);
          validatePrompt(resolvedTool, prompt);
          const isPendingAuto = tool === 'auto';
          if (isPendingAuto) {
            pendingAutoCounts[resolvedTool] += 1;
          }

          try {
            const realCwd = await resolveLaunchCwd(cwd, story, deps);
            const active = await deps.foremanLog.verifyAuth(auth);
            const launched = await deps.launchSession({
              tool: resolvedTool,
              cwd: realCwd,
              ...(story === undefined ? {} : { story }),
              ...(prompt === undefined ? {} : { prompt }),
              ...(model === undefined ? {} : { model }),
              parentSessionId: active.sessionId,
            });
            const childSessionId = launched.sessionId ?? `pending-pid-${launched.pid}`;
            try {
              await deps.foremanLog.linkChild({
                childSessionId,
                parentSessionId: active.sessionId,
                pid: launched.pid,
                tool: launched.tool,
                cwd: launched.cwd,
                ...(story === undefined ? {} : { story }),
              }, auth);
            } catch (error) {
              if (error instanceof CommsRefusedError) {
                const candidateTerminal = launched.terminal ?? deps.listTerminals().find(terminal => terminal.pid === launched.pid);
                const expectedTerminal = candidateTerminal !== undefined
                  && candidateTerminal.kind !== 'shell'
                  && candidateTerminal.pid !== selfPid
                  && candidateTerminal.parentSessionId === active.sessionId
                  ? candidateTerminal
                  : undefined;
                if (expectedTerminal === undefined) {
                  throw new CommsRefusedError(`${error.message} Orphaned child tab pid ${launched.pid} could not be stopped: no matching child terminal found.`);
                }

                const outcome = await killManagedTerminal(launched.pid, 'foreman start_session linkChild refused', 'user_close', {
                  expectedTerminal,
                  ...(deps.probeStartTime === undefined ? {} : { probeStartTime: deps.probeStartTime }),
                });
                if (!outcome.isKilled) {
                  throw new CommsRefusedError(`${error.message} Orphaned child tab pid ${launched.pid} could not be stopped: ${outcome.detail}`);
                }
              }

              throw error;
            }

            const resolvedModel = launched.model ?? model;
            return {
              pid: launched.pid,
              sessionId: launched.sessionId ?? null,
              tool: launched.tool,
              cwd: launched.cwd,
              ...(resolvedModel === undefined ? {} : { model: resolvedModel }),
              parentSessionId: active.sessionId,
            };
          } finally {
            if (isPendingAuto) {
              pendingAutoCounts[resolvedTool] -= 1;
            }
          }
        },
      ),
  );

  server.registerTool(
    sendToSessionToolName,
    {
      description: 'run-story desk-only: sends a message (<= 4,096 bytes) to another session. Defaults to mode "inbox" (guaranteed cross-session inbox waking wait-peer-reply.ts --session). Opt-in "pty" or "auto" uses guarded PTY injection.',
      inputSchema: {
        foremanToken: z.string().describe(tokenDescription),
        leaseEpoch: z.number().int().positive().describe(epochDescription),
        target: z.string().describe(targetDescription),
        text: z.string().describe('Message text, at most 4,096 bytes'),
        mode: z.enum(deliveryModeValues).optional().describe('Delivery mode: inbox (default), pty, or auto'),
        quietMs: z.number().int().min(0).max(60_000).optional().describe('Required quiet window in milliseconds for pty/auto mode'),
      },
    },
    ({ foremanToken, leaseEpoch, target, text, mode, quietMs }) =>
      runTool(sendToSessionToolName, { leaseEpoch, target, mode: mode ?? 'inbox', textLength: text.length }, async () => {
        const auth = { foremanToken, leaseEpoch };
        const active = await deps.foremanLog.verifyAuth(auth);
        const deliveryMode = mode ?? 'inbox';
        const byteLength = Buffer.byteLength(text, 'utf8');
        if (byteLength > maxTextBytes) {
          throw new CommsRefusedError(`Refused: message is ${byteLength} bytes; limit is ${maxTextBytes} bytes.`);
        }

        const [liveSessions, stories] = await Promise.all([deps.listSessions(), deps.listStories()]);
        const hostedChats = deps.listHostedChats();
        const matches = resolveTargetMatches(target, liveSessions, stories, hostedChats);

        if (deliveryMode === 'inbox') {
          let toSessionId: string;
          if (matches.length === 0 && sessionIdPattern.test(target)) {
            toSessionId = target;
          } else {
            toSessionId = pickSingleTarget(target, matches).sessionId;
          }

          const item = await deps.foremanLog.appendSessionMessage({ fromSessionId: active.sessionId, toSessionId, mode: 'inbox', text }, auth);
          return { deliveredVia: 'inbox', itemId: item.id, toSessionId };
        }

        const matched = pickSingleTarget(target, matches);
        const terminal = findTerminalForSession(matched, hostedChats, deps.listTerminals());
        if (terminal === undefined) {
          if (deliveryMode === 'pty') {
            throw new CommsRefusedError(`Refused: session "${matched.sessionId}" has no managed hosted chat terminal.`);
          }

          const item = await deps.foremanLog.appendSessionMessage({ fromSessionId: active.sessionId, toSessionId: matched.sessionId, mode: 'auto', text }, auth);
          return { deliveredVia: 'inbox', itemId: item.id, toSessionId: matched.sessionId, fallbackReason: 'no managed hosted chat terminal' };
        }

        await deps.foremanLog.verifyAuth(auth);
        const ptyResult = await sendGuarded(terminal.pid, text, {
          ...(quietMs === undefined ? {} : { quietMs }),
          sessionStatus: matched.status,
          checkLiveProcess,
          isHandoffInFlight: () => deps.isHandoffInFlight?.(matched.story, terminal.pid) ?? false,
        });
        if (ptyResult.isSent) {
          return { deliveredVia: 'pty', pid: terminal.pid, toSessionId: matched.sessionId, bytesWritten: ptyResult.bytesWritten };
        }

        if (deliveryMode === 'pty') {
          throw new CommsRefusedError(ptyResult.reason);
        }

        const item = await deps.foremanLog.appendSessionMessage({ fromSessionId: active.sessionId, toSessionId: matched.sessionId, mode: 'auto', text }, auth);
        return { deliveredVia: 'inbox', itemId: item.id, toSessionId: matched.sessionId, fallbackReason: ptyResult.reason };
      }),
  );

  server.registerTool(
    readSessionSummaryToolName,
    {
      description: 'run-story desk-only: returns a compact summary of a session (status, story phase/slice, bounded last turn snippet, and ANSI-stripped terminal tail).',
      inputSchema: {
        target: z.string().describe(targetDescription),
        tailLines: z.number().int().min(1).max(maxTailLines).optional().describe('Number of tail lines to include (default 15, max 40)'),
      },
    },
    ({ target, tailLines }) =>
      runTool(readSessionSummaryToolName, { target, tailLines: tailLines ?? defaultTailLines }, async () => {
        const [liveSessions, stories] = await Promise.all([deps.listSessions(), deps.listStories()]);
        const hostedChats = deps.listHostedChats();
        const matched = pickSingleTarget(target, resolveTargetMatches(target, liveSessions, stories, hostedChats));
        const liveSession = liveSessions.find(session => session.sessionId === matched.sessionId);
        const storyState = stories.find(candidate => candidate.id === matched.story);
        const terminal = findTerminalForSession(matched, hostedChats, deps.listTerminals());
        const rawSnippet = liveSession === undefined || deps.readSessionSnippet === undefined ? undefined : await deps.readSessionSnippet(liveSession);
        const lastTurnSnippet = rawSnippet === undefined ? '' : terminals.stripTerminalControlSequences(rawSnippet).slice(0, maxSnippetCharacters);
        const quietCheck = terminal === undefined ? undefined : terminals.isTerminalQuiet(terminal.pid, 0, { sessionStatus: matched.status });
        return {
          sessionId: matched.sessionId,
          tool: liveSession?.tool ?? null,
          pid: terminal?.pid ?? matched.pid ?? null,
          status: matched.status ?? (matched.isLive ? 'idle' : 'ended'),
          isQuiet: quietCheck?.isQuiet ?? false,
          story: storyState?.id ?? matched.story ?? null,
          phase: storyState?.phase ?? null,
          slice: storyState?.slice ?? null,
          lastTurnSnippet,
          terminalTail: readBoundedTerminalTail(terminal, tailLines ?? defaultTailLines),
        };
      }),
  );

  server.registerTool(
    stopSessionToolName,
    {
      description: 'run-story desk-only: stops a managed hosted chat tab. Defaults to soft Ctrl+C; requires force: true for taskkill /T /F. Refuses shell tabs, process.pid, and unmanaged PIDs.',
      inputSchema: {
        foremanToken: z.string().describe(tokenDescription),
        leaseEpoch: z.number().int().positive().describe(epochDescription),
        target: z.string().describe('Target sessionId UUID, story id, live session name, or managed chat PID'),
        force: z.boolean().optional().describe('Set true to force-kill the managed chat process tree'),
      },
    },
    ({ foremanToken, leaseEpoch, target, force }) =>
      runTool(stopSessionToolName, { leaseEpoch, target, force: force === true }, async () => {
        const auth = { foremanToken, leaseEpoch };
        await deps.foremanLog.verifyAuth(auth);
        const terminalList = deps.listTerminals();
        let terminal: HostedTerminal | undefined;
        if (positivePidPattern.test(target)) {
          const pid = Number(target);
          if (pid === selfPid) {
            throw new CommsRefusedError(`Refused: cannot stop AiHub itself (pid ${pid}).`);
          }

          terminal = terminalList.find(candidate => candidate.pid === pid);
          if (terminal === undefined) {
            throw new CommsRefusedError(`Refused: pid ${pid} is not a managed AiHub terminal.`);
          }
        } else {
          const [liveSessions, stories] = await Promise.all([deps.listSessions(), deps.listStories()]);
          const hostedChats = deps.listHostedChats();
          const matched = pickSingleTarget(target, resolveTargetMatches(target, liveSessions, stories, hostedChats));
          terminal = findTerminalForSession(matched, hostedChats, terminalList);
          if (terminal === undefined) {
            throw new CommsRefusedError(`Refused: session "${matched.sessionId}" has no managed hosted chat terminal.`);
          }
        }

        if (terminal.pid === selfPid) {
          throw new CommsRefusedError(`Refused: cannot stop AiHub itself (pid ${terminal.pid}).`);
        }

        if (terminal.kind === 'shell') {
          throw new CommsRefusedError(`Refused: terminal pid ${terminal.pid} is a shell tab, not a chat terminal.`);
        }

        if (force === true) {
          await deps.foremanLog.verifyAuth(auth);
          const outcome = await killManagedTerminal(terminal.pid, 'foreman stop_session force', 'user_close', {
            expectedTerminal: terminal,
            ...(deps.probeStartTime === undefined ? {} : { probeStartTime: deps.probeStartTime }),
          });
          if (outcome.isRefused) {
            throw new CommsRefusedError(outcome.detail);
          }

          return { pid: terminal.pid, method: 'taskkill', isStopped: outcome.isKilled };
        }

        await deps.foremanLog.verifyAuth(auth);
        const interrupted = await sendInterrupt(terminal.pid);
        if (!interrupted.isSent) {
          throw new CommsRefusedError(interrupted.reason ?? `Refused: failed to interrupt terminal pid ${terminal.pid}.`);
        }

        return { pid: terminal.pid, method: 'ctrl_c', isStopped: false };
      }),
  );

  server.registerTool(
    readForemanInboxToolName,
    {
      description: 'run-story desk-only: reads structured escalations queued for the active Foreman (requires foremanToken and exact leaseEpoch).',
      inputSchema: {
        foremanToken: z.string().describe(tokenDescription),
        leaseEpoch: z.number().int().positive().describe(epochDescription),
        afterItemId: z.string().optional().describe('Optional escalation item id cursor'),
      },
    },
    ({ foremanToken, leaseEpoch, afterItemId }) =>
      runTool(readForemanInboxToolName, { leaseEpoch, ...(afterItemId === undefined ? {} : { afterItemId }) }, async () => {
        await deps.foremanLog.verifyAuth({ foremanToken, leaseEpoch });
        assertValidAfterItemId(afterItemId);
        const items = await deps.foremanLog.peekEscalations(afterItemId);
        const isReadFileDelegated = await deps.foremanLog.isReadFileDelegated();
        return { items, leaseEpoch, isReadFileDelegated };
      }),
  );

  server.registerTool(
    readSessionInboxToolName,
    {
      description: 'run-story desk-only: reads cross-session messages queued for a session via send_to_session.',
      inputSchema: {
        sessionId: z.string().describe('Target session UUID'),
        afterItemId: z.string().optional().describe('Optional message item id cursor'),
      },
    },
    ({ sessionId, afterItemId }) =>
      runTool(readSessionInboxToolName, { sessionId, ...(afterItemId === undefined ? {} : { afterItemId }) }, async () => {
        assertValidSessionId(sessionId);
        assertValidAfterItemId(afterItemId);
        const items = await deps.foremanLog.peekSessionInbox(sessionId, afterItemId);
        return { sessionId, items };
      }),
  );

  server.registerTool(
    answerForemanEscalationToolName,
    {
      description: 'run-story desk-only: answers an access request escalated to the Foreman using orchestrator decision rules. Refuses done stories, approved/escalated outcomes, granting kind "other" without panel approval, and "read-file" requests unless desk delegation is enabled.',
      inputSchema: {
        foremanToken: z.string().describe(tokenDescription),
        leaseEpoch: z.number().int().positive().describe(epochDescription),
        story: z.string().describe('Story id'),
        requestId: z.string().describe('Access request id'),
        outcome: z.enum(answerOutcomeValues).describe('granted, refused, or escalated'),
        text: z.string().describe('Answer text'),
        stagedPath: z.string().optional().describe('Optional staged copy path'),
      },
    },
    ({ foremanToken, leaseEpoch, story, requestId, outcome, text, stagedPath }) =>
      runTool(answerForemanEscalationToolName, { leaseEpoch, story, requestId, outcome, textLength: text.length }, async () => {
        const auth = { foremanToken, leaseEpoch };
        await deps.foremanLog.verifyAuth(auth);
        if (!isStoryId(story)) {
          throw new CommsRefusedError(`Refused: story "${story}" ${storyIdError}.`);
        }

        const storyState = (await deps.listStories()).find(candidate => candidate.id === story);
        if (storyState === undefined) {
          throw new CommsRefusedError(`Refused: no story "${story}" exists under a configured story root.`);
        }

        const storyDoneRefusal = `Refused: story "${story}" is done and cannot receive Foreman escalation answers.`;
        if (storyState.isDone) {
          throw new CommsRefusedError(storyDoneRefusal);
        }

        const storyRef: StoryRef = { story, folder: join(storyState.root, storyState.id) };
        const requests = await deps.listAgentCommsRequests(storyRef);
        const targetRequest = requests.find(candidate => candidate.requestId === requestId);
        if (targetRequest === undefined) {
          throw new CommsRefusedError(`Refused: story "${story}" has no access request "${requestId}".`);
        }

        const readFileDelegationRefusal = `Refused: read-file request "${requestId}" requires desk-enabled isReadFileDelegated before Foreman may answer it.`;
        if (targetRequest.requestKind === 'read-file' && !(await deps.foremanLog.isReadFileDelegated())) {
          throw new CommsRefusedError(readFileDelegationRefusal);
        }

        planDecision(targetRequest, orchestratorName, outcome as DecisionOutcome);
        const latestStoryState = (await deps.listStories()).find(candidate => candidate.id === story);
        if (latestStoryState === undefined || latestStoryState.isDone) {
          throw new CommsRefusedError(storyDoneRefusal);
        }

        if (targetRequest.requestKind === 'read-file' && !(await deps.foremanLog.isReadFileDelegated())) {
          throw new CommsRefusedError(readFileDelegationRefusal);
        }

        await deps.foremanLog.verifyAuth(auth);
        const answer = await deps.decideAgentCommsRequest(storyRef, {
          requestId,
          decider: orchestratorName,
          outcome: outcome as DecisionOutcome,
          text,
          ...(stagedPath === undefined ? {} : { stagedPath }),
        });
        await deps.logStoryEvent(story, 'access_answer', { itemId: answer.id, requestId, from: answer.from, to: answer.to, outcome, text, stagedPath, via: 'foreman' });
        return { id: answer.id, story, requestId, outcome };
      }),
  );
}

export function createSessionInboxHandler(deps: { foremanLog: ForemanLogStore; isLocalRequest?: (request: Request) => boolean }) {
  let activeGlobalCount = 0;
  const activeCountBySession = new Map<string, number>();

  function tryAcquireSlot(sessionId: string): (() => void) | string {
    if (activeGlobalCount >= maxSessionInboxGlobal) {
      return `Too many concurrent session-inbox requests globally (limit ${maxSessionInboxGlobal}).`;
    }

    const sessionCount = activeCountBySession.get(sessionId) ?? 0;
    if (sessionCount >= maxSessionInboxPerSession) {
      return `Too many concurrent session-inbox requests for this session (limit ${maxSessionInboxPerSession}).`;
    }

    activeGlobalCount += 1;
    activeCountBySession.set(sessionId, sessionCount + 1);
    let isReleased = false;
    return () => {
      if (isReleased) {
        return;
      }

      isReleased = true;
      activeGlobalCount -= 1;
      const nextCount = (activeCountBySession.get(sessionId) ?? 1) - 1;
      if (nextCount <= 0) {
        activeCountBySession.delete(sessionId);
      } else {
        activeCountBySession.set(sessionId, nextCount);
      }
    };
  }

  return async function handleSessionInbox(request: Request, response: Response): Promise<void> {
    if ((deps.isLocalRequest !== undefined && !deps.isLocalRequest(request)) || findDeskRefusal(request) !== undefined) {
      response.status(403).json({ error: 'Forbidden' });
      return;
    }

    const sessionId = String(request.params.sessionId ?? '');
    if (!sessionIdPattern.test(sessionId)) {
      response.status(400).json({ error: numericSessionError });
      return;
    }

    const waitQuery = parseInboxWaitQuery(request.query as Record<string, unknown>);
    if ('error' in waitQuery) {
      response.status(400).json({ error: waitQuery.error });
      return;
    }

    const acquired = tryAcquireSlot(sessionId);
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

    const heldSince = performance.now();
    response.locals.longPollHeldSince = heldSince;
    const subscription = deps.foremanLog.subscribeSessionInbox(sessionId);
    try {
      const deadline = heldSince + waitQuery.waitSeconds * 1000;
      let items = await deps.foremanLog.peekSessionInbox(sessionId, waitQuery.afterItemId);
      while (items.length === 0 && !abortController.signal.aborted) {
        const remainingMilliseconds = deadline - performance.now();
        if (remainingMilliseconds <= 0) {
          break;
        }

        const outcome = await subscription.wait(remainingMilliseconds, abortController.signal);
        if (outcome === 'woken') {
          items = await deps.foremanLog.peekSessionInbox(sessionId, waitQuery.afterItemId);
        }
      }

      const heldMilliseconds = Math.round(performance.now() - heldSince);
      response.locals.longPollHeldMilliseconds = heldMilliseconds;
      if (abortController.signal.aborted) {
        return;
      }

      response.json({
        items,
        sessionId,
        afterItemId: waitQuery.afterItemId ?? null,
        heldMilliseconds,
        waitSeconds: waitQuery.waitSeconds,
      });
    } finally {
      subscription.close();
      release();
    }
  };
}
