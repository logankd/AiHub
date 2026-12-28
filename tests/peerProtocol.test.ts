import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import express from 'express';
import { CommsRefusedError, orchestratorName } from '../src/server/agentComms.ts';
import type { AgentIdentity, CommsItem } from '../src/server/agentComms.ts';
import { createFileStore } from '../src/server/agentCommsFile.ts';
import { registerAgent } from '../src/server/agentIdentity.ts';
import type { LiveStatus } from '../src/server/agentIdentity.ts';
import { createAgentInboxHandler, createAgentMcpServer } from '../src/server/mcpAgent.ts';
import { checkPeerRoute, checkPlanContractMutation, findWaitCycle, foldPeerState } from '../src/server/peerProtocol.ts';
import type { PeerEscalation } from '../src/server/peerProtocol.ts';
import { isQuestionText } from '../src/server/requestText.ts';
import { createWaitBus, storyRecipientWaitKey } from '../src/server/waitBus.ts';
import { createTempStory } from './helpers/tempStory.ts';
import type { TempStory } from './helpers/tempStory.ts';

const execFileAsync = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, '..');
const waitPeerScriptPath = join(repoRoot, 'scripts', 'wait-peer-reply.ts');

let tempStory: TempStory;
let clockMilliseconds: number;

beforeEach(async () => {
  tempStory = await createTempStory();
  clockMilliseconds = Date.parse('2026-01-01T12:00:00Z');
});

afterEach(async () => {
  await tempStory.cleanup();
});

function createIdentity(agentId: string, role: string, label: string, overrides: Partial<AgentIdentity> = {}): AgentIdentity {
  return {
    agentId,
    story: 'sample-story',
    sessionId: 'sample-session',
    kind: 'subagent',
    role,
    label,
    tokenHash: `hash-${agentId}`,
    registeredAt: '2026-01-01T12:00:00Z',
    ...overrides,
  };
}

function createRunningStatus(agentId: string, role: string, state = 'running'): LiveStatus {
  return {
    agentId,
    kind: 'headless',
    sessionId: 'sample-session',
    role,
    state,
    summary: `summary-${agentId}`,
    startedAt: '2026-01-01T12:00:00Z',
  };
}

