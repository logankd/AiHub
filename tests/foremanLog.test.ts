import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import express from 'express';
import type { WebSocket } from 'ws';
import { CommsRefusedError } from '../src/server/agentComms.ts';
import type { Decision, RequestView } from '../src/server/agentComms.ts';
import { createFileStore } from '../src/server/agentCommsFile.ts';
import { registerAgent } from '../src/server/agentIdentity.ts';
import type { LiveStatus } from '../src/server/agentIdentity.ts';
import { createDeviceStore } from '../src/server/deviceStore.ts';
import { createForemanLogStore, gateEscalationKind, questionEscalationKind } from '../src/server/foremanLog.ts';
import { createAgentMcpServer } from '../src/server/mcpAgent.ts';
import { buildClaudeStartArgs, chooseBalancedSessionTool, createSessionInboxHandler, foremanSessionModels, registerForemanTools, validateSessionModel } from '../src/server/foremanTools.ts';
import type { ForemanLaunchInput, ForemanLaunchResult } from '../src/server/foremanTools.ts';
import { buildHostedChatRows, filterLoadedChats, isHostedTerminalVisibleInSessions } from '../src/server/hostedChats.ts';
import type { HostedChat } from '../src/server/hostedChats.ts';
import { createPairing, deviceCookieName } from '../src/server/pairing.ts';
import type { ProcessProbe } from '../src/server/processes.ts';
import { startRemoteListener } from '../src/server/remoteApp.ts';
import { quoteForPowerShell } from '../src/server/sources/agySource.ts';
import type { SessionSummary } from '../src/server/sources/sessionSource.ts';
import type { StoryState } from '../src/server/stories.ts';
import * as terminals from '../src/server/terminals.ts';
import type { HostedTerminal } from '../src/server/terminals.ts';

const execFileAsync = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, '..');
const waitPeerScriptPath = join(repoRoot, 'scripts', 'wait-peer-reply.ts');
const sessionOne = '11111111-1111-4111-8111-111111111111';
const sessionTwo = '22222222-2222-4222-8222-222222222222';
const childSessionOne = '33333333-3333-4333-8333-333333333333';
const parentSessionOne = '44444444-4444-4444-8444-444444444444';

let rootFolder: string;
let dataFolder: string;
let storyRootFolder: string;
let repoWorkspaceFolder: string;
let clockMilliseconds: number;
const spawnedTerminals: HostedTerminal[] = [];
const echoScript = 'process.stdin.on("data", chunk => { const text = chunk.toString("utf8"); if (text.includes("__QUIT__")) { process.exit(0); } process.stdout.write(text); }); process.stdout.write("READY");';

async function closeTestTerminal(terminal: HostedTerminal): Promise<void> {
  if (terminals.list().some(candidate => candidate.pid === terminal.pid)) {
    terminal.pty.write('__QUIT__\r');
    const deadline = Date.now() + 2000;
    while (terminals.list().some(candidate => candidate.pid === terminal.pid) && Date.now() < deadline) {
      await new Promise<void>(resolveTick => setTimeout(resolveTick, 25));
    }

    if (terminals.list().some(candidate => candidate.pid === terminal.pid)) {
      await terminals.kill(terminal.pid, 'foremanLog test cleanup', 'user_close');
    }
  }

  terminal.pty.kill();
}

function sendRawPost(port: number, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolveResponse, rejectResponse) => {
    const req = httpRequest(
      { hostname: '127.0.0.1', port, path, method: 'POST', headers },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk as Buffer));
        res.on('end', () => resolveResponse({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', rejectResponse);
    if (body !== undefined) {
      req.write(body);
    }

    req.end();
  });
}

beforeEach(async () => {
  rootFolder = await mkdtemp(join(tmpdir(), 'aihub-foreman-'));
  dataFolder = join(rootFolder, 'data');
  storyRootFolder = join(rootFolder, 'stories');
  repoWorkspaceFolder = join(rootFolder, 'workspace-repo');
  await mkdir(dataFolder, { recursive: true });
  await mkdir(join(storyRootFolder, 'sample-story'), { recursive: true });
  await mkdir(repoWorkspaceFolder, { recursive: true });
  clockMilliseconds = Date.parse('2026-12-27T12:00:00Z');
});

afterEach(async () => {
  while (spawnedTerminals.length > 0) {
    const terminal = spawnedTerminals.pop() as HostedTerminal;
    await closeTestTerminal(terminal);
  }

  await rm(rootFolder, { recursive: true, force: true });
});

function makeStoryState(overrides: Partial<StoryState> = {}): StoryState {
  return {
    id: 'sample-story',
    root: storyRootFolder,
    session: sessionOne,
    phase: 'build',
    slice: '6',
    gate: 'none',
    done: '',
    skipped: '',
    next: '',
    openQuestions: [],
    unparsedLines: [],
    isDone: false,
    hasFindings: false,
    ...overrides,
  };
}

function makeSessionSummary(sessionId: string, pid: number, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    tool: 'claude',
    pid,
    sessionId,
    name: `session-${sessionId.slice(0, 8)}`,
    cwd: repoWorkspaceFolder,
    startedAt: clockMilliseconds,
    status: 'idle',
    agents: [],
    ...overrides,
  };
}

function makeHostedChat(sessionId: string | undefined, pid: number, overrides: Partial<HostedChat> = {}): HostedChat {
  return {
    pid,
    cwd: repoWorkspaceFolder,
    startedAt: clockMilliseconds,
    state: 'live',
    tool: 'claude',
    sessionId,
    ...overrides,
  };
}

function createFakeSocket(): { socket: WebSocket; sentMessages: string[]; emitMessage: (payload: object) => void } {
  const emitter = new EventEmitter();
  const sentMessages: string[] = [];
  const socket = Object.assign(emitter, {
    OPEN: 1,
    readyState: 1,
    send(payload: string) {
      sentMessages.push(payload);
    },
    close() {
      emitter.emit('close');
    },
  }) as unknown as WebSocket;
  return {
    socket,
    sentMessages,
    emitMessage(payload: object) {
      emitter.emit('message', Buffer.from(JSON.stringify(payload)));
    },
  };
}

async function createConnectedForemanClient(options: {
  foremanLog: ReturnType<typeof createForemanLogStore>;
  readDefaultChatTool?: () => Promise<'claude' | 'agy'>;
  stories?: StoryState[];
  listStories?: () => Promise<StoryState[]>;
  sessions?: SessionSummary[];
  listSessions?: () => Promise<SessionSummary[]>;
  hostedChats?: HostedChat[];
  terminalList?: HostedTerminal[];
  requests?: RequestView[];
  listRequests?: () => Promise<RequestView[]>;
  onDecide?: (decision: Decision) => void;
  onLaunch?: (input: ForemanLaunchInput) => void;
  launchSession?: (input: ForemanLaunchInput) => Promise<ForemanLaunchResult>;
  checkLiveProcess?: (pid: number) => Promise<{ isLive: boolean; processName?: string; reason?: string }>;
  killTerminal?: typeof terminals.killTerminalVerified;
  probeStartTime?: (pid: number) => Promise<ProcessProbe>;
  sendSoftInterrupt?: typeof terminals.sendSoftInterrupt;
  isHandoffInFlight?: (story: string | undefined, pid: number) => boolean;
  selfPid?: number;
}) {
  const server = new McpServer({ name: 'test-foreman', version: '0.0.0' });
  registerForemanTools(server, {
    foremanLog: options.foremanLog,
    readStoryRoots: async () => [storyRootFolder],
    readDefaultChatTool: options.readDefaultChatTool,
    listStories: options.listStories ?? (async () => options.stories ?? [makeStoryState()]),
    listSessions: options.listSessions ?? (async () => options.sessions ?? []),
    listHostedChats: () => options.hostedChats ?? [],
    listTerminals: () => options.terminalList ?? [],
    listAgentCommsRequests: options.listRequests ?? (async () => options.requests ?? []),
    decideAgentCommsRequest: async (_storyRef, decision) => {
      options.onDecide?.(decision);
      return {
        id: 'answer-1',
        ts: new Date(clockMilliseconds).toISOString(),
        from: 'orchestrator',
        to: 'agent-1',
        kind: 'access_answer',
        text: decision.text,
        requestId: decision.requestId,
        outcome: decision.outcome,
      };
    },
    logStoryEvent: async () => undefined,
    launchSession: options.launchSession ?? (async input => {
      options.onLaunch?.(input);
      return { pid: 55501, sessionId: childSessionOne, tool: input.tool, cwd: input.cwd, ...(input.model === undefined ? {} : { model: input.model }) };
    }),
    checkLiveProcess: options.checkLiveProcess,
    killTerminal: options.killTerminal,
    probeStartTime: options.probeStartTime,
    sendSoftInterrupt: options.sendSoftInterrupt,
    isHandoffInFlight: options.isHandoffInFlight,
    selfPid: options.selfPid,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-foreman-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

async function callJsonTool<TResult>(client: Client, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; parsed?: TResult; text: string }> {
  const response = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
  const text = response.content[0].text;
  if (response.isError === true) {
    return { isError: true, text };
  }

  return { isError: false, parsed: JSON.parse(text) as TResult, text };
}

test('claimForeman_ForceTakeover_RevokesOldTokenAndIncrementsLeaseEpoch', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4401, now: () => clockMilliseconds });
  const firstClaim = await foremanLog.claimForeman({ sessionId: sessionOne });
  assert.equal(firstClaim.leaseEpoch, 1);
  assert.equal(firstClaim.isTakeover, false);

  await assert.rejects(
    foremanLog.claimForeman({ sessionId: sessionTwo }),
    CommsRefusedError,
  );

  const takeover = await foremanLog.claimForeman({ sessionId: sessionTwo, force: true });
  assert.equal(takeover.leaseEpoch, 2);
  assert.equal(takeover.isTakeover, true);
  assert.equal(takeover.previousSessionId, sessionOne);
  assert.notEqual(takeover.foremanToken, firstClaim.foremanToken);

  await assert.rejects(
    foremanLog.verifyAuth({ foremanToken: firstClaim.foremanToken, leaseEpoch: 1 }),
    CommsRefusedError,
  );
  await assert.rejects(
    foremanLog.verifyAuth({ foremanToken: firstClaim.foremanToken, leaseEpoch: 2 }),
    CommsRefusedError,
  );

  const verified = await foremanLog.verifyAuth({ foremanToken: takeover.foremanToken, leaseEpoch: 2 });
  assert.equal(verified.sessionId, sessionTwo);

  const escalations = await foremanLog.peekEscalations();
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0].kind, 'foreman_takeover');

  const logRaw = await readFile(join(dataFolder, 'foreman-events-4401.jsonl'), 'utf8');
  assert.equal(logRaw.includes(firstClaim.foremanToken), false);
  assert.equal(logRaw.includes(takeover.foremanToken), false);
});

