import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { applyProgressSummaries } from '../src/server/agentComms.ts';
import { createFileStore } from '../src/server/agentCommsFile.ts';
import { registerAgent } from '../src/server/agentIdentity.ts';
import type { LiveStatus } from '../src/server/agentIdentity.ts';
import { agentToolNames, createAgentMcpServer, createCachedStatusReader } from '../src/server/mcpAgent.ts';
import { createTempStory } from './helpers/tempStory.ts';
import type { TempStory } from './helpers/tempStory.ts';

const orchestratorToolNames = ['aihub_status', 'log_event', 'launch_agent', 'agent_status', 'handoff', 'register_agent', 'link_agent', 'read_inbox', 'message_agent', 'answer_request'];
const sampleStatus: LiveStatus = { agentId: 'run-1', kind: 'headless', sessionId: 'sample-session', role: 'implementer', state: 'running', summary: 'sample summary', startedAt: '2026-01-01T12:00:00Z' };

let tempStory: TempStory;
let client: Client;
let store: ReturnType<typeof createFileStore>;
let token: string;
let runEventKinds: string[];

beforeEach(async () => {
  tempStory = await createTempStory();
  runEventKinds = [];
  store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1 });
  const readStatuses = async () => [sampleStatus];
  const registered = await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'implementer', label: 'Sample implementer', agentId: 'run-1' }, readStatuses);
  token = registered.token;
  const server = createAgentMcpServer({
    store,
    readStatuses,
    readStoryFolder: async () => tempStory.storyRef.folder,
    logStoryEvent: async (_story, kind) => {
      runEventKinds.push(kind);
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: 'sample-client', version: '0.0.0' });
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  await tempStory.cleanup();
});

function callTool(name: string, args: Record<string, unknown>) {
  return client.callTool({ name, arguments: { token, ...args } }) as Promise<{ isError?: boolean; content: { text: string }[] }>;
}

test('listTools_AgentServer_ListsOnlyTheEightAgentTools', async () => {
  const { tools } = await client.listTools();

  const toolNames = tools.map(tool => tool.name).toSorted();
  assert.deepEqual(toolNames, agentToolNames.toSorted());
  assert.equal(toolNames.length, 8);
  assert.deepEqual(
    toolNames.filter(name => orchestratorToolNames.includes(name)),
    [],
  );
});

test('sendMessage_TextOverLimit_RefusedWithReasonAndLogged', async () => {
  const result = await callTool('send_message', { to: 'orchestrator', text: 'a'.repeat(4097) });

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /4097 bytes; the limit is 4096 bytes/);
  assert.ok(runEventKinds.includes('agent_call_refused'));
});

test('sendMessage_ThirtyFirstMessageInAMinute_Refused', async () => {
  for (let messageNumber = 1; messageNumber <= 30; messageNumber++) {
    const sent = await callTool('send_message', { to: 'orchestrator', text: `sample message ${messageNumber}` });
    assert.equal(sent.isError, undefined);
  }

  const result = await callTool('send_message', { to: 'orchestrator', text: 'sample message 31' });

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /already sent 30 messages in the last minute/);
});

test('requestAccess_SixthPendingRequest_Refused', async () => {
  for (let requestNumber = 1; requestNumber <= 5; requestNumber++) {
    const requested = await callTool('request_access', { kind: 'other', what: `sample what ${requestNumber}`, why: 'sample why', risk: 'sample risk' });
    assert.equal(requested.isError, undefined);
  }

  const result = await callTool('request_access', { kind: 'other', what: 'sample what 6', why: 'sample why', risk: 'sample risk' });

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /already has 5 open access requests/);
});

test('reportProgress_SecondReportInsideFifteenSeconds_DroppedAndCounted', async () => {
  const first = await callTool('report_progress', { text: 'sample progress' });
  const second = await callTool('report_progress', { text: 'second sample progress' });

  assert.deepEqual(JSON.parse(first.content[0].text), { isKept: true, droppedCount: 0 });
  assert.deepEqual(JSON.parse(second.content[0].text), { isKept: false, droppedCount: 1 });
  const [summarized] = applyProgressSummaries([sampleStatus], await store.listAgents('sample-story'), await store.readProgress('sample-story'));
  assert.equal(summarized.summary, 'sample progress');
});

test('createCachedStatusReader_RejectedRead_IsNotCached', async () => {
  let readCount = 0;
  const readStatuses = createCachedStatusReader(async () => {
    readCount += 1;
    if (readCount === 1) {
      throw new Error('sample failure');
    }

    return [sampleStatus];
  });

  await assert.rejects(readStatuses('sample-story'), /sample failure/);

  assert.deepEqual(await readStatuses('sample-story'), [sampleStatus]);
});

test('sendMessage_InvalidThreadId_RefusedBySchema', async () => {
  const pairPrefixResult = await callTool('send_message', { to: 'orchestrator', text: 'sample message', threadId: 'pair:other:target' });
  const newlineResult = await callTool('send_message', { to: 'orchestrator', text: 'sample message', threadId: 'line1\nline2' });

  assert.equal(pairPrefixResult.isError, true);
  assert.equal(newlineResult.isError, true);
});

test('registerWait_OffLaneTargetOrSelfWait_RefusedWithRoutingHint', async () => {
  const statuses: LiveStatus[] = [
    { agentId: 'impl-1', kind: 'headless', sessionId: 'sample-session', role: 'implementer', state: 'running', summary: 'impl 1', startedAt: '2026-01-01T12:00:00Z' },
    { agentId: 'rev-1', kind: 'headless', sessionId: 'sample-session', role: 'reviewer', state: 'running', summary: 'rev 1', startedAt: '2026-01-01T12:00:00Z' },
  ];
  const readStatuses = async () => statuses;
  const registeredImpl = await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'implementer', label: 'implementer-1', agentId: 'impl-1' }, readStatuses);
  const registeredReviewer = await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'reviewer', label: 'reviewer-1', agentId: 'rev-1' }, readStatuses);

  const peerServer = createAgentMcpServer({
    store,
    readStatuses,
    readStoryFolder: async () => tempStory.storyRef.folder,
    logStoryEvent: async (_story, kind) => {
      runEventKinds.push(kind);
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await peerServer.connect(serverTransport);
  const peerClient = new Client({ name: 'peer-test-client', version: '0.0.0' });
  await peerClient.connect(clientTransport);
  try {
    const offLaneResult = await peerClient.callTool({
      name: 'register_wait',
      arguments: { token: registeredReviewer.token, to: 'impl-1', topic: 'off-lane wait' },
    }) as { isError?: boolean; content: { text: string }[] };
    assert.equal(offLaneResult.isError, true);
    assert.match(offLaneResult.content[0].text, /Allowed targets:.*scout.*orchestrator/);

    const selfWaitResult = await peerClient.callTool({
      name: 'register_wait',
      arguments: { token: registeredImpl.token, to: 'impl-1', topic: 'self wait' },
    }) as { isError?: boolean; content: { text: string }[] };
    assert.equal(selfWaitResult.isError, true);
    assert.match(selfWaitResult.content[0].text, /cannot wait on itself/);
    assert.equal((await store.readItems(tempStory.storyRef)).length, 0);
  } finally {
    await peerClient.close();
  }
});