test('foldPeerState_FromJournalEvents_ReconstructsEdgesAndHopsWithSidecarUnchanged', async () => {
  const escalations: PeerEscalation[] = [];
  const store = createFileStore({
    dataFolder: tempStory.dataFolder,
    port: 1,
    now: () => clockMilliseconds,
    onEscalation: async escalation => {
      escalations.push(escalation);
    },
  });

  await store.registerWait(tempStory.storyRef, {
    from: 'impl-a',
    to: 'impl-b',
    topic: 'schema',
    timeoutMs: 30_000,
    isTargetLive: async () => true,
  });
  await store.sendPeerMessage(tempStory.storyRef, { from: 'impl-a', to: 'impl-b', text: 'first hop' });
  await store.emitContractReady(tempStory.storyRef, { from: 'impl-b', to: 'impl-a', contract: 'schema-v1', topic: 'schema', slice: 5, text: 'ready' });
  await store.registerWait(tempStory.storyRef, {
    from: 'impl-b',
    to: 'impl-c',
    topic: 'api',
    timeoutMs: 30_000,
    isTargetLive: async () => true,
  });
  await store.flushSidecar('test flush');

  const peerState = await store.readPeerState(tempStory.storyRef);
  assert.equal(peerState.activeWaits.length, 1);
  assert.equal(peerState.activeWaits[0].from, 'impl-b');
  assert.equal(peerState.activeWaits[0].to, 'impl-c');
  assert.equal(peerState.resolvedWaits.length, 1);
  assert.equal(peerState.resolvedWaits[0].outcome, 'contract_ready');
  assert.equal(peerState.contracts.length, 1);
  assert.equal(peerState.contracts[0].contract, 'schema-v1');
  assert.deepEqual(peerState.hopCountsByThread, { 'pair:impl-a:impl-b': 1 });
  assert.equal(escalations.length, 0);

  const sidecarRaw = await readFile(join(tempStory.dataFolder, 'agent-comms-1.json'), 'utf8').catch(() => undefined);
  assert.equal(sidecarRaw, undefined);

  await store.saveProgress('sample-story', 'impl-a', 'working');
  await store.flushSidecar('persist sidecar');
  const sidecar = JSON.parse(await readFile(join(tempStory.dataFolder, 'agent-comms-1.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(sidecar).toSorted(), ['agents', 'cursors', 'progress']);

  const foldedDirect = foldPeerState(await store.readItems(tempStory.storyRef));
  assert.deepEqual(foldedDirect.activeWaits, peerState.activeWaits);
  assert.deepEqual(foldedDirect.hopCountsByThread, peerState.hopCountsByThread);
});

test('checkPeerRoute_OwnershipAndOffLanePairs_EnforcesMatrixWithHint', () => {
  const scout = createIdentity('scout-1', 'rs-scout', 'scout-1');
  const implOne = createIdentity('impl-1', 'rs-implementer', 'implementer-1', { slice: 1 });
  const implTwo = createIdentity('impl-2', 'rs-implementer', 'implementer-2', { slice: 2 });
  const testerOwned = createIdentity('tester-owned', 'rs-slice-tester', 'slice-tester-a', { ownerAgentId: 'impl-2' });
  const testerSlice = createIdentity('tester-slice', 'rs-slice-tester', 'slice-tester-b', { slice: 1 });
  const testerLabel = createIdentity('tester-label', 'rs-verifier', 'verifier-2');
  const testerAmbiguous = createIdentity('tester-amb', 'rs-test-updater', 'test-updater');
  const reviewer = createIdentity('rev-1', 'rs-reviewer', 'reviewer-1');
  const storyAgents = [scout, implOne, implTwo, testerOwned, testerSlice, testerLabel, testerAmbiguous, reviewer];
  const liveAgentIds = new Set(storyAgents.map(agent => agent.agentId));

  assert.equal(checkPeerRoute(scout, orchestratorName, storyAgents, liveAgentIds).isAllowed, true);
  assert.equal(checkPeerRoute(reviewer, scout, storyAgents, liveAgentIds).isAllowed, true);
  assert.equal(checkPeerRoute(implOne, implTwo, storyAgents, liveAgentIds).isAllowed, true);
  assert.equal(checkPeerRoute(testerOwned, implTwo, storyAgents, liveAgentIds).isAllowed, true);
  assert.equal(checkPeerRoute(testerOwned, implOne, storyAgents, liveAgentIds).isAllowed, false);
  assert.equal(checkPeerRoute(testerSlice, implOne, storyAgents, liveAgentIds).isAllowed, true);
  assert.equal(checkPeerRoute(testerSlice, implTwo, storyAgents, liveAgentIds).isAllowed, false);
  assert.equal(checkPeerRoute(testerLabel, implTwo, storyAgents, liveAgentIds).isAllowed, true);
  assert.equal(checkPeerRoute(testerLabel, implOne, storyAgents, liveAgentIds).isAllowed, false);

  const ambiguousResult = checkPeerRoute(testerAmbiguous, implOne, storyAgents, liveAgentIds);
  assert.equal(ambiguousResult.isAllowed, false);
  assert.match(ambiguousResult.reason, /implementer-1/);
  assert.match(ambiguousResult.reason, /implementer-2/);

  const soleLiveIds = new Set(['tester-amb', 'impl-1']);
  assert.equal(checkPeerRoute(testerAmbiguous, implOne, [testerAmbiguous, implOne], soleLiveIds).isAllowed, true);

  const offLaneResult = checkPeerRoute(scout, implOne, storyAgents, liveAgentIds);
  assert.equal(offLaneResult.isAllowed, false);
  assert.match(offLaneResult.reason, /Allowed targets:.*scout.*orchestrator/);

  assert.match(checkPlanContractMutation('Please modify the plan.md contract for slice 5.') ?? '', /sign-off/);
  assert.equal(checkPlanContractMutation('We cannot modify the plan.md contract without approval.'), undefined);
});

test('sendMessage_ThirdHopInAtomicChain_RefusedAndEscalatedWithTruncatedExcerpt', async () => {
  const escalations: PeerEscalation[] = [];
  const store = createFileStore({
    dataFolder: tempStory.dataFolder,
    port: 1,
    now: () => clockMilliseconds,
    onEscalation: async escalation => {
      escalations.push(escalation);
    },
  });

  const first = await store.sendPeerMessage(tempStory.storyRef, { from: 'impl-1', to: 'impl-2', text: 'hop 1 question' });
  const second = await store.sendPeerMessage(tempStory.storyRef, { from: 'impl-2', to: 'impl-1', text: 'hop 2 answer' });
  const longText = `third\n\t${'x'.repeat(500)}`;
  const third = await store.sendPeerMessage(tempStory.storyRef, { from: 'impl-1', to: 'impl-2', text: longText });

  assert.equal(first.status, 'sent');
  assert.equal(first.hop, 1);
  assert.equal(second.status, 'sent');
  assert.equal(second.hop, 2);
  assert.equal(third.status, 'escalated');
  assert.equal(third.usedHops, 2);
  assert.equal(third.untrustedPeerExcerpt.length, 300);
  assert.equal(third.untrustedPeerExcerpt.includes('\n'), false);
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0].kind, 'hop_cap');

  const orchestratorUnread = await store.peekUnread(tempStory.storyRef, orchestratorName);
  assert.equal(orchestratorUnread.length, 1);
  assert.equal(isQuestionText(orchestratorUnread[0].text), true);
  assert.match(orchestratorUnread[0].text, /untrustedPeerExcerpt:/);
});

test('registerWait_ConcurrentMutualWaits_DetectsCycleAtomically', async () => {
  const escalations: PeerEscalation[] = [];
  const store = createFileStore({
    dataFolder: tempStory.dataFolder,
    port: 1,
    now: () => clockMilliseconds,
    onEscalation: async escalation => {
      escalations.push(escalation);
    },
  });

  const [first, second] = await Promise.all([
    store.registerWait(tempStory.storyRef, { from: 'impl-a', to: 'impl-b', topic: 'types', timeoutMs: 30_000, isTargetLive: async () => true }),
    store.registerWait(tempStory.storyRef, { from: 'impl-b', to: 'impl-a', topic: 'routes', timeoutMs: 30_000, isTargetLive: async () => true }),
  ]);

  const outcomes = [first.status, second.status].toSorted();
  assert.deepEqual(outcomes, ['deadlock', 'waiting']);
  const deadlockResult = first.status === 'deadlock' ? first : second;
  assert.equal(deadlockResult.status, 'deadlock');
  if (deadlockResult.status === 'deadlock') {
    assert.equal(deadlockResult.cycle.length, 3);
    assert.equal(deadlockResult.affectedWaitIds.length, 2);
  }

  const peerState = await store.readPeerState(tempStory.storyRef);
  assert.equal(peerState.activeWaits.length, 0);
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0].kind, 'deadlock');

  const threeNodeCycle = findWaitCycle(
    [
      { waitId: 'w1', from: 'A', to: 'B', topic: 't1', timeoutMs: 1000, registeredAt: '2026-01-01T12:00:00Z', itemId: 'i1' },
      { waitId: 'w2', from: 'B', to: 'C', topic: 't2', timeoutMs: 1000, registeredAt: '2026-01-01T12:00:00Z', itemId: 'i2' },
    ],
    'C',
    'A',
  );
  assert.deepEqual(threeNodeCycle, ['A', 'B', 'C', 'A']);
});