test('foremanTools_MissingTokenOrStaleLeaseEpoch_RefusesMutation', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4402, now: () => clockMilliseconds });
  const { client, close } = await createConnectedForemanClient({ foremanLog });
  try {
    const claimed = await callJsonTool<{ foremanToken: string; leaseEpoch: number }>(client, 'claim_foreman', { sessionId: sessionOne });
    assert.equal(claimed.isError, false);
    const token = claimed.parsed!.foremanToken;

    const missingToken = await callJsonTool(client, 'release_foreman', { leaseEpoch: 1 });
    assert.equal(missingToken.isError, true);

    const missingEpoch = await callJsonTool(client, 'release_foreman', { foremanToken: token });
    assert.equal(missingEpoch.isError, true);

    const wrongToken = await callJsonTool(client, 'release_foreman', { foremanToken: 'bad-token-value', leaseEpoch: 1 });
    assert.equal(wrongToken.isError, true);

    const takeover = await callJsonTool<{ foremanToken: string; leaseEpoch: number }>(client, 'claim_foreman', { sessionId: sessionTwo, force: true });
    assert.equal(takeover.parsed!.leaseEpoch, 2);

    const staleEpoch = await callJsonTool(client, 'release_foreman', { foremanToken: takeover.parsed!.foremanToken, leaseEpoch: 1 });
    assert.equal(staleEpoch.isError, true);

    const staleInbox = await callJsonTool(client, 'read_foreman_inbox', { foremanToken: token, leaseEpoch: 1 });
    assert.equal(staleInbox.isError, true);

    const validInbox = await callJsonTool<{ leaseEpoch: number }>(client, 'read_foreman_inbox', { foremanToken: takeover.parsed!.foremanToken, leaseEpoch: 2 });
    assert.equal(validInbox.isError, false);
    assert.equal(validInbox.parsed!.leaseEpoch, 2);
  } finally {
    await close();
  }
});

test('foremanLog_AsyncBootLoadAndCompaction_PreservesEpochLinksAndCapsInboxes', async () => {
  const firstStore = createForemanLogStore({ dataFolder, port: 4403, now: () => clockMilliseconds, compactionThreshold: 25 });
  const claim = await firstStore.claimForeman({ sessionId: sessionOne });
  await firstStore.setReadFileDelegated(true);
  await firstStore.linkChild({ childSessionId: childSessionOne, parentSessionId: sessionOne, pid: 7777, tool: 'claude', cwd: repoWorkspaceFolder, story: 'sample-story' });

  for (let messageNumber = 1; messageNumber <= 120; messageNumber += 1) {
    await firstStore.appendSessionMessage({ fromSessionId: sessionOne, toSessionId: childSessionOne, mode: 'inbox', text: `msg-${messageNumber}` });
  }

  for (let escalationNumber = 1; escalationNumber <= 220; escalationNumber += 1) {
    await firstStore.postEscalation({ kind: 'deadlock', reason: `reason-${escalationNumber}`, untrustedPeerExcerpt: `excerpt-${escalationNumber}` });
  }

  assert.ok((await firstStore.readEventCount()) <= 25);

  const reloadedStore = createForemanLogStore({ dataFolder, port: 4403, now: () => clockMilliseconds, compactionThreshold: 25 });
  await reloadedStore.load();
  const snapshot = await reloadedStore.readSnapshot();
  assert.equal(snapshot.leaseEpoch, 1);
  assert.equal(snapshot.activeForeman?.sessionId, sessionOne);
  assert.equal(snapshot.isReadFileDelegated, true);
  assert.equal(snapshot.childLinks.length, 1);
  assert.equal(snapshot.childLinks[0].childSessionId, childSessionOne);

  const verified = await reloadedStore.verifyAuth({ foremanToken: claim.foremanToken, leaseEpoch: 1 });
  assert.equal(verified.sessionId, sessionOne);

  const inbox = await reloadedStore.peekSessionInbox(childSessionOne);
  assert.equal(inbox.length, 100);
  assert.equal(inbox[0].text, 'msg-21');
  assert.equal(inbox[99].text, 'msg-120');

  const escalations = await reloadedStore.peekEscalations();
  assert.equal(escalations.length, 200);
  assert.equal(escalations[0].reason, 'reason-21');
  assert.equal(escalations[199].reason, 'reason-220');
});

test('terminals_SendGuardedInput_NeverStallsUserWsInputAndAbortsOnActivity', async () => {
  const terminal = await terminals.launch({ file: process.execPath, args: ['-e', echoScript] }, repoWorkspaceFolder, 'claude');
  spawnedTerminals.push(terminal);
  const { socket, emitMessage } = createFakeSocket();
  terminals.attach(terminal.pid, socket);

  const readyDeadline = Date.now() + 3000;
  while (!terminal.replay.includes('READY') && Date.now() < readyDeadline) {
    await new Promise<void>(resolveTick => setTimeout(resolveTick, 20));
  }

  const receivedBefore = terminal.receivedCharacters;

  const eventsOrder: string[] = [];
  let releaseCheck: (() => void) | undefined;
  const slowCheckPromise = new Promise<{ isLive: boolean; processName: string }>(resolveCheck => {
    releaseCheck = () => {
      eventsOrder.push('check_finished');
      resolveCheck({ isLive: true, processName: 'claude.exe' });
    };
  });

  const guardedPromise = terminals.sendGuardedInput(terminal.pid, 'guarded-message', {
    quietMs: 0,
    sessionStatus: 'idle',
    checkLiveProcess: async () => await slowCheckPromise,
  });

  emitMessage({ type: 'input', data: 'ws-live-keystroke\r' });
  const deadline = Date.now() + 3000;
  while (!terminal.replay.includes('ws-live-keystroke') && Date.now() < deadline) {
    await new Promise<void>(resolveTick => setTimeout(resolveTick, 20));
  }

  assert.equal(terminal.replay.includes('ws-live-keystroke'), true);
  assert.ok(terminal.receivedCharacters > receivedBefore);
  eventsOrder.push('ws_echoed');
  releaseCheck?.();

  const guardedResult = await guardedPromise;
  assert.deepEqual(eventsOrder, ['ws_echoed', 'check_finished']);
  assert.equal(guardedResult.isSent, false);
  if (!guardedResult.isSent) {
    assert.match(guardedResult.reason, /activity/i);
  }
});

test('terminals_SendGuardedInput_StripsBracketedPasteEscapeAndRefusesPromptOrExitedChild', async () => {
  const sanitized = terminals.stripTerminalControlSequences('\x1b[200~hello\x1b[31m\x1b]0;title\x07\x03world\x1b[201~\u0085!');
  assert.equal(sanitized, 'helloworld!');

  const chatTerminal = await terminals.launch({ file: process.execPath, args: ['-e', echoScript] }, repoWorkspaceFolder, 'claude');
  spawnedTerminals.push(chatTerminal);
  const shellTerminal = await terminals.launch({ file: process.execPath, args: ['-e', echoScript] }, repoWorkspaceFolder, 'shell');
  spawnedTerminals.push(shellTerminal);

  const readyDeadline = Date.now() + 3000;
  while (!chatTerminal.replay.includes('READY') && Date.now() < readyDeadline) {
    await new Promise<void>(resolveTick => setTimeout(resolveTick, 20));
  }

  const shellResult = await terminals.sendGuardedInput(shellTerminal.pid, 'nope', { quietMs: 0, checkLiveProcess: async () => ({ isLive: true }) });
  assert.equal(shellResult.isSent, false);

  const oversized = await terminals.sendGuardedInput(chatTerminal.pid, 'x'.repeat(4097), { quietMs: 0, checkLiveProcess: async () => ({ isLive: true }) });
  assert.equal(oversized.isSent, false);

  const handoffBlocked = await terminals.sendGuardedInput(chatTerminal.pid, 'hello', { quietMs: 0, sessionStatus: 'idle', isHandoffInFlight: () => true, checkLiveProcess: async () => ({ isLive: true }) });
  assert.equal(handoffBlocked.isSent, false);
  if (!handoffBlocked.isSent) {
    assert.match(handoffBlocked.reason, /handoff/i);
  }

  chatTerminal.mirror.screen.write('Allow once? (y/n)');
  const promptBlocked = await terminals.sendGuardedInput(chatTerminal.pid, 'hello', { quietMs: 0, sessionStatus: 'idle', checkLiveProcess: async () => ({ isLive: true }) });
  assert.equal(promptBlocked.isSent, false);
  if (!promptBlocked.isSent) {
    assert.match(promptBlocked.reason, /permission|prompt/i);
  }

  chatTerminal.mirror.screen.reset();
  chatTerminal.replay = '';
  const failedQuery = await terminals.isLiveChatProcess(chatTerminal.pid, async () => {
    throw new Error('timeout');
  });
  assert.equal(failedQuery.isLive, false);

  const bareShell = await terminals.isLiveChatProcess(chatTerminal.pid, async () => JSON.stringify([{ ProcessId: chatTerminal.pid, ParentProcessId: 1, Name: 'pwsh.exe' }]));
  assert.equal(bareShell.isLive, false);

  const liveClaude = await terminals.isLiveChatProcess(chatTerminal.pid, async () => JSON.stringify([{ ProcessId: chatTerminal.pid, ParentProcessId: 1, Name: 'pwsh.exe' }, { ProcessId: chatTerminal.pid + 1000, ParentProcessId: chatTerminal.pid, Name: 'claude.exe' }]));
  assert.equal(liveClaude.isLive, true);

  const agyTerminal = await terminals.launch({ file: process.execPath, args: ['-e', echoScript] }, repoWorkspaceFolder, 'agy');
  spawnedTerminals.push(agyTerminal);
  const liveAgy = await terminals.isLiveChatProcess(agyTerminal.pid, async () => JSON.stringify([{ ProcessId: agyTerminal.pid, ParentProcessId: 1, Name: 'pwsh.exe' }, { ProcessId: agyTerminal.pid + 2000, ParentProcessId: agyTerminal.pid, Name: 'agy.exe' }]));
  assert.equal(liveAgy.isLive, true);

  const bareAgyShell = await terminals.isLiveChatProcess(agyTerminal.pid, async () => JSON.stringify([{ ProcessId: agyTerminal.pid, ParentProcessId: 1, Name: 'pwsh.exe' }]));
  assert.equal(bareAgyShell.isLive, false);

  const written = await terminals.sendGuardedInput(chatTerminal.pid, 'hi\x1b[201~\x03there', { quietMs: 0, sessionStatus: 'idle', checkLiveProcess: async () => ({ isLive: true, processName: 'claude.exe' }) });
  assert.equal(written.isSent, true);
  const echoDeadline = Date.now() + 2000;
  while (!chatTerminal.replay.includes('hithere') && Date.now() < echoDeadline) {
    await new Promise<void>(resolveTick => setTimeout(resolveTick, 20));
  }

  assert.equal(chatTerminal.replay.includes('hithere'), true);
  assert.equal(chatTerminal.replay.includes('\x03'), false);
});

test('terminals_HostedTabExit_AutoReleasesLeaseWithoutOverwritingOptionsOnExit', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4404, now: () => clockMilliseconds });
  let optionsExitCalled = false;
  let listenerExitPid = 0;
  const unsubscribe = terminals.onTerminalExit(exit => {
    listenerExitPid = exit.pid;
    void foremanLog.handleTerminalExit(exit.pid, exit.cause);
  });
  try {
    const terminal = await terminals.launch(
      { file: process.execPath, args: ['-e', 'setTimeout(() => process.exit(0), 120);'] },
      repoWorkspaceFolder,
      'claude',
      {
        onExit: () => {
          optionsExitCalled = true;
        },
      },
    );
    spawnedTerminals.push(terminal);
    const claim = await foremanLog.claimForeman({ sessionId: sessionOne, pid: terminal.pid });
    assert.equal(claim.leaseEpoch, 1);

    const deadline = Date.now() + 3000;
    while (!optionsExitCalled && Date.now() < deadline) {
      await new Promise<void>(resolveTick => setTimeout(resolveTick, 30));
    }

    await new Promise<void>(resolveTick => setTimeout(resolveTick, 50));
    assert.equal(optionsExitCalled, true);
    assert.equal(listenerExitPid, terminal.pid);
    const snapshot = await foremanLog.readSnapshot();
    assert.equal(snapshot.activeForeman, undefined);
    assert.equal(snapshot.leaseEpoch, 1);
  } finally {
    unsubscribe();
  }
});

