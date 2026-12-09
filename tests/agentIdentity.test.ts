import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { createFileStore } from '../src/server/agentCommsFile.ts';
import { findLiveAgent, linkAgent, registerAgent } from '../src/server/agentIdentity.ts';
import type { LiveStatus } from '../src/server/agentIdentity.ts';
import { createTempStory } from './helpers/tempStory.ts';
import type { TempStory } from './helpers/tempStory.ts';

const nowMilliseconds = Date.parse('2026-01-01T12:00:00Z');

let tempStory: TempStory;

beforeEach(async () => {
  tempStory = await createTempStory();
});

afterEach(async () => {
  await tempStory.cleanup();
});

function createSubagentStatus(state: string): LiveStatus {
  return { agentId: 'subagent-1', kind: 'subagent', sessionId: 'sample-session', role: 'implementer', state, summary: 'Sample implementer', startedAt: '2026-01-01T12:00:05Z' };
}

async function registerSampleAgent(store: ReturnType<typeof createFileStore>) {
  return await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'subagent', role: 'implementer', label: 'Sample implementer' }, async () => [], nowMilliseconds);
}

test('registerAgent_NewSubagent_ReturnsIdAndToken', async () => {
  const store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1 });

  const registered = await registerSampleAgent(store);

  assert.ok(registered.agentId.length > 0);
  assert.ok(registered.token.length > 0);
  const [agent] = await store.listAgents('sample-story');
  assert.equal(agent.agentId, registered.agentId);
  assert.notEqual(agent.tokenHash, registered.token);
});

test('linkAgent_SubagentRow_LinksAndSurvivesReload', async () => {
  const store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1 });
  const registered = await registerSampleAgent(store);

  const result = await linkAgent(store, { story: 'sample-story', agentId: registered.agentId, subagentId: 'subagent-1' }, async () => [createSubagentStatus('running')]);

  assert.equal(result.isLinked, true);
  const reloadedStore = createFileStore({ dataFolder: tempStory.dataFolder, port: 1 });
  const [agent] = await reloadedStore.listAgents('sample-story');
  assert.equal(agent.subagentId, 'subagent-1');
});

test('findLiveAgent_RunningLinkedAgent_IsLive', async () => {
  const store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1 });
  const registered = await registerSampleAgent(store);
  await store.linkAgent('sample-story', registered.agentId, 'subagent-1');

  const liveness = await findLiveAgent(store, registered.token, async () => [createSubagentStatus('running')], nowMilliseconds);

  assert.equal(liveness.isLive, true);
});

test('findLiveAgent_WrongToken_IsRefused', async () => {
  const store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1 });
  await registerSampleAgent(store);

  const liveness = await findLiveAgent(store, 'not-the-token', async () => [], nowMilliseconds);

  assert.deepEqual(liveness, { isLive: false, reason: 'unknown token' });
});

test('findLiveAgent_EndedAgent_IsRefused', async () => {
  const store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1 });
  const registered = await registerSampleAgent(store);
  await store.linkAgent('sample-story', registered.agentId, 'subagent-1');

  const liveness = await findLiveAgent(store, registered.token, async () => [createSubagentStatus('finished')], nowMilliseconds);

  assert.equal(liveness.isLive, false);
  assert.match((liveness as { reason: string }).reason, /^ended/);
});

test('registerAgent_ReservedLabel_Refused', async () => {
  const store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1 });

  await assert.rejects(registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'subagent', role: 'implementer', label: 'orchestrator' }, async () => [], nowMilliseconds), /reserved/);
});

test('registerAgent_SameSessionUnlinkedLabel_ReplacesTheUnlinkedAgent', async () => {
  const store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1 });
  const first = await registerSampleAgent(store);

  const second = await registerSampleAgent(store);

  assert.notEqual(second.token, first.token);
  const agents = await store.listAgents('sample-story');
  assert.equal(agents.length, 1);
  assert.equal(agents[0].agentId, second.agentId);
});

test('findLiveAgent_LinkedRowMissingFromCachedRead_RereadsUncachedOnce', async () => {
  const store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1 });
  const registered = await registerSampleAgent(store);
  await store.linkAgent('sample-story', registered.agentId, 'subagent-1');
  const readStatuses = async (_story: string, isUncached = false) => (isUncached ? [createSubagentStatus('running')] : []);

  const liveness = await findLiveAgent(store, registered.token, readStatuses, nowMilliseconds);

  assert.equal(liveness.isLive, true);
});