test('registerWait_DeadTargetAndDuplicateWait_ReturnsImmediatelyAndDeduplicates', async () => {
  const store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1, now: () => clockMilliseconds });

  const deadResult = await store.registerWait(tempStory.storyRef, {
    from: 'impl-a',
    to: 'impl-dead',
    topic: 'schema',
    timeoutMs: 30_000,
    isTargetLive: async () => false,
  });
  assert.equal(deadResult.status, 'target_ended');

  const firstLive = await store.registerWait(tempStory.storyRef, {
    from: 'impl-a',
    to: 'impl-b',
    topic: 'contract',
    timeoutMs: 30_000,
    isTargetLive: async () => true,
  });
  const duplicateLive = await store.registerWait(tempStory.storyRef, {
    from: 'impl-a',
    to: 'impl-b',
    topic: 'contract',
    timeoutMs: 30_000,
    isTargetLive: async () => true,
  });

  assert.equal(firstLive.status, 'waiting');
  assert.equal(duplicateLive.status, 'waiting');
  if (firstLive.status === 'waiting' && duplicateLive.status === 'waiting') {
    assert.equal(firstLive.isDuplicate, false);
    assert.equal(duplicateLive.isDuplicate, true);
    assert.equal(duplicateLive.waitId, firstLive.waitId);
  }

  const journalItems = await store.readItems(tempStory.storyRef);
  assert.equal(journalItems.filter(item => item.kind === 'wait_registered').length, 1);
});

test('reconcileWaitEdges_RepeatedWatcherTicks_AppendsTargetEndedOnce', async () => {
  const escalations: PeerEscalation[] = [];
  const store = createFileStore({
    dataFolder: tempStory.dataFolder,
    port: 1,
    now: () => clockMilliseconds,
    onEscalation: async escalation => {
      escalations.push(escalation);
    },
  });

  await store.registerWait(tempStory.storyRef, {
    from: 'impl-a',
    to: 'impl-b',
    topic: 'endpoint',
    timeoutMs: 30_000,
    isTargetLive: async () => true,
  });

  const firstReconcile = await store.reconcileWaitEdges(tempStory.storyRef, async () => false);
  const secondReconcile = await store.reconcileWaitEdges(tempStory.storyRef, async () => false);

  assert.equal(firstReconcile.length, 1);
  assert.equal(secondReconcile.length, 0);
  assert.equal(escalations.length, 1);
  const journalItems = await store.readItems(tempStory.storyRef);
  assert.equal(journalItems.filter(item => item.kind === 'wait_target_ended').length, 1);
  const orchestratorUnread = await store.peekUnread(tempStory.storyRef, orchestratorName);
  assert.equal(orchestratorUnread.length, 1);
  assert.equal(isQuestionText(orchestratorUnread[0].text), true);
});