test('sessionViews_ForemanChildChat_VisibleWhileVisibleAgentRunExcluded', () => {
  assert.equal(isHostedTerminalVisibleInSessions({ agentId: undefined, parentSessionId: parentSessionOne }, { parentSessionId: parentSessionOne }), true);
  assert.equal(isHostedTerminalVisibleInSessions({ agentId: 'agent-1', parentSessionId: parentSessionOne }, { parentSessionId: parentSessionOne }), false);
  assert.equal(isHostedTerminalVisibleInSessions({ agentId: 'agent-1', parentSessionId: parentSessionOne }, undefined), false);
  assert.equal(isHostedTerminalVisibleInSessions({ agentId: undefined, parentSessionId: undefined }, undefined), true);
});

test('hostedChats_OldSidecarWithoutParentSessionId_LoadsAndPersistsNewField', () => {
  const oldChat = makeHostedChat(sessionOne, 1001);
  const childChat = makeHostedChat(childSessionOne, 1002, { parentSessionId: parentSessionOne, isForeman: false });
  const foremanChat = makeHostedChat(parentSessionOne, 1003, { isForeman: true });
  const invalidParentChat = makeHostedChat(sessionTwo, 1004, { parentSessionId: 'not-a-uuid' });

  const filtered = filterLoadedChats([oldChat, childChat, foremanChat, invalidParentChat]);
  assert.equal(filtered.kept.length, 3);
  assert.equal(filtered.dropped.length, 1);
  assert.equal(filtered.dropped[0].entry.pid, 1004);

  const rows = buildHostedChatRows(filtered.kept, [], [], []);
  const childRow = rows.find(row => row.pid === 1002);
  const foremanRow = rows.find(row => row.pid === 1003);
  const oldRow = rows.find(row => row.pid === 1001);
  assert.equal(childRow?.parentSessionId, parentSessionOne);
  assert.equal(childRow?.isForeman, false);
  assert.equal(foremanRow?.isForeman, true);
  assert.equal(oldRow?.parentSessionId, undefined);
});

test('sendToSession_DefaultInbox_ReadableViaReadSessionInboxAndLongPoll', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4405, now: () => clockMilliseconds });
  const targetSession = makeSessionSummary(childSessionOne, 2002);
  const { client, close } = await createConnectedForemanClient({
    foremanLog,
    sessions: [targetSession],
    hostedChats: [makeHostedChat(childSessionOne, 2002)],
  });

  const app = express();
  app.get('/api/sessions/:sessionId/inbox', createSessionInboxHandler({ foremanLog }));
  const httpServer = createServer(app);
  await new Promise<void>(resolveListen => httpServer.listen(0, '127.0.0.1', resolveListen));
  const address = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const claimed = await callJsonTool<{ foremanToken: string; leaseEpoch: number }>(client, 'claim_foreman', { sessionId: sessionOne });
    const badSessionResponse = await fetch(`${baseUrl}/api/sessions/not-a-uuid/inbox`);
    assert.equal(badSessionResponse.status, 400);

    const forwardedResponse = await fetch(`${baseUrl}/api/sessions/${childSessionOne}/inbox`, {
      headers: { 'X-Forwarded-For': '10.0.0.1' },
    });
    assert.equal(forwardedResponse.status, 403);

    const holdOne = fetch(`${baseUrl}/api/sessions/${childSessionOne}/inbox?waitSeconds=2`);
    const holdTwo = fetch(`${baseUrl}/api/sessions/${childSessionOne}/inbox?waitSeconds=2`);
    await new Promise<void>(resolveTick => setTimeout(resolveTick, 80));
    const overCapResponse = await fetch(`${baseUrl}/api/sessions/${childSessionOne}/inbox?waitSeconds=1`);
    assert.equal(overCapResponse.status, 429);

    const waiterProcess = execFileAsync(process.execPath, [waitPeerScriptPath, '--session', childSessionOne, '--wait-seconds', '5'], {
      env: { ...process.env, AIHUB_PORT: String(address.port) },
    });
    await new Promise<void>(resolveTick => setTimeout(resolveTick, 120));

    const sent = await callJsonTool<{ deliveredVia: string; itemId: string }>(client, 'send_to_session', {
      foremanToken: claimed.parsed!.foremanToken,
      leaseEpoch: claimed.parsed!.leaseEpoch,
      target: childSessionOne,
      text: 'sync checkpoint please',
    });
    assert.equal(sent.isError, false);
    assert.equal(sent.parsed!.deliveredVia, 'inbox');

    const [resOne, resTwo, cliOutput] = await Promise.all([holdOne, holdTwo, waiterProcess]);
    assert.equal(resOne.status, 200);
    assert.equal(resTwo.status, 200);
    const bodyOne = await resOne.json() as { items: { id: string; text: string }[] };
    assert.equal(bodyOne.items.length, 1);
    assert.equal(bodyOne.items[0].text, 'sync checkpoint please');

    const cliParsed = JSON.parse(cliOutput.stdout) as { exit: string; items: { text: string }[] };
    assert.equal(cliParsed.exit, 'items');
    assert.equal(cliParsed.items[0].text, 'sync checkpoint please');

    const readInbox = await callJsonTool<{ items: { id: string; text: string }[] }>(client, 'read_session_inbox', {
      sessionId: childSessionOne,
    });
    assert.equal(readInbox.parsed!.items.length, 1);

    const afterInbox = await callJsonTool<{ items: { id: string }[] }>(client, 'read_session_inbox', {
      sessionId: childSessionOne,
      afterItemId: sent.parsed!.itemId,
    });
    assert.equal(afterInbox.parsed!.items.length, 0);
  } finally {
    await new Promise<void>(resolveClose => httpServer.close(() => resolveClose()));
    await close();
  }
});

test('stopSession_DefaultCtrlC_RefusesShellAndSelfPid', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4406, now: () => clockMilliseconds });
  const interruptedPids: number[] = [];
  const killedPids: number[] = [];
  const fakeChatTerminal = { pid: 31001, kind: 'claude' } as HostedTerminal;
  const fakeShellTerminal = { pid: 31002, kind: 'shell' } as HostedTerminal;
  const { client, close } = await createConnectedForemanClient({
    foremanLog,
    sessions: [makeSessionSummary(childSessionOne, 31001)],
    hostedChats: [makeHostedChat(childSessionOne, 31001)],
    terminalList: [fakeChatTerminal, fakeShellTerminal],
    sendSoftInterrupt: async pid => {
      interruptedPids.push(pid);
      return { isSent: true };
    },
    killTerminal: async pid => {
      killedPids.push(pid);
      return { isKilled: true, isRefused: false, detail: `killed ${pid}` };
    },
    selfPid: 99999,
  });

  try {
    const claimed = await callJsonTool<{ foremanToken: string; leaseEpoch: number }>(client, 'claim_foreman', { sessionId: sessionOne });
    const auth = { foremanToken: claimed.parsed!.foremanToken, leaseEpoch: claimed.parsed!.leaseEpoch };

    const selfAttempt = await callJsonTool(client, 'stop_session', { ...auth, target: '99999' });
    assert.equal(selfAttempt.isError, true);

    const unmanagedAttempt = await callJsonTool(client, 'stop_session', { ...auth, target: '44444' });
    assert.equal(unmanagedAttempt.isError, true);

    const shellAttempt = await callJsonTool(client, 'stop_session', { ...auth, target: '31002' });
    assert.equal(shellAttempt.isError, true);

    const softStop = await callJsonTool<{ method: string; isStopped: boolean }>(client, 'stop_session', { ...auth, target: childSessionOne });
    assert.equal(softStop.isError, false);
    assert.equal(softStop.parsed!.method, 'ctrl_c');
    assert.deepEqual(interruptedPids, [31001]);
    assert.deepEqual(killedPids, []);

    const forceStop = await callJsonTool<{ method: string; isStopped: boolean }>(client, 'stop_session', { ...auth, target: '31001', force: true });
    assert.equal(forceStop.isError, false);
    assert.equal(forceStop.parsed!.method, 'taskkill');
    assert.deepEqual(killedPids, [31001]);
  } finally {
    await close();
  }
});

test('answerForemanEscalation_OtherOrUndelegatedReadFile_Refused', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4407, now: () => clockMilliseconds });
  const decisions: Decision[] = [];
  const requests: RequestView[] = [
    { requestId: 'req-other', from: 'agent-1', requestKind: 'other', text: 'run deploy', requestedAt: new Date(clockMilliseconds).toISOString(), status: 'pending', isPanelDecided: false, answers: [] },
    { requestId: 'req-read', from: 'agent-1', requestKind: 'read-file', text: 'read note', requestedAt: new Date(clockMilliseconds).toISOString(), status: 'pending', isPanelDecided: false, answers: [] },
    { requestId: 'req-escalated', from: 'agent-1', requestKind: 'read-file', text: 'read other', requestedAt: new Date(clockMilliseconds).toISOString(), status: 'escalated', isPanelDecided: false, answers: [] },
  ];
  const { client, close } = await createConnectedForemanClient({
    foremanLog,
    stories: [makeStoryState(), makeStoryState({ id: 'done-story', isDone: true, phase: 'done' })],
    requests,
    onDecide: decision => decisions.push(decision),
  });

  try {
    const claimed = await callJsonTool<{ foremanToken: string; leaseEpoch: number }>(client, 'claim_foreman', { sessionId: sessionOne });
    const auth = { foremanToken: claimed.parsed!.foremanToken, leaseEpoch: claimed.parsed!.leaseEpoch };

    const otherGrant = await callJsonTool(client, 'answer_foreman_escalation', { ...auth, story: 'sample-story', requestId: 'req-other', outcome: 'granted', text: 'ok' });
    assert.equal(otherGrant.isError, true);

    const approvedOutcome = await callJsonTool(client, 'answer_foreman_escalation', { ...auth, story: 'sample-story', requestId: 'req-read', outcome: 'approved', text: 'ok' });
    assert.equal(approvedOutcome.isError, true);

    const undelegatedRead = await callJsonTool(client, 'answer_foreman_escalation', { ...auth, story: 'sample-story', requestId: 'req-read', outcome: 'granted', text: 'ok' });
    assert.equal(undelegatedRead.isError, true);

    await foremanLog.setReadFileDelegated(true);
    const doneStory = await callJsonTool(client, 'answer_foreman_escalation', { ...auth, story: 'done-story', requestId: 'req-read', outcome: 'granted', text: 'ok' });
    assert.equal(doneStory.isError, true);

    const escalatedRequest = await callJsonTool(client, 'answer_foreman_escalation', { ...auth, story: 'sample-story', requestId: 'req-escalated', outcome: 'granted', text: 'ok' });
    assert.equal(escalatedRequest.isError, true);

    const delegatedRead = await callJsonTool<{ id: string }>(client, 'answer_foreman_escalation', { ...auth, story: 'sample-story', requestId: 'req-read', outcome: 'granted', text: 'allowed' });
    assert.equal(delegatedRead.isError, false);
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].decider, 'orchestrator');
  } finally {
    await close();
  }
});

test('startSession_OutsideRepoCwdOrOversizedPrompt_Refused', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4408, now: () => clockMilliseconds });
  const outsideFolder = await mkdtemp(join(tmpdir(), 'aihub-outside-'));
  const instructionFilePath = join(repoWorkspaceFolder, 'AGENTS.md');
  await writeFile(instructionFilePath, '# sample');
  const storyLinkPath = join(rootFolder, 'linked-story-root');
  let isSymlinkCreated = false;
  try {
    await symlink(storyRootFolder, storyLinkPath, 'junction');
    isSymlinkCreated = true;
  } catch {
    isSymlinkCreated = false;
  }

  const launchedInputs: ForemanLaunchInput[] = [];
  const { client, close } = await createConnectedForemanClient({
    foremanLog,
    onLaunch: input => launchedInputs.push(input),
  });

  try {
    const claimed = await callJsonTool<{ foremanToken: string; leaseEpoch: number }>(client, 'claim_foreman', { sessionId: sessionOne });
    const auth = { foremanToken: claimed.parsed!.foremanToken, leaseEpoch: claimed.parsed!.leaseEpoch };

    const outsideResult = await callJsonTool(client, 'start_session', { ...auth, tool: 'claude', cwd: outsideFolder });
    assert.equal(outsideResult.isError, true);

    const insideStoryRoot = await callJsonTool(client, 'start_session', { ...auth, tool: 'claude', cwd: join(storyRootFolder, 'sample-story') });
    assert.equal(insideStoryRoot.isError, true);

    if (isSymlinkCreated) {
      const viaJunction = await callJsonTool(client, 'start_session', { ...auth, tool: 'claude', cwd: storyLinkPath });
      assert.equal(viaJunction.isError, true);
    }

    const instructionFile = await callJsonTool(client, 'start_session', { ...auth, tool: 'claude', cwd: instructionFilePath });
    assert.equal(instructionFile.isError, true);

    const oversizedPrompt = await callJsonTool(client, 'start_session', { ...auth, tool: 'claude', cwd: repoWorkspaceFolder, prompt: 'a'.repeat(16001) });
    assert.equal(oversizedPrompt.isError, true);

    const slashPrompt = await callJsonTool(client, 'start_session', { ...auth, tool: 'agy', cwd: repoWorkspaceFolder, prompt: '/run-story sample-story' });
    assert.equal(slashPrompt.isError, true);

    const validLaunch = await callJsonTool<{ pid: number; sessionId: string }>(client, 'start_session', { ...auth, tool: 'claude', cwd: repoWorkspaceFolder, story: 'sample-story', prompt: 'Inspect slice 6' });
    assert.equal(validLaunch.isError, false);
    assert.equal(launchedInputs.length, 1);
    assert.equal(launchedInputs[0].parentSessionId, sessionOne);
  } finally {
    await close();
    await rm(outsideFolder, { recursive: true, force: true });
  }
});

test('startRemoteListener_PostMcp_ReturnsNotFoundOrRefused', async () => {
  const probeServer = createServer();
  await new Promise<void>(resolveListen => probeServer.listen(0, '127.0.0.1', resolveListen));
  const remotePort = (probeServer.address() as AddressInfo).port;
  await new Promise<void>(resolveClose => probeServer.close(() => resolveClose()));

  const distFolder = join(rootFolder, 'dist-web');
  await mkdir(distFolder, { recursive: true });
  await writeFile(join(distFolder, 'index.html'), '<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body>ok</body></html>');
  await writeFile(join(distFolder, 'sw.js'), 'self.addEventListener("fetch", () => {});');

  const deviceStore = createDeviceStore(join(dataFolder, 'remote-devices-test.json'));
  const pairing = createPairing({ deviceStore });
  const { code } = pairing.startPairing();
  const redeemed = await pairing.redeemPairing(code, 'test-phone');
  assert.equal('token' in redeemed, true);
  if (!('token' in redeemed)) {
    return;
  }

  const listener = startRemoteListener({
    config: {
      storyRoots: [],
      prices: {},
      remote: { host: 'sample.ts.net', login: 'alice', port: remotePort },
    },
    webMode: 'dist',
    distFolder,
    deskPort: 4317,
    deviceStore,
    pairing,
  });
  assert.ok(listener !== undefined);
  const isListening = await listener.ready;
  assert.equal(isListening, true);

  try {
    const unauthenticatedResponse = await sendRawPost(remotePort, '/mcp', {});
    assert.ok([401, 403, 404].includes(unauthenticatedResponse.status));

    const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const remoteHeaders = {
      Host: 'sample.ts.net',
      'Tailscale-User-Login': 'alice',
      Origin: 'https://sample.ts.net',
      'Sec-Fetch-Site': 'same-origin',
      'x-aihub': '1',
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(payload)),
      Cookie: `${deviceCookieName}=${redeemed.token}`,
    };
    const mcpResponse = await sendRawPost(remotePort, '/mcp', remoteHeaders, payload);
    assert.equal(mcpResponse.status, 404);

    const agentMcpResponse = await sendRawPost(remotePort, '/mcp/agent', remoteHeaders, payload);
    assert.equal(agentMcpResponse.status, 404);
  } finally {
    await listener.close();
  }
});

test('quoteForPowerShell_UnicodeSingleQuotes_DoublesAllDelimiters', async () => {
  const delimiters = ["'", '\u2018', '\u2019', '\u201a', '\u201b'];
  for (const delimiter of delimiters) {
    const payload = `alpha${delimiter}beta;whoami`;
    const quoted = quoteForPowerShell(payload);
    assert.equal(quoted, `'alpha${delimiter}${delimiter}beta;whoami'`);
  }

  const combinedPayload = "it's \u2018left\u2019 \u201alow\u201b;whoami";
  const commandText = `Write-Output ${quoteForPowerShell(combinedPayload)}`;
  const script = '$errors = $null; $tokens = [System.Management.Automation.PSParser]::Tokenize($env:AIHUB_PS_TEST, [ref]$errors); Write-Output ($errors.Count.ToString() + "|" + $tokens.Count.ToString() + "|" + $tokens[1].Type.ToString() + "|" + $tokens[1].Content)';
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, AIHUB_PS_TEST: commandText },
  });
  assert.equal(stdout.trim(), `0|2|String|${combinedPayload}`);
});

test('startSession_NullByteOrLeadingDashPrompt_Refused', async () => {
  assert.deepEqual(buildClaudeStartArgs(childSessionOne, '--dangerously-skip-permissions'), ['--session-id', childSessionOne, '--', '--dangerously-skip-permissions']);
  assert.deepEqual(buildClaudeStartArgs(childSessionOne, ''), ['--session-id', childSessionOne]);
  assert.deepEqual(buildClaudeStartArgs(childSessionOne, undefined), ['--session-id', childSessionOne]);

  const foremanLog = createForemanLogStore({ dataFolder, port: 4409, now: () => clockMilliseconds });
  const launchedInputs: ForemanLaunchInput[] = [];
  const { client, close } = await createConnectedForemanClient({
    foremanLog,
    onLaunch: input => launchedInputs.push(input),
  });

  try {
    const claimed = await callJsonTool<{ foremanToken: string; leaseEpoch: number }>(client, 'claim_foreman', { sessionId: sessionOne });
    const auth = { foremanToken: claimed.parsed!.foremanToken, leaseEpoch: claimed.parsed!.leaseEpoch };

    const nullClaude = await callJsonTool(client, 'start_session', { ...auth, tool: 'claude', cwd: repoWorkspaceFolder, prompt: 'hello\u0000world' });
    assert.equal(nullClaude.isError, true);

    const nullAgy = await callJsonTool(client, 'start_session', { ...auth, tool: 'agy', cwd: repoWorkspaceFolder, prompt: 'hello\u0000world' });
    assert.equal(nullAgy.isError, true);

    const dashClaude = await callJsonTool(client, 'start_session', { ...auth, tool: 'claude', cwd: repoWorkspaceFolder, prompt: '--dangerously-skip-permissions' });
    assert.equal(dashClaude.isError, true);

    const spacedDashClaude = await callJsonTool(client, 'start_session', { ...auth, tool: 'claude', cwd: repoWorkspaceFolder, prompt: '  -p' });
    assert.equal(spacedDashClaude.isError, true);

    const dashAgy = await callJsonTool(client, 'start_session', { ...auth, tool: 'agy', cwd: repoWorkspaceFolder, prompt: '-i' });
    assert.equal(dashAgy.isError, true);

    const spacedDashAgy = await callJsonTool(client, 'start_session', { ...auth, tool: 'agy', cwd: repoWorkspaceFolder, prompt: '  --conversation' });
    assert.equal(spacedDashAgy.isError, true);

    assert.equal(launchedInputs.length, 0);
  } finally {
    await close();
  }
});

test('terminals_UndefinedStatusOrRenderedPrompt_FailsClosed', async () => {
  const chatTerminal = await terminals.launch({ file: process.execPath, args: ['-e', echoScript] }, repoWorkspaceFolder, 'claude');
  spawnedTerminals.push(chatTerminal);

  const readyDeadline = Date.now() + 3000;
  while (!chatTerminal.replay.includes('READY') && Date.now() < readyDeadline) {
    await new Promise<void>(resolveTick => setTimeout(resolveTick, 20));
  }

  const quietWithoutStatus = terminals.isTerminalQuiet(chatTerminal.pid, 0);
  assert.equal(quietWithoutStatus.isQuiet, false);
  assert.match(quietWithoutStatus.reason ?? '', /unknown/i);

  const sendWithoutStatus = await terminals.sendGuardedInput(chatTerminal.pid, 'hello', {
    quietMs: 0,
    checkLiveProcess: async () => ({ isLive: true, processName: 'claude.exe' }),
  });
  assert.equal(sendWithoutStatus.isSent, false);
  if (!sendWithoutStatus.isSent) {
    assert.match(sendWithoutStatus.reason, /unknown/i);
  }

  chatTerminal.replay = '\x1b]0;unterminated-osc-tail';
  chatTerminal.mirror.screen.reset();
  chatTerminal.mirror.screen.write('Do\x1b[1Cyou\x1b[1Cwant\x1b[1Cto\x1b[1Cproceed?');
  const cursorForwardBlocked = await terminals.sendGuardedInput(chatTerminal.pid, 'hello', {
    quietMs: 0,
    sessionStatus: 'idle',
    checkLiveProcess: async () => ({ isLive: true, processName: 'claude.exe' }),
  });
  assert.equal(cursorForwardBlocked.isSent, false);
  if (!cursorForwardBlocked.isSent) {
    assert.match(cursorForwardBlocked.reason, /permission|prompt/i);
  }

  chatTerminal.mirror.screen.reset();
  chatTerminal.replay = '';
});