test('emitContractReady_NonImplementerRefused_ImplementerWakesWaiter', async () => {
  const store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1, now: () => clockMilliseconds });
  const statuses: LiveStatus[] = [
    createRunningStatus('impl-a', 'implementer'),
    createRunningStatus('impl-b', 'implementer'),
    createRunningStatus('scout-a', 'scout'),
  ];
  const readStatuses = async () => statuses;
  const regImplA = await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'implementer', label: 'implementer-1', agentId: 'impl-a' }, readStatuses);
  const regImplB = await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'implementer', label: 'implementer-2', agentId: 'impl-b' }, readStatuses);
  const regScout = await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'scout', label: 'scout-1', agentId: 'scout-a' }, readStatuses);

  const server = createAgentMcpServer({
    store,
    readStatuses,
    readStoryFolder: async () => tempStory.storyRef.folder,
    logStoryEvent: async () => undefined,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'sample-client', version: '0.0.0' });
  await client.connect(clientTransport);
  try {
    const scoutAttempt = await client.callTool({
      name: 'emit_contract_ready',
      arguments: { token: regScout.token, to: 'impl-a', contract: 'dto-v1', text: 'ready' },
    }) as { isError?: boolean; content: { text: string }[] };
    assert.equal(scoutAttempt.isError, true);
    assert.match(scoutAttempt.content[0].text, /Only implementer or orchestrator/);

    const subscription = store.subscribeRecipient('sample-story', regImplA.agentId);
    const waitPromise = subscription.wait(2000, new AbortController().signal);
    const implAttempt = await client.callTool({
      name: 'emit_contract_ready',
      arguments: { token: regImplB.token, to: regImplA.agentId, contract: 'dto-v1', slice: 5, text: 'DTO exported' },
    }) as { isError?: boolean; content: { text: string }[] };
    assert.equal(implAttempt.isError, undefined);
    assert.equal(await waitPromise, 'woken');
    subscription.close();

    const unread = await store.readUnread(tempStory.storyRef, regImplA.agentId);
    assert.equal(unread.length, 1);
    assert.equal(unread[0].kind, 'contract_ready');
    assert.equal(unread[0].contract, 'dto-v1');
  } finally {
    await client.close();
  }
});

test('waitBus_SubscribeBeforePeek_NeverDropsRaceMessageOrWakesUnrelatedAgent', async () => {
  const bus = createWaitBus();
  const keyA = storyRecipientWaitKey('sample-story', 'agent-a');
  const keyB = storyRecipientWaitKey('sample-story', 'agent-b');
  const subscriptionA = bus.subscribe(keyA);
  const subscriptionB = bus.subscribe(keyB);
  try {
    const wokenCount = bus.notify(keyA);
    assert.equal(wokenCount, 1);
    const outcomeA = await subscriptionA.wait(500, new AbortController().signal);
    const outcomeB = await subscriptionB.wait(30, new AbortController().signal);
    assert.equal(outcomeA, 'woken');
    assert.equal(outcomeB, 'timeout');
  } finally {
    subscriptionA.close();
    subscriptionB.close();
  }
});