test('foremanTools_TakeoverOrRevokedDelegationDuringAwait_RefusesSideEffect', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4410, now: () => clockMilliseconds });
  let firstClaim = await foremanLog.claimForeman({ sessionId: sessionOne });
  await foremanLog.setReadFileDelegated(true);
  const launchedInputs: ForemanLaunchInput[] = [];
  const interruptedPids: number[] = [];
  const killedPids: number[] = [];
  const decisions: Decision[] = [];
  const fakeTerminal = { pid: 32001, kind: 'claude' } as HostedTerminal;
  const requests: RequestView[] = [
    { requestId: 'req-read-race', from: 'agent-1', requestKind: 'read-file', text: 'read note', requestedAt: new Date(clockMilliseconds).toISOString(), status: 'pending', isPanelDecided: false, answers: [] },
  ];

  let listStoriesHook: (() => Promise<StoryState[]>) | undefined;
  let listSessionsHook: (() => Promise<SessionSummary[]>) | undefined;
  let listRequestsHook: (() => Promise<RequestView[]>) | undefined;
  const { client, close } = await createConnectedForemanClient({
    foremanLog,
    hostedChats: [makeHostedChat(childSessionOne, 32001)],
    terminalList: [fakeTerminal],
    listStories: async () => (listStoriesHook === undefined ? [makeStoryState()] : await listStoriesHook()),
    listSessions: async () => (listSessionsHook === undefined ? [makeSessionSummary(childSessionOne, 32001)] : await listSessionsHook()),
    listRequests: async () => (listRequestsHook === undefined ? requests : await listRequestsHook()),
    onLaunch: input => launchedInputs.push(input),
    onDecide: decision => decisions.push(decision),
    sendSoftInterrupt: async pid => {
      interruptedPids.push(pid);
      return { isSent: true };
    },
    killTerminal: async pid => {
      killedPids.push(pid);
      return { isKilled: true, isRefused: false, detail: `killed ${pid}` };
    },
  });

  try {
    listStoriesHook = async () => {
      await foremanLog.claimForeman({ sessionId: sessionTwo, force: true });
      return [makeStoryState()];
    };
    const startRace = await callJsonTool(client, 'start_session', {
      foremanToken: firstClaim.foremanToken,
      leaseEpoch: firstClaim.leaseEpoch,
      tool: 'claude',
      cwd: repoWorkspaceFolder,
      story: 'sample-story',
    });
    assert.equal(startRace.isError, true);
    assert.equal(launchedInputs.length, 0);

    firstClaim = await foremanLog.claimForeman({ sessionId: sessionOne, force: true });
    listStoriesHook = undefined;
    listSessionsHook = async () => {
      await foremanLog.claimForeman({ sessionId: sessionTwo, force: true });
      return [makeSessionSummary(childSessionOne, 32001)];
    };
    const sendRace = await callJsonTool(client, 'send_to_session', {
      foremanToken: firstClaim.foremanToken,
      leaseEpoch: firstClaim.leaseEpoch,
      target: childSessionOne,
      text: 'should not land',
    });
    assert.equal(sendRace.isError, true);
    assert.equal((await foremanLog.peekSessionInbox(childSessionOne)).length, 0);

    firstClaim = await foremanLog.claimForeman({ sessionId: sessionOne, force: true });
    const stopForceRace = await callJsonTool(client, 'stop_session', {
      foremanToken: firstClaim.foremanToken,
      leaseEpoch: firstClaim.leaseEpoch,
      target: childSessionOne,
      force: true,
    });
    assert.equal(stopForceRace.isError, true);
    assert.equal(killedPids.length, 0);

    firstClaim = await foremanLog.claimForeman({ sessionId: sessionOne, force: true });
    const stopSoftRace = await callJsonTool(client, 'stop_session', {
      foremanToken: firstClaim.foremanToken,
      leaseEpoch: firstClaim.leaseEpoch,
      target: childSessionOne,
    });
    assert.equal(stopSoftRace.isError, true);
    assert.equal(interruptedPids.length, 0);

    firstClaim = await foremanLog.claimForeman({ sessionId: sessionOne, force: true });
    listSessionsHook = undefined;
    await foremanLog.setReadFileDelegated(true);
    listRequestsHook = async () => {
      await foremanLog.setReadFileDelegated(false);
      return requests;
    };
    const delegationRace = await callJsonTool(client, 'answer_foreman_escalation', {
      foremanToken: firstClaim.foremanToken,
      leaseEpoch: firstClaim.leaseEpoch,
      story: 'sample-story',
      requestId: 'req-read-race',
      outcome: 'granted',
      text: 'ok',
    });
    assert.equal(delegationRace.isError, true);
    assert.equal(decisions.length, 0);

    await foremanLog.setReadFileDelegated(true);
    listRequestsHook = async () => {
      await foremanLog.claimForeman({ sessionId: sessionTwo, force: true });
      return requests;
    };
    const answerTakeoverRace = await callJsonTool(client, 'answer_foreman_escalation', {
      foremanToken: firstClaim.foremanToken,
      leaseEpoch: firstClaim.leaseEpoch,
      story: 'sample-story',
      requestId: 'req-read-race',
      outcome: 'granted',
      text: 'ok',
    });
    assert.equal(answerTakeoverRace.isError, true);
    assert.equal(decisions.length, 0);

    firstClaim = await foremanLog.claimForeman({ sessionId: sessionOne, force: true });
    await foremanLog.setReadFileDelegated(true);
    listRequestsHook = undefined;
    let storyReadCount = 0;
    listStoriesHook = async () => {
      storyReadCount += 1;
      return [makeStoryState({ isDone: storyReadCount >= 2 })];
    };
    const doneStoryRace = await callJsonTool(client, 'answer_foreman_escalation', {
      foremanToken: firstClaim.foremanToken,
      leaseEpoch: firstClaim.leaseEpoch,
      story: 'sample-story',
      requestId: 'req-read-race',
      outcome: 'granted',
      text: 'ok',
    });
    assert.equal(doneStoryRace.isError, true);
    assert.equal(decisions.length, 0);
  } finally {
    await close();
  }
});

test('handoff_IsHandoffInFlightAndUnboundPid_BlocksPtySend', async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['-e', "import('./src/server/handoff.ts').then(module => { console.log(JSON.stringify({ empty: module.isHandoffInFlight('sample-story'), undefinedStory: module.isHandoffInFlight(undefined, 12345) })); })"],
    { cwd: repoRoot, env: { ...process.env, AIHUB_PORT: '4499' } },
  );
  assert.deepEqual(JSON.parse(stdout.trim()), { empty: false, undefinedStory: false });

  const foremanLog = createForemanLogStore({ dataFolder, port: 4411, now: () => clockMilliseconds });
  const chatTerminal = await terminals.launch({ file: process.execPath, args: ['-e', echoScript] }, repoWorkspaceFolder, 'claude');
  spawnedTerminals.push(chatTerminal);
  const readyDeadline = Date.now() + 3000;
  while (!chatTerminal.replay.includes('READY') && Date.now() < readyDeadline) {
    await new Promise<void>(resolveTick => setTimeout(resolveTick, 20));
  }

  const checkedCalls: Array<{ story: string | undefined; pid: number }> = [];
  const { client, close } = await createConnectedForemanClient({
    foremanLog,
    sessions: [makeSessionSummary(childSessionOne, chatTerminal.pid)],
    hostedChats: [makeHostedChat(childSessionOne, chatTerminal.pid, { story: undefined })],
    terminalList: [chatTerminal],
    checkLiveProcess: async () => ({ isLive: true, processName: 'claude.exe' }),
    isHandoffInFlight: (story, pid) => {
      checkedCalls.push({ story, pid });
      return pid === chatTerminal.pid;
    },
  });
  try {
    const claimed = await callJsonTool<{ foremanToken: string; leaseEpoch: number }>(client, 'claim_foreman', { sessionId: sessionOne });
    const refused = await callJsonTool(client, 'send_to_session', {
      foremanToken: claimed.parsed!.foremanToken,
      leaseEpoch: claimed.parsed!.leaseEpoch,
      target: childSessionOne,
      mode: 'pty',
      quietMs: 0,
      text: 'blocked during handoff',
    });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /handoff/i);
    assert.deepEqual(checkedCalls, [{ story: undefined, pid: chatTerminal.pid }]);
  } finally {
    await close();
  }
});

test('killTerminalVerified_ReusedPidOrReplacedTerminal_RefusesTaskkill', async () => {
  const chatTerminal = await terminals.launch({ file: process.execPath, args: ['-e', echoScript] }, repoWorkspaceFolder, 'claude');
  spawnedTerminals.push(chatTerminal);
  const startTimeDeadline = Date.now() + 5000;
  while (chatTerminal.pidStartTime === undefined && Date.now() < startTimeDeadline) {
    await new Promise<void>(resolveTick => setTimeout(resolveTick, 50));
  }

  assert.ok(chatTerminal.pidStartTime !== undefined);
  const recordedStartTime = chatTerminal.pidStartTime;
  const mismatchedStartTime = '2020-01-01T00:00:00.000Z';
  let taskkillCalls = 0;
  const fakeTaskkill = async () => {
    taskkillCalls += 1;
    chatTerminal.pty.write('__QUIT__\r');
  };

  const replacedOutcome = await terminals.killTerminalVerified(chatTerminal.pid, 'replaced test', 'user_close', {
    expectedTerminal: { ...chatTerminal } as HostedTerminal,
    probeStartTime: async () => ({ status: 'running', startTime: recordedStartTime }),
    runTaskkill: fakeTaskkill,
  });
  assert.equal(replacedOutcome.isRefused, true);
  assert.equal(taskkillCalls, 0);

  const reusedOutcome = await terminals.killTerminalVerified(chatTerminal.pid, 'reused test', 'user_close', {
    expectedTerminal: chatTerminal,
    probeStartTime: async () => ({ status: 'running', startTime: mismatchedStartTime }),
    runTaskkill: fakeTaskkill,
  });
  assert.equal(reusedOutcome.isRefused, true);
  assert.equal(taskkillCalls, 0);

  const unknownOutcome = await terminals.killTerminalVerified(chatTerminal.pid, 'unknown test', 'user_close', {
    expectedTerminal: chatTerminal,
    probeStartTime: async () => ({ status: 'unknown', reason: 'probe error' }),
    runTaskkill: fakeTaskkill,
  });
  assert.equal(unknownOutcome.isRefused, true);
  assert.equal(taskkillCalls, 0);

  const goneOutcome = await terminals.killTerminalVerified(chatTerminal.pid, 'gone test', 'user_close', {
    expectedTerminal: chatTerminal,
    probeStartTime: async () => ({ status: 'gone' }),
    runTaskkill: fakeTaskkill,
  });
  assert.equal(goneOutcome.isRefused, false);
  assert.equal(goneOutcome.isKilled, false);
  assert.equal(taskkillCalls, 0);

  const foremanLog = createForemanLogStore({ dataFolder, port: 4412, now: () => clockMilliseconds });
  const { client, close } = await createConnectedForemanClient({
    foremanLog,
    sessions: [makeSessionSummary(childSessionOne, chatTerminal.pid)],
    hostedChats: [makeHostedChat(childSessionOne, chatTerminal.pid)],
    terminalList: [chatTerminal],
    probeStartTime: async () => ({ status: 'running', startTime: mismatchedStartTime }),
  });
  try {
    const claimed = await callJsonTool<{ foremanToken: string; leaseEpoch: number }>(client, 'claim_foreman', { sessionId: sessionOne });
    const mcpRefused = await callJsonTool(client, 'stop_session', {
      foremanToken: claimed.parsed!.foremanToken,
      leaseEpoch: claimed.parsed!.leaseEpoch,
      target: String(chatTerminal.pid),
      force: true,
    });
    assert.equal(mcpRefused.isError, true);
    assert.match(mcpRefused.text, /start time/i);
  } finally {
    await close();
  }

  const matchedOutcome = await terminals.killTerminalVerified(chatTerminal.pid, 'matched test', 'user_close', {
    expectedTerminal: chatTerminal,
    probeStartTime: async () => ({ status: 'running', startTime: recordedStartTime }),
    runTaskkill: fakeTaskkill,
  });
  assert.equal(matchedOutcome.isRefused, false);
  assert.equal(matchedOutcome.isKilled, true);
  assert.equal(taskkillCalls, 1);
});