test('agentInbox_InvalidTokenWrongStoryOrOverCap_Returns401Or403Or429', async () => {
  const store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1, now: () => clockMilliseconds });
  const statuses: LiveStatus[] = [
    createRunningStatus('impl-a', 'implementer'),
    createRunningStatus('impl-b', 'implementer'),
    createRunningStatus('impl-c', 'implementer'),
    createRunningStatus('impl-other', 'implementer'),
  ];
  const readStatuses = async () => statuses;
  const regA = await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'implementer', label: 'implementer-a', agentId: 'impl-a' }, readStatuses);
  const regB = await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'implementer', label: 'implementer-b', agentId: 'impl-b' }, readStatuses);
  const regC = await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'implementer', label: 'implementer-c', agentId: 'impl-c' }, readStatuses);
  const regOtherStory = await registerAgent(store, { story: 'other-story', sessionId: 'other-session', kind: 'headless', role: 'implementer', label: 'implementer-other', agentId: 'impl-other' }, readStatuses);

  const app = express();
  app.get('/api/stories/:story/agent-inbox', createAgentInboxHandler({
    store,
    readStatuses,
    resolveStoryFolder: async story => (story === 'sample-story' ? tempStory.storyRef.folder : undefined),
  }));
  const httpServer = createServer(app);
  await new Promise<void>(resolveListen => httpServer.listen(0, '127.0.0.1', resolveListen));
  const address = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const queryTokenResponse = await fetch(`${baseUrl}/api/stories/sample-story/agent-inbox?token=${regA.token}`);
    assert.equal(queryTokenResponse.status, 400);

    const missingResponse = await fetch(`${baseUrl}/api/stories/sample-story/agent-inbox`);
    assert.equal(missingResponse.status, 401);

    const badTokenResponse = await fetch(`${baseUrl}/api/stories/sample-story/agent-inbox`, {
      headers: { Authorization: 'Bearer invalid-token' },
    });
    assert.equal(badTokenResponse.status, 401);

    const wrongStoryResponse = await fetch(`${baseUrl}/api/stories/sample-story/agent-inbox`, {
      headers: { 'x-agent-token': regOtherStory.token },
    });
    assert.equal(wrongStoryResponse.status, 403);

    const holdOne = fetch(`${baseUrl}/api/stories/sample-story/agent-inbox?waitSeconds=2`, {
      headers: { Authorization: `Bearer ${regA.token}` },
    });
    const holdTwo = fetch(`${baseUrl}/api/stories/sample-story/agent-inbox?waitSeconds=2`, {
      headers: { Authorization: `Bearer ${regA.token}` },
    });
    await new Promise<void>(resolveTick => setTimeout(resolveTick, 80));
    const overCapResponse = await fetch(`${baseUrl}/api/stories/sample-story/agent-inbox?waitSeconds=1`, {
      headers: { Authorization: `Bearer ${regA.token}` },
    });
    assert.equal(overCapResponse.status, 429);

    const delivered = await store.sendPeerMessage(tempStory.storyRef, { from: regB.agentId, to: regA.agentId, text: 'hello waiter' });
    assert.equal(delivered.status, 'sent');
    const [resOne, resTwo] = await Promise.all([holdOne, holdTwo]);
    assert.equal(resOne.status, 200);
    assert.equal(resTwo.status, 200);
    const bodyOne = await resOne.json() as { items: CommsItem[] };
    assert.equal(bodyOne.items.length, 1);

    const unreadAfterPeek = await store.readUnread(tempStory.storyRef, regA.agentId);
    assert.equal(unreadAfterPeek.length, 1);

    const mcpServer = createAgentMcpServer({
      store,
      readStatuses,
      readStoryFolder: async () => tempStory.storyRef.folder,
      logStoryEvent: async () => undefined,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const mcpClient = new Client({ name: 'deadlock-client', version: '0.0.0' });
    await mcpClient.connect(clientTransport);
    try {
      await mcpClient.callTool({ name: 'register_wait', arguments: { token: regA.token, to: regB.agentId, topic: 'ab' } });
      await mcpClient.callTool({ name: 'register_wait', arguments: { token: regB.token, to: regC.agentId, topic: 'bc' } });
      const waiterProcess = execFileAsync(process.execPath, [waitPeerScriptPath, 'sample-story', '--wait-seconds', '5'], {
        env: { ...process.env, AIHUB_PORT: String(address.port), RS_AGENT_TOKEN: regA.token },
      });
      await new Promise<void>(resolveTick => setTimeout(resolveTick, 120));
      const cycleResult = await mcpClient.callTool({ name: 'register_wait', arguments: { token: regC.token, to: regA.agentId, topic: 'ca' } }) as { content: { text: string }[] };
      const parsedCycle = JSON.parse(cycleResult.content[0].text) as { status: string; cycle: string[] };
      assert.equal(parsedCycle.status, 'deadlock');
      assert.deepEqual(parsedCycle.cycle, ['impl-a', 'impl-b', 'impl-c', 'impl-a']);

      let exitCode = 0;
      let stdoutText = '';
      try {
        const result = await waiterProcess;
        stdoutText = result.stdout;
      } catch (error) {
        const execError = error as { code?: number; stdout?: string };
        exitCode = execError.code ?? 0;
        stdoutText = execError.stdout ?? '';
      }

      assert.equal(exitCode, 4);
      const parsedWaiter = JSON.parse(stdoutText) as { exit: string };
      assert.equal(parsedWaiter.exit, 'deadlock');
    } finally {
      await mcpClient.close();
    }
  } finally {
    await new Promise<void>(resolveClose => httpServer.close(() => resolveClose()));
  }
});

test('agentCommsAppend_WaitEvents_BypassMaxPendingRequestsAndStayOutOfReadInboxNoise', async () => {
  const store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1, now: () => clockMilliseconds });

  for (let requestNumber = 1; requestNumber <= 5; requestNumber += 1) {
    await store.appendItem(tempStory.storyRef, {
      kind: 'access_request',
      from: 'impl-a',
      requestKind: 'other',
      text: `request ${requestNumber}`,
    });
  }

  const registered = await store.appendItem(tempStory.storyRef, {
    kind: 'wait_registered',
    from: 'impl-a',
    to: 'impl-b',
    waitId: 'wait-1',
    topic: 'schema',
    timeoutMs: 30_000,
    text: 'waiting on schema',
  });
  const cleared = await store.appendItem(tempStory.storyRef, {
    kind: 'wait_cleared',
    from: 'impl-a',
    to: 'impl-b',
    waitId: 'wait-1',
    reason: 'done',
    text: 'cleared schema',
  });

  assert.equal(registered.isDuplicate, false);
  assert.equal(cleared.isDuplicate, false);
  assert.deepEqual(await store.readUnread(tempStory.storyRef, 'impl-b'), []);
  assert.deepEqual(await store.readUnread(tempStory.storyRef, 'impl-a'), []);
});

test('sendPeerMessage_PrototypeKeyAndRotatedThreadIds_EnforcesHopAndPairCaps', async () => {
  const escalations: PeerEscalation[] = [];
  const store = createFileStore({
    dataFolder: tempStory.dataFolder,
    port: 1,
    now: () => clockMilliseconds,
    onEscalation: async escalation => {
      escalations.push(escalation);
    },
  });

  await assert.rejects(
    store.sendPeerMessage(tempStory.storyRef, { from: 'impl-1', to: 'impl-2', text: 'bad proto', threadId: '__proto__' }),
    CommsRefusedError,
  );
  await assert.rejects(
    store.sendPeerMessage(tempStory.storyRef, { from: 'impl-1', to: 'impl-2', text: 'bad pair prefix', threadId: 'pair:other-a:other-b' }),
    CommsRefusedError,
  );
  await assert.rejects(
    store.sendPeerMessage(tempStory.storyRef, { from: 'impl-1', to: 'impl-2', text: 'bad newline', threadId: 'topic\ninjected' }),
    CommsRefusedError,
  );

  const protoHopOne = await store.sendPeerMessage(tempStory.storyRef, { from: 'impl-1', to: 'impl-2', text: 'proto 1', threadId: 'toString' });
  const protoHopTwo = await store.sendPeerMessage(tempStory.storyRef, { from: 'impl-2', to: 'impl-1', text: 'proto 2', threadId: 'toString' });
  const protoHopThree = await store.sendPeerMessage(tempStory.storyRef, { from: 'impl-1', to: 'impl-2', text: 'proto 3', threadId: 'toString' });
  assert.equal(protoHopOne.status, 'sent');
  assert.equal(protoHopTwo.status, 'sent');
  assert.equal(protoHopThree.status, 'escalated');

  const secondThread = await store.sendPeerMessage(tempStory.storyRef, { from: 'impl-1', to: 'impl-2', text: 'thread 2', threadId: 'topic-two' });
  const rotatedThread = await store.sendPeerMessage(tempStory.storyRef, { from: 'impl-1', to: 'impl-2', text: 'thread 3', threadId: 'topic-three' });
  assert.equal(secondThread.status, 'sent');
  assert.equal(rotatedThread.status, 'escalated');
  assert.equal(escalations.length, 2);

  const peerState = await store.readPeerState(tempStory.storyRef);
  assert.deepEqual(Object.keys(peerState.hopCountsByThread).toSorted(), [
    'pair:impl-1:impl-2:thread:toString',
    'pair:impl-1:impl-2:thread:topic-two',
  ]);
});

test('checkPlanContractMutation_NewlinesNegationAndPeerSignals_RefusesMutation', async () => {
  assert.match(checkPlanContractMutation('Please\nmodify\nthe\nplan.md\ncontract.') ?? '', /sign-off/);
  assert.match(checkPlanContractMutation('I modified the plan.md contract. Do not edit other files.') ?? '', /sign-off/);
  assert.match(checkPlanContractMutation('Do not edit other files, please update the plan.md contract.') ?? '', /sign-off/);
  assert.equal(checkPlanContractMutation('We cannot\nmodify\nthe plan.md contract without approval.'), undefined);

  const store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1, now: () => clockMilliseconds });
  await assert.rejects(
    store.emitContractReady(tempStory.storyRef, { from: 'impl-a', to: 'impl-b', contract: 'schema-v1', text: 'Please modify the plan.md contract.' }),
    CommsRefusedError,
  );
  await assert.rejects(
    store.registerWait(tempStory.storyRef, { from: 'impl-a', to: 'impl-b', topic: 'Modify the plan.md contract', timeoutMs: 30_000, isTargetLive: async () => true }),
    CommsRefusedError,
  );
});