test('foremanEscalations_GateQuestionBlockerAndCompleted_ArriveInInboxAndAnswerCleanly', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4413, now: () => clockMilliseconds });
  const claim = await foremanLog.claimForeman({ sessionId: sessionOne });
  await foremanLog.linkChild({
    childSessionId: childSessionOne,
    parentSessionId: sessionOne,
    pid: 66001,
    tool: 'claude',
    cwd: repoWorkspaceFolder,
    story: 'sample-story',
  }, { foremanToken: claim.foremanToken, leaseEpoch: claim.leaseEpoch });
  await foremanLog.postEscalation({
    kind: gateEscalationKind,
    story: 'sample-story',
    fromAgentId: childSessionOne,
    reason: 'Gate asked in story sample-story',
    untrustedPeerExcerpt: 'Plan gate awaiting approval',
  });

  const store = createFileStore({ dataFolder, port: 4413 });
  const statuses: LiveStatus[] = [
    { agentId: 'impl-esc', kind: 'headless', sessionId: childSessionOne, role: 'implementer', state: 'running', summary: 'working', startedAt: new Date(clockMilliseconds).toISOString() },
  ];
  const readStatuses = async () => statuses;
  const registered = await registerAgent(store, { story: 'sample-story', sessionId: childSessionOne, kind: 'headless', role: 'implementer', label: 'impl-esc', agentId: 'impl-esc' }, readStatuses);
  const storyFolder = join(storyRootFolder, 'sample-story');
  await mkdir(storyFolder, { recursive: true });
  const agentServer = createAgentMcpServer({
    store,
    readStatuses,
    readStoryFolder: async () => storyFolder,
    logStoryEvent: async () => undefined,
    onEscalation: async escalation => {
      await foremanLog.postEscalation(escalation);
    },
  });
  const [agentClientTransport, agentServerTransport] = InMemoryTransport.createLinkedPair();
  await agentServer.connect(agentServerTransport);
  const agentClient = new Client({ name: 'esc-agent-client', version: '0.0.0' });
  await agentClient.connect(agentClientTransport);
  try {
    await agentClient.callTool({ name: 'send_message', arguments: { token: registered.token, to: 'orchestrator', text: 'Question: which API shape should we use?' } });
    await agentClient.callTool({ name: 'send_message', arguments: { token: registered.token, to: 'orchestrator', text: 'blocked: build error outside slice 1' } });
    await agentClient.callTool({ name: 'report_progress', arguments: { token: registered.token, text: 'blocked: waiting on missing fixture' } });
    await agentClient.callTool({ name: 'report_progress', arguments: { token: registered.token, text: 'blocked: waiting on missing fixture' } });
    await agentClient.callTool({ name: 'request_access', arguments: { token: registered.token, kind: 'other', what: 'push branch', why: 'share', risk: 'public' } });
  } finally {
    await agentClient.close();
  }

  await foremanLog.handleTerminalExit(66001, 'exited');
  await foremanLog.handleTerminalExit(66001, 'exited');

  const requests: RequestView[] = [
    { requestId: 'req-read-ok', from: 'impl-esc', requestKind: 'read-file', text: 'read spec', requestedAt: new Date(clockMilliseconds).toISOString(), status: 'pending', isPanelDecided: false, answers: [] },
    { requestId: 'req-other-refused', from: 'impl-esc', requestKind: 'other', text: 'push branch', requestedAt: new Date(clockMilliseconds).toISOString(), status: 'pending', isPanelDecided: false, answers: [] },
  ];
  await foremanLog.setReadFileDelegated(true);
  const { client, close } = await createConnectedForemanClient({ foremanLog, requests });
  try {
    const inbox = await callJsonTool<{ items: { kind: string }[] }>(client, 'read_foreman_inbox', {
      foremanToken: claim.foremanToken,
      leaseEpoch: claim.leaseEpoch,
    });
    assert.equal(inbox.isError, false);
    const kinds = (inbox.parsed?.items ?? []).map(item => item.kind);
    assert.ok(kinds.includes('gate'));
    assert.ok(kinds.includes('question'));
    assert.ok(kinds.includes('blocker'));
    assert.equal(kinds.filter(kind => kind === 'completed').length, 1);

    const answered = await callJsonTool(client, 'answer_foreman_escalation', {
      foremanToken: claim.foremanToken,
      leaseEpoch: claim.leaseEpoch,
      story: 'sample-story',
      requestId: 'req-read-ok',
      outcome: 'granted',
      text: 'delegated read granted',
    });
    assert.equal(answered.isError, false);

    const refusedOther = await callJsonTool(client, 'answer_foreman_escalation', {
      foremanToken: claim.foremanToken,
      leaseEpoch: claim.leaseEpoch,
      story: 'sample-story',
      requestId: 'req-other-refused',
      outcome: 'granted',
      text: 'should refuse',
    });
    assert.equal(refusedOther.isError, true);
    assert.match(refusedOther.text, /panel/i);
  } finally {
    await close();
  }
});

test('reconcileChildLink_PendingPidAgyChild_UpdatesLinkToRealConversationId', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4414, now: () => clockMilliseconds });
  const claim = await foremanLog.claimForeman({ sessionId: sessionOne });
  const realAgyUuid = '55555555-5555-4555-8555-555555555555';
  await foremanLog.linkChild({
    childSessionId: 'pending-pid-77001',
    parentSessionId: sessionOne,
    pid: 77001,
    tool: 'agy',
    cwd: repoWorkspaceFolder,
    story: 'sample-story',
  }, { foremanToken: claim.foremanToken, leaseEpoch: claim.leaseEpoch });

  assert.equal(await foremanLog.reconcileChildLink(99999, realAgyUuid), false);
  assert.equal(await foremanLog.reconcileChildLink(77001, realAgyUuid), true);
  assert.equal(await foremanLog.reconcileChildLink(77001, realAgyUuid), false);

  const reloaded = createForemanLogStore({ dataFolder, port: 4414, now: () => clockMilliseconds });
  const snapshot = await reloaded.readSnapshot();
  assert.equal(snapshot.childLinks.length, 1);
  assert.equal(snapshot.childLinks[0].childSessionId, realAgyUuid);
  assert.equal(snapshot.childLinks[0].pid, 77001);
  assert.equal(snapshot.childLinks[0].parentSessionId, sessionOne);
});

test('startSession_TakeoverDuringLaunchSession_KillsOrphanedTabAndRethrows', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4415, now: () => clockMilliseconds });
  const firstClaim = await foremanLog.claimForeman({ sessionId: sessionOne });
  const killedPids: number[] = [];
  const fakeTerminal = { pid: 88001, kind: 'claude', parentSessionId: sessionOne } as HostedTerminal;
  const { client, close } = await createConnectedForemanClient({
    foremanLog,
    terminalList: [fakeTerminal],
    launchSession: async input => {
      await foremanLog.claimForeman({ sessionId: sessionTwo, force: true });
      return { pid: 88001, sessionId: childSessionOne, tool: input.tool, cwd: input.cwd };
    },
    killTerminal: async pid => {
      killedPids.push(pid);
      return { isKilled: true, isRefused: false, detail: `killed ${pid}` };
    },
  });
  try {
    const startResult = await callJsonTool(client, 'start_session', {
      foremanToken: firstClaim.foremanToken,
      leaseEpoch: firstClaim.leaseEpoch,
      tool: 'claude',
      cwd: repoWorkspaceFolder,
      story: 'sample-story',
    });
    assert.equal(startResult.isError, true);
    assert.match(startResult.text, /stale|mismatched|leaseEpoch/i);
    assert.deepEqual(killedPids, [88001]);
    assert.equal((await foremanLog.readSnapshot()).childLinks.length, 0);
  } finally {
    await close();
  }
});

test('reportProgress_AcrossSeparateAgentMcpServers_DeduplicatesBlockerEscalation', async () => {
  const escalations: { kind: string; untrustedPeerExcerpt: string }[] = [];
  const store = createFileStore({ dataFolder, port: 4416, now: () => clockMilliseconds });
  const statuses: LiveStatus[] = [
    { agentId: 'impl-dedupe-http', kind: 'headless', sessionId: childSessionOne, role: 'implementer', state: 'running', summary: 'working', startedAt: new Date(clockMilliseconds).toISOString() },
  ];
  const readStatuses = async () => statuses;
  const registered = await registerAgent(store, { story: 'sample-story', sessionId: childSessionOne, kind: 'headless', role: 'implementer', label: 'impl-dedupe-http', agentId: 'impl-dedupe-http' }, readStatuses);
  const storyFolder = join(storyRootFolder, 'sample-story');

  async function callReportProgressOnFreshServer(text: string): Promise<void> {
    const server = createAgentMcpServer({
      store,
      readStatuses,
      readStoryFolder: async () => storyFolder,
      logStoryEvent: async () => undefined,
      onEscalation: async escalation => {
        escalations.push({ kind: escalation.kind, untrustedPeerExcerpt: escalation.untrustedPeerExcerpt });
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'dedupe-client', version: '0.0.0' });
    await client.connect(clientTransport);
    try {
      await client.callTool({ name: 'report_progress', arguments: { token: registered.token, text } });
    } finally {
      await client.close();
      await server.close();
    }
  }

  await callReportProgressOnFreshServer('blocked: waiting on schema');
  await store.saveProgress('sample-story', 'impl-dedupe-http', 'cleared');
  clockMilliseconds += 20_000;
  await callReportProgressOnFreshServer('blocked: waiting on schema');
  assert.equal(escalations.length, 1);

  clockMilliseconds += 20_000;
  await callReportProgressOnFreshServer('blocked: waiting on different fixture');
  assert.equal(escalations.length, 2);
});

test('foremanLog_ChatterBurstAndCooldown_ProtectsCriticalEscalationsAndThrottlesRepeats', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4417, now: () => clockMilliseconds });
  await foremanLog.claimForeman({ sessionId: sessionOne });
  await foremanLog.claimForeman({ sessionId: sessionTwo, force: true });
  await foremanLog.postEscalation({
    kind: gateEscalationKind,
    story: 'sample-story',
    fromAgentId: sessionTwo,
    reason: 'critical gate waiting',
    untrustedPeerExcerpt: 'gate excerpt',
  });
  await foremanLog.postEscalation({
    kind: questionEscalationKind,
    story: 'sample-story',
    fromAgentId: 'agent-access',
    targetAgentId: 'panel',
    reason: 'Access request (other) awaiting approval in story sample-story',
    untrustedPeerExcerpt: 'what: push',
  });

  const firstBlocker = await foremanLog.postEscalation({
    kind: 'blocker',
    story: 'sample-story',
    fromAgentId: 'noisy-agent',
    targetAgentId: 'orchestrator',
    reason: 'blocker 1',
    untrustedPeerExcerpt: 'first',
  });
  const throttledBlocker = await foremanLog.postEscalation({
    kind: 'blocker',
    story: 'sample-story',
    fromAgentId: 'noisy-agent',
    targetAgentId: 'orchestrator',
    reason: 'blocker 2',
    untrustedPeerExcerpt: 'second',
  });
  assert.ok(firstBlocker !== undefined);
  assert.equal(throttledBlocker, undefined);

  clockMilliseconds += 16_000;
  const afterCooldownBlocker = await foremanLog.postEscalation({
    kind: 'blocker',
    story: 'sample-story',
    fromAgentId: 'noisy-agent',
    targetAgentId: 'orchestrator',
    reason: 'blocker 3',
    untrustedPeerExcerpt: 'third',
  });
  assert.ok(afterCooldownBlocker !== undefined);

  for (let index = 1; index <= 240; index += 1) {
    await foremanLog.postEscalation({
      kind: index % 2 === 0 ? 'question' : 'blocker',
      story: 'sample-story',
      fromAgentId: `chatter-${index}`,
      targetAgentId: 'orchestrator',
      reason: `chatter-${index}`,
      untrustedPeerExcerpt: `msg-${index}`,
    });
  }

  const escalations = await foremanLog.peekEscalations();
  assert.equal(escalations.length, 200);
  assert.ok(escalations.some(item => item.kind === 'foreman_takeover'));
  assert.ok(escalations.some(item => item.kind === 'gate' && item.reason === 'critical gate waiting'));
  assert.ok(escalations.some(item => item.kind === 'question' && item.targetAgentId === 'panel'));
});