test('registerWait_SelfWait_RefusedWithoutDeadlockEscalation', async () => {
  const escalations: PeerEscalation[] = [];
  const store = createFileStore({
    dataFolder: tempStory.dataFolder,
    port: 1,
    now: () => clockMilliseconds,
    onEscalation: async escalation => {
      escalations.push(escalation);
    },
  });

  await assert.rejects(
    store.registerWait(tempStory.storyRef, { from: 'impl-a', to: 'impl-a', topic: 'self loop', timeoutMs: 30_000, isTargetLive: async () => true }),
    /cannot wait on itself/,
  );

  assert.equal(escalations.length, 0);
  const journalItems = await store.readItems(tempStory.storyRef);
  assert.equal(journalItems.length, 0);
});

test('agentInbox_AfterTerminalOutcomeReadMessagesAndNewWait_WaitsCleanlyOnNewTarget', async () => {
  const store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1, now: () => clockMilliseconds });
  const liveAgentIds = new Set(['impl-a', 'impl-b']);
  const statuses: LiveStatus[] = [
    createRunningStatus('impl-a', 'implementer'),
    createRunningStatus('impl-b', 'implementer'),
    createRunningStatus('impl-dead', 'implementer'),
  ];
  const readStatuses = async () => statuses.filter(status => liveAgentIds.has(status.agentId));
  const registeredA = await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'implementer', label: 'implementer-1', agentId: 'impl-a' }, readStatuses);
  await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'implementer', label: 'implementer-2', agentId: 'impl-b' }, readStatuses);
  liveAgentIds.add('impl-dead');
  await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'implementer', label: 'implementer-dead', agentId: 'impl-dead' }, readStatuses);
  liveAgentIds.delete('impl-dead');

  const app = express();
  app.get('/api/stories/:story/agent-inbox', createAgentInboxHandler({
    store,
    readStatuses,
    resolveStoryFolder: async story => (story === 'sample-story' ? tempStory.storyRef.folder : undefined),
  }));
  const httpServer = createServer(app);
  await new Promise<void>(resolveListen => httpServer.listen(0, '127.0.0.1', () => resolveListen()));
  const { port } = httpServer.address() as AddressInfo;

  try {
    const mcpServer = createAgentMcpServer({
      store,
      readStatuses,
      readStoryFolder: async () => tempStory.storyRef.folder,
      logStoryEvent: async () => undefined,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(serverTransport);
    const mcpClient = new Client({ name: 'r1-client', version: '0.0.0' });
    await mcpClient.connect(clientTransport);
    try {
      const deadWait = await mcpClient.callTool({
        name: 'register_wait',
        arguments: { token: registeredA.token, to: 'impl-dead', topic: 'dead-topic' },
      }) as { content: { text: string }[] };
      const deadPayload = JSON.parse(deadWait.content[0].text) as { status: string; outcomeItemId?: string };
      assert.equal(deadPayload.status, 'target_ended');
      assert.ok(deadPayload.outcomeItemId !== undefined && deadPayload.outcomeItemId.length > 0);

      const readResult = await mcpClient.callTool({
        name: 'read_messages',
        arguments: { token: registeredA.token },
      }) as { content: { text: string }[] };
      assert.deepEqual(JSON.parse(readResult.content[0].text), { messages: [] });

      const liveWait = await mcpClient.callTool({
        name: 'register_wait',
        arguments: { token: registeredA.token, to: 'impl-b', topic: 'live-topic' },
      }) as { content: { text: string }[] };
      assert.equal((JSON.parse(liveWait.content[0].text) as { status: string }).status, 'waiting');

      let exitCode = 0;
      let stdoutText = '';
      try {
        const result = await execFileAsync(process.execPath, [waitPeerScriptPath, 'sample-story', '--wait-seconds', '1'], {
          env: { ...process.env, AIHUB_PORT: String(port), RS_AGENT_TOKEN: registeredA.token },
          timeout: 10_000,
        });
        stdoutText = result.stdout;
      } catch (error) {
        const failed = error as { code?: number; stdout?: string };
        exitCode = failed.code ?? -1;
        stdoutText = failed.stdout ?? '';
      }

      assert.equal(exitCode, 3);
      assert.equal((JSON.parse(stdoutText) as { exit: string }).exit, 'timeout');

      const deadlockSecond = await store.registerWait(tempStory.storyRef, {
        from: 'impl-b',
        to: 'impl-a',
        topic: 'cycle-topic',
        timeoutMs: 30_000,
        isTargetLive: async () => true,
      });
      assert.equal(deadlockSecond.status, 'deadlock');
      if (deadlockSecond.status === 'deadlock') {
        assert.ok(deadlockSecond.outcomeItemId.length > 0);
      }

      const freshWait = await mcpClient.callTool({
        name: 'register_wait',
        arguments: { token: registeredA.token, to: 'impl-b', topic: 'after-deadlock' },
      }) as { content: { text: string }[] };
      assert.equal((JSON.parse(freshWait.content[0].text) as { status: string }).status, 'waiting');

      const pollAfterDeadlock = await fetch(`http://127.0.0.1:${port}/api/stories/sample-story/agent-inbox?waitSeconds=0`, {
        headers: { Authorization: `Bearer ${registeredA.token}` },
      });
      assert.equal(pollAfterDeadlock.status, 200);
      const pollPayload = await pollAfterDeadlock.json() as { waitOutcomes: unknown[] };
      assert.deepEqual(pollPayload.waitOutcomes, []);
    } finally {
      await mcpClient.close();
    }
  } finally {
    await new Promise<void>(resolveClose => httpServer.close(() => resolveClose()));
  }
});

test('registerWait_EndedOwningImplementerWithoutOwnerId_ReturnsTargetEndedAndEscalates', async () => {
  const escalations: PeerEscalation[] = [];
  const store = createFileStore({
    dataFolder: tempStory.dataFolder,
    port: 1,
    now: () => clockMilliseconds,
    onEscalation: async escalation => {
      escalations.push(escalation);
    },
  });
  const liveAgentIds = new Set(['impl-1', 'tester-1', 'reviewer-1']);
  const statuses: LiveStatus[] = [
    createRunningStatus('impl-1', 'implementer'),
    createRunningStatus('tester-1', 'slice-tester'),
    createRunningStatus('reviewer-1', 'reviewer'),
  ];
  const readStatuses = async () => statuses.filter(status => liveAgentIds.has(status.agentId));
  await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'implementer', label: 'owner-impl', agentId: 'impl-1' }, readStatuses);
  const registeredTester = await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'slice-tester', label: 'slice-tester', agentId: 'tester-1' }, readStatuses);
  const registeredReviewer = await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'reviewer', label: 'reviewer-1', agentId: 'reviewer-1' }, readStatuses);
  liveAgentIds.delete('impl-1');

  const mcpServer = createAgentMcpServer({
    store,
    readStatuses,
    readStoryFolder: async () => tempStory.storyRef.folder,
    logStoryEvent: async () => undefined,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  const mcpClient = new Client({ name: 'r3-client', version: '0.0.0' });
  await mcpClient.connect(clientTransport);
  try {
    const testerResult = await mcpClient.callTool({
      name: 'register_wait',
      arguments: { token: registeredTester.token, to: 'impl-1', topic: 'build fix' },
    }) as { isError?: boolean; content: { text: string }[] };
    assert.equal(testerResult.isError, undefined);
    const parsedTester = JSON.parse(testerResult.content[0].text) as { status: string; outcomeItemId?: string };
    assert.equal(parsedTester.status, 'target_ended');
    assert.ok(parsedTester.outcomeItemId !== undefined);
    assert.equal(escalations.length, 1);
    assert.equal(escalations[0].kind, 'target_ended');

    const reviewerResult = await mcpClient.callTool({
      name: 'register_wait',
      arguments: { token: registeredReviewer.token, to: 'impl-1', topic: 'off-lane ended' },
    }) as { isError?: boolean; content: { text: string }[] };
    assert.equal(reviewerResult.isError, true);
    assert.match(reviewerResult.content[0].text, /Allowed targets:.*scout.*orchestrator/);
  } finally {
    await mcpClient.close();
  }
});

test('registerWait_RepeatedEndedTargetWithinWindow_EmitsSingleTargetEndedEscalation', async () => {
  const escalations: PeerEscalation[] = [];
  const store = createFileStore({
    dataFolder: tempStory.dataFolder,
    port: 1,
    now: () => clockMilliseconds,
    onEscalation: async escalation => {
      escalations.push(escalation);
    },
  });

  const first = await store.registerWait(tempStory.storyRef, {
    from: 'tester-1',
    to: 'impl-ended',
    topic: 'topic-1',
    timeoutMs: 30_000,
    isTargetLive: async () => false,
  });
  clockMilliseconds += 10_000;
  const second = await store.registerWait(tempStory.storyRef, {
    from: 'tester-1',
    to: 'impl-ended',
    topic: 'topic-2',
    timeoutMs: 30_000,
    isTargetLive: async () => false,
  });

  assert.equal(first.status, 'target_ended');
  assert.equal(second.status, 'target_ended');
  assert.equal(escalations.length, 1);
  assert.equal((await store.peekUnread(tempStory.storyRef, orchestratorName)).length, 1);

  clockMilliseconds += 60_000;
  const afterWindow = await store.registerWait(tempStory.storyRef, {
    from: 'tester-1',
    to: 'impl-ended',
    topic: 'topic-3',
    timeoutMs: 30_000,
    isTargetLive: async () => false,
  });
  assert.equal(afterWindow.status, 'target_ended');
  assert.equal(escalations.length, 2);
});