test('reconcileChildLink_InvalidEndedSelfParentOrExistingTarget_RefusesReparenting', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4418, now: () => clockMilliseconds, endedSessionTtlMilliseconds: 1000 });
  const claim = await foremanLog.claimForeman({ sessionId: sessionOne });
  const existingChildUuid = '66666666-6666-4666-8666-666666666666';
  const candidateUuid = '77777777-7777-4777-8777-777777777777';

  await foremanLog.linkChild({
    childSessionId: existingChildUuid,
    parentSessionId: sessionOne,
    pid: 77101,
    tool: 'claude',
    cwd: repoWorkspaceFolder,
    story: 'sample-story',
  }, { foremanToken: claim.foremanToken, leaseEpoch: claim.leaseEpoch });
  await foremanLog.linkChild({
    childSessionId: 'pending-pid-77102',
    parentSessionId: sessionOne,
    pid: 77102,
    tool: 'agy',
    cwd: repoWorkspaceFolder,
    story: 'sample-story',
  }, { foremanToken: claim.foremanToken, leaseEpoch: claim.leaseEpoch });
  await foremanLog.linkChild({
    childSessionId: 'pending-pid-77103',
    parentSessionId: sessionOne,
    pid: 77103,
    tool: 'agy',
    cwd: repoWorkspaceFolder,
    story: 'sample-story',
  }, { foremanToken: claim.foremanToken, leaseEpoch: claim.leaseEpoch });

  assert.equal(await foremanLog.reconcileChildLink(0, candidateUuid), false);
  assert.equal(await foremanLog.reconcileChildLink(-5, candidateUuid), false);
  assert.equal(await foremanLog.reconcileChildLink(77102.5, candidateUuid), false);
  assert.equal(await foremanLog.reconcileChildLink(77102, 'not-a-uuid'), false);
  assert.equal(await foremanLog.reconcileChildLink(77102, sessionOne), false);
  assert.equal(await foremanLog.reconcileChildLink(77102, existingChildUuid), false);

  await foremanLog.handleTerminalExit(77103, 'exited');
  assert.equal(await foremanLog.reconcileChildLink(77103, candidateUuid), false);

  clockMilliseconds += 2000;
  await foremanLog.evictEndedSessionInboxes();
  assert.equal(await foremanLog.reconcileChildLink(77103, candidateUuid), false);
  const snapshot = await foremanLog.readSnapshot();
  assert.equal(snapshot.childLinks.some(link => link.childSessionId === 'pending-pid-77103'), false);
  assert.equal(snapshot.childLinks.some(link => link.childSessionId === candidateUuid), false);
});

test('startSession_CleanupWithNoMatchingChildTerminal_RefusesToKill', async () => {
  const cases: { label: string; terminals: HostedTerminal[]; pid: number }[] = [
    { label: 'shell', terminals: [{ pid: 88101, kind: 'shell', parentSessionId: sessionOne } as HostedTerminal], pid: 88101 },
    { label: 'other-parent', terminals: [{ pid: 88102, kind: 'claude', parentSessionId: sessionTwo } as HostedTerminal], pid: 88102 },
    { label: 'missing', terminals: [], pid: 88103 },
    { label: 'self-pid', terminals: [{ pid: 99999, kind: 'claude', parentSessionId: sessionOne } as HostedTerminal], pid: 99999 },
  ];

  for (const [index, testCase] of cases.entries()) {
    const foremanLog = createForemanLogStore({ dataFolder, port: 4420 + index, now: () => clockMilliseconds });
    const firstClaim = await foremanLog.claimForeman({ sessionId: sessionOne });
    const killedPids: number[] = [];
    const { client, close } = await createConnectedForemanClient({
      foremanLog,
      terminalList: testCase.terminals,
      selfPid: 99999,
      launchSession: async input => {
        await foremanLog.claimForeman({ sessionId: sessionTwo, force: true });
        return { pid: testCase.pid, sessionId: childSessionOne, tool: input.tool, cwd: input.cwd };
      },
      killTerminal: async pid => {
        killedPids.push(pid);
        return { isKilled: true, isRefused: false, detail: `killed ${pid}` };
      },
    });
    try {
      const result = await callJsonTool(client, 'start_session', {
        foremanToken: firstClaim.foremanToken,
        leaseEpoch: firstClaim.leaseEpoch,
        tool: 'claude',
        cwd: repoWorkspaceFolder,
        story: 'sample-story',
      });
      assert.equal(result.isError, true, testCase.label);
      assert.match(result.text, /no matching child terminal/i, testCase.label);
      assert.deepEqual(killedPids, [], testCase.label);
    } finally {
      await close();
    }
  }

  const pinnedForemanLog = createForemanLogStore({ dataFolder, port: 4429, now: () => clockMilliseconds });
  const pinnedClaim = await pinnedForemanLog.claimForeman({ sessionId: sessionOne });
  const pinnedTerminal = { pid: 88104, kind: 'claude', parentSessionId: sessionOne } as HostedTerminal;
  let capturedExpectedTerminal: HostedTerminal | undefined;
  const { client, close } = await createConnectedForemanClient({
    foremanLog: pinnedForemanLog,
    terminalList: [],
    launchSession: async input => {
      await pinnedForemanLog.claimForeman({ sessionId: sessionTwo, force: true });
      return { pid: 88104, sessionId: childSessionOne, tool: input.tool, cwd: input.cwd, terminal: pinnedTerminal };
    },
    killTerminal: async (pid, _reason, _cause, options) => {
      capturedExpectedTerminal = options?.expectedTerminal;
      return { isKilled: true, isRefused: false, detail: `killed ${pid}` };
    },
  });
  try {
    const pinnedResult = await callJsonTool(client, 'start_session', {
      foremanToken: pinnedClaim.foremanToken,
      leaseEpoch: pinnedClaim.leaseEpoch,
      tool: 'claude',
      cwd: repoWorkspaceFolder,
      story: 'sample-story',
    });
    assert.equal(pinnedResult.isError, true);
    assert.equal(capturedExpectedTerminal, pinnedTerminal);
  } finally {
    await close();
  }
});

test('buildClaudeStartArgs_WithModel_PrependsModelFlag', () => {
  assert.deepEqual(buildClaudeStartArgs(childSessionOne, undefined, 'opus'), ['--model', 'opus', '--session-id', childSessionOne]);
  assert.deepEqual(buildClaudeStartArgs(childSessionOne, 'Inspect slice 1', 'sonnet'), ['--model', 'sonnet', '--session-id', childSessionOne, '--', 'Inspect slice 1']);
});

test('chooseBalancedSessionTool_CountsAndTieBreak_SpreadsLoadAcrossTools', () => {
  const foremanAgyChat = makeHostedChat(sessionOne, 40001, { tool: 'agy', isForeman: true });
  const foremanClaudeChat = makeHostedChat(sessionTwo, 40002, { tool: 'claude', isForeman: true });
  const claudeChildOne = makeHostedChat(childSessionOne, 40011, { tool: 'claude', parentSessionId: sessionOne });
  const claudeChildTerminal = { pid: 40011, kind: 'claude', parentSessionId: sessionOne } as HostedTerminal;
  const agyChildOne = makeHostedChat(parentSessionOne, 40012, { tool: 'agy', parentSessionId: sessionTwo });
  const agyChildTerminal = { pid: 40012, kind: 'agy', parentSessionId: sessionTwo } as HostedTerminal;
  const lostAgyChild = makeHostedChat(undefined, 40013, { tool: 'agy', state: 'lost', parentSessionId: sessionOne });
  const shellTerminal = { pid: 40014, kind: 'shell', parentSessionId: sessionOne } as HostedTerminal;
  const visibleAgentTerminal = { pid: 40015, kind: 'agy', agentId: 'agent-1', parentSessionId: sessionOne } as HostedTerminal;

  assert.equal(
    chooseBalancedSessionTool([foremanAgyChat, lostAgyChild], [shellTerminal, visibleAgentTerminal], [makeSessionSummary(sessionOne, 40001, { tool: 'agy' })], sessionOne, 'agy'),
    'claude',
  );
  assert.equal(
    chooseBalancedSessionTool([foremanClaudeChat], [], [makeSessionSummary(sessionTwo, 40002, { tool: 'claude' })], sessionTwo, 'claude'),
    'agy',
  );
  assert.equal(
    chooseBalancedSessionTool([foremanAgyChat, claudeChildOne], [claudeChildTerminal], [makeSessionSummary(sessionOne, 40001, { tool: 'agy' })], sessionOne, 'claude'),
    'agy',
  );
  assert.equal(
    chooseBalancedSessionTool([foremanClaudeChat, agyChildOne], [agyChildTerminal], [makeSessionSummary(sessionTwo, 40002, { tool: 'claude' })], sessionTwo, 'agy'),
    'claude',
  );
  assert.equal(
    chooseBalancedSessionTool([], [], [], sessionOne, 'agy'),
    'agy',
  );
  assert.equal(
    chooseBalancedSessionTool([], [], [], sessionOne, 'claude'),
    'claude',
  );
});

test('startSession_AutoToolAndModelAllowList_BalancesAndRefusesInvalidModel', async () => {
  assert.deepEqual(foremanSessionModels.claude, ['opus', 'sonnet', 'haiku']);
  assert.deepEqual(foremanSessionModels.agy, ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low', 'gemini-3.8-flash-high', 'gemini-3.8-flash-low']);
  validateSessionModel('claude', 'opus');
  validateSessionModel('agy', 'gemini-4-hydrogen-high');
  assert.throws(() => validateSessionModel('claude', '--dangerously-skip-permissions'), CommsRefusedError);
  assert.throws(() => validateSessionModel('agy', 'opus'), CommsRefusedError);

  const foremanLog = createForemanLogStore({ dataFolder, port: 4430, now: () => clockMilliseconds });
  const hostedChats: HostedChat[] = [
    makeHostedChat(sessionOne, 45001, { tool: 'agy', isForeman: true }),
    makeHostedChat(childSessionOne, 45002, { tool: 'claude', parentSessionId: sessionOne }),
    makeHostedChat(undefined, 45003, { tool: 'agy', state: 'lost', parentSessionId: sessionOne }),
  ];
  const terminalList: HostedTerminal[] = [
    { pid: 45001, kind: 'agy' } as HostedTerminal,
    { pid: 45002, kind: 'claude', parentSessionId: sessionOne } as HostedTerminal,
  ];
  const sessions: SessionSummary[] = [
    makeSessionSummary(sessionOne, 45001, { tool: 'agy' }),
    makeSessionSummary(childSessionOne, 45002, { tool: 'claude' }),
  ];
  const launchedInputs: ForemanLaunchInput[] = [];
  let nextPid = 46000;
  const { client, close } = await createConnectedForemanClient({
    foremanLog,
    hostedChats,
    terminalList,
    sessions,
    readDefaultChatTool: async () => 'claude',
    launchSession: async input => {
      launchedInputs.push(input);
      nextPid += 1;
      hostedChats.push(makeHostedChat(undefined, nextPid, { tool: input.tool, parentSessionId: input.parentSessionId }));
      terminalList.push({ pid: nextPid, kind: input.tool, parentSessionId: input.parentSessionId } as HostedTerminal);
      return { pid: nextPid, tool: input.tool, cwd: input.cwd, ...(input.model === undefined ? {} : { model: input.model }) };
    },
  });

  try {
    const claimed = await callJsonTool<{ foremanToken: string; leaseEpoch: number }>(client, 'claim_foreman', { sessionId: sessionOne });
    const auth = { foremanToken: claimed.parsed!.foremanToken, leaseEpoch: claimed.parsed!.leaseEpoch };

    const listed = await callJsonTool<{ activeChildCounts: { claude: number; agy: number } }>(client, 'list_sessions', {});
    assert.equal(listed.isError, false);
    assert.deepEqual(listed.parsed!.activeChildCounts, { claude: 1, agy: 0 });

    const autoInvalidModel = await callJsonTool(client, 'start_session', { ...auth, tool: 'auto', cwd: repoWorkspaceFolder, model: 'opus' });
    assert.equal(autoInvalidModel.isError, true);

    const autoInvalidPrompt = await callJsonTool(client, 'start_session', { ...auth, tool: 'auto', cwd: repoWorkspaceFolder, prompt: '/run-story sample-story' });
    assert.equal(autoInvalidPrompt.isError, true);

    const flagLikeModel = await callJsonTool(client, 'start_session', { ...auth, tool: 'claude', cwd: repoWorkspaceFolder, model: '--dangerously-skip-permissions' });
    assert.equal(flagLikeModel.isError, true);

    const firstAuto = await callJsonTool<{ tool: string; model?: string }>(client, 'start_session', { ...auth, tool: 'auto', cwd: repoWorkspaceFolder, model: 'gemini-4-hydrogen-high' });
    assert.equal(firstAuto.isError, false);
    assert.equal(firstAuto.parsed!.tool, 'agy');
    assert.equal(firstAuto.parsed!.model, 'gemini-4-hydrogen-high');

    const secondAuto = await callJsonTool<{ tool: string; model?: string }>(client, 'start_session', { ...auth, tool: 'auto', cwd: repoWorkspaceFolder, model: 'opus' });
    assert.equal(secondAuto.isError, false);
    assert.equal(secondAuto.parsed!.tool, 'claude');
    assert.equal(secondAuto.parsed!.model, 'opus');

    const listedAfter = await callJsonTool<{ activeChildCounts: { claude: number; agy: number } }>(client, 'list_sessions', {});
    assert.equal(listedAfter.isError, false);
    assert.deepEqual(listedAfter.parsed!.activeChildCounts, { claude: 2, agy: 1 });
    assert.deepEqual(launchedInputs.map(input => ({ tool: input.tool, model: input.model })), [
      { tool: 'agy', model: 'gemini-4-hydrogen-high' },
      { tool: 'claude', model: 'opus' },
    ]);
  } finally {
    await close();
  }
});

test('chooseBalancedSessionTool_StandaloneOrDeadHostedChats_ExcludedFromCountsAndAutoPick', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4431, now: () => clockMilliseconds });
  const hostedChats: HostedChat[] = [
    makeHostedChat(undefined, 47001, { tool: 'agy', parentSessionId: sessionTwo }),
    makeHostedChat(sessionTwo, 47002, { tool: 'claude', parentSessionId: undefined }),
    makeHostedChat(childSessionOne, 47003, { tool: 'claude', state: 'live', parentSessionId: sessionOne }),
  ];
  const terminalList: HostedTerminal[] = [
    { pid: 47001, kind: 'agy', parentSessionId: sessionTwo } as HostedTerminal,
    { pid: 47002, kind: 'claude' } as HostedTerminal,
  ];
  const sessions: SessionSummary[] = [
    makeSessionSummary(sessionOne, 47001, { tool: 'agy' }),
    makeSessionSummary(sessionTwo, 47002, { tool: 'claude' }),
  ];

  assert.equal(
    chooseBalancedSessionTool(hostedChats, terminalList, sessions, sessionOne, 'agy'),
    'claude',
  );

  const launchedInputs: ForemanLaunchInput[] = [];
  const { client, close } = await createConnectedForemanClient({
    foremanLog,
    hostedChats,
    terminalList,
    sessions,
    readDefaultChatTool: async () => 'agy',
    onLaunch: input => launchedInputs.push(input),
  });
  try {
    const claimed = await callJsonTool<{ foremanToken: string; leaseEpoch: number }>(client, 'claim_foreman', { sessionId: sessionOne });
    const listed = await callJsonTool<{ activeChildCounts: { claude: number; agy: number } }>(client, 'list_sessions', {});
    assert.equal(listed.isError, false);
    assert.deepEqual(listed.parsed!.activeChildCounts, { claude: 0, agy: 0 });

    const launched = await callJsonTool<{ tool: string }>(client, 'start_session', {
      foremanToken: claimed.parsed!.foremanToken,
      leaseEpoch: claimed.parsed!.leaseEpoch,
      tool: 'auto',
      cwd: repoWorkspaceFolder,
    });
    assert.equal(launched.isError, false);
    assert.equal(launched.parsed!.tool, 'claude');
    assert.equal(launchedInputs.length, 1);
    assert.equal(launchedInputs[0].tool, 'claude');
  } finally {
    await close();
  }
});

test('startSession_ConcurrentAutoCalls_SplitAcrossClaudeAndAgy', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4432, now: () => clockMilliseconds });
  const hostedChats: HostedChat[] = [
    makeHostedChat(sessionOne, 48001, { tool: 'agy', isForeman: true }),
  ];
  const terminalList: HostedTerminal[] = [
    { pid: 48001, kind: 'agy' } as HostedTerminal,
  ];
  const sessions: SessionSummary[] = [
    makeSessionSummary(sessionOne, 48001, { tool: 'agy' }),
  ];
  const launchResolvers: Array<() => void> = [];
  let nextPid = 48100;
  let shouldFailLaunch = false;
  const { client, close } = await createConnectedForemanClient({
    foremanLog,
    hostedChats,
    terminalList,
    sessions,
    readDefaultChatTool: async () => 'agy',
    launchSession: async input => {
      if (shouldFailLaunch) {
        throw new Error('simulated launch failure');
      }

      await new Promise<void>(resolveLaunch => {
        launchResolvers.push(resolveLaunch);
        if (launchResolvers.length === 2) {
          for (const release of launchResolvers) {
            release();
          }
        }
      });
      nextPid += 1;
      hostedChats.push(makeHostedChat(undefined, nextPid, { tool: input.tool, parentSessionId: input.parentSessionId }));
      terminalList.push({ pid: nextPid, kind: input.tool, parentSessionId: input.parentSessionId } as HostedTerminal);
      return { pid: nextPid, tool: input.tool, cwd: input.cwd };
    },
  });

  try {
    const claimed = await callJsonTool<{ foremanToken: string; leaseEpoch: number }>(client, 'claim_foreman', { sessionId: sessionOne });
    const auth = { foremanToken: claimed.parsed!.foremanToken, leaseEpoch: claimed.parsed!.leaseEpoch };

    const [firstResult, secondResult] = await Promise.all([
      callJsonTool<{ tool: string }>(client, 'start_session', { ...auth, tool: 'auto', cwd: repoWorkspaceFolder }),
      callJsonTool<{ tool: string }>(client, 'start_session', { ...auth, tool: 'auto', cwd: repoWorkspaceFolder }),
    ]);
    assert.equal(firstResult.isError, false);
    assert.equal(secondResult.isError, false);
    assert.deepEqual([firstResult.parsed!.tool, secondResult.parsed!.tool].sort(), ['agy', 'claude']);

    shouldFailLaunch = true;
    const failedResult = await callJsonTool(client, 'start_session', { ...auth, tool: 'auto', cwd: repoWorkspaceFolder });
    assert.equal(failedResult.isError, true);

    shouldFailLaunch = false;
    launchResolvers.length = 0;
    const [thirdResult, fourthResult] = await Promise.all([
      callJsonTool<{ tool: string }>(client, 'start_session', { ...auth, tool: 'auto', cwd: repoWorkspaceFolder }),
      callJsonTool<{ tool: string }>(client, 'start_session', { ...auth, tool: 'auto', cwd: repoWorkspaceFolder }),
    ]);
    assert.equal(thirdResult.isError, false);
    assert.equal(fourthResult.isError, false);
    assert.deepEqual([thirdResult.parsed!.tool, fourthResult.parsed!.tool].sort(), ['agy', 'claude']);
  } finally {
    await close();
  }
});

test('startSession_OversizedModel_RefusedAndTruncated', async () => {
  const oversizedModel = `${'a'.repeat(100)}\x1b[31m`;
  assert.throws(
    () => validateSessionModel('claude', oversizedModel),
    error => {
      assert.ok(error instanceof CommsRefusedError);
      assert.equal(error.message.includes('a'.repeat(65)), false);
      assert.equal(error.message.includes('\x1b'), false);
      assert.equal(error.message.includes('a'.repeat(64)), true);
      return true;
    },
  );

  const foremanLog = createForemanLogStore({ dataFolder, port: 4433, now: () => clockMilliseconds });
  const launchedInputs: ForemanLaunchInput[] = [];
  const { client, close } = await createConnectedForemanClient({
    foremanLog,
    onLaunch: input => launchedInputs.push(input),
  });
  try {
    const claimed = await callJsonTool<{ foremanToken: string; leaseEpoch: number }>(client, 'claim_foreman', { sessionId: sessionOne });
    const rejected = await callJsonTool(client, 'start_session', {
      foremanToken: claimed.parsed!.foremanToken,
      leaseEpoch: claimed.parsed!.leaseEpoch,
      tool: 'claude',
      cwd: repoWorkspaceFolder,
      model: 'm'.repeat(65),
    });
    assert.equal(rejected.isError, true);
    assert.equal(launchedInputs.length, 0);
  } finally {
    await close();
  }
});
