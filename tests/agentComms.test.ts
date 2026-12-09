import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { createFileStore } from '../src/server/agentCommsFile.ts';
import { createTempStory } from './helpers/tempStory.ts';
import type { TempStory } from './helpers/tempStory.ts';

let tempStory: TempStory;
let clockMilliseconds: number;

beforeEach(async () => {
  tempStory = await createTempStory();
  clockMilliseconds = Date.parse('2026-01-01T12:00:00Z');
});

afterEach(async () => {
  await tempStory.cleanup();
});

function createStore() {
  return createFileStore({ dataFolder: tempStory.dataFolder, port: 1, now: () => clockMilliseconds });
}

test('appendItem_SameMessageTwiceInWindow_StoredOnceAndSecondIsDuplicate', async () => {
  const store = createStore();
  const first = await store.appendItem(tempStory.storyRef, { kind: 'message', from: 'agent-a', to: 'agent-b', text: 'sample text' });
  clockMilliseconds += 30_000;

  const second = await store.appendItem(tempStory.storyRef, { kind: 'message', from: 'agent-a', to: 'agent-b', text: 'sample text' });

  assert.equal(first.isDuplicate, false);
  assert.equal(second.isDuplicate, true);
  assert.equal(second.item.id, first.item.id);
  assert.equal((await store.readItems(tempStory.storyRef)).length, 1);
});

test('readUnread_ReadTwice_ReturnsMessageOnceAndAdvancesCursor', async () => {
  const store = createStore();
  const sent = await store.appendItem(tempStory.storyRef, { kind: 'message', from: 'agent-a', to: 'agent-b', text: 'sample text' });

  const firstRead = await store.readUnread(tempStory.storyRef, 'agent-b');
  const secondRead = await store.readUnread(tempStory.storyRef, 'agent-b');

  assert.deepEqual(firstRead.map(item => item.id), [sent.item.id]);
  assert.deepEqual(secondRead, []);
});

test('decideRequest_PanelRefuse_ReachesAgentAndSecondAnswerIsRefused', async () => {
  const store = createStore();
  const request = await store.appendItem(tempStory.storyRef, { kind: 'access_request', from: 'agent-a', requestKind: 'other', text: 'sample what, why, risk' });

  const answer = await store.decideRequest(tempStory.storyRef, { requestId: request.item.id, decider: 'panel', outcome: 'refused', text: 'sample reason' });

  assert.equal(answer.to, 'agent-a');
  assert.equal((await store.listRequests(tempStory.storyRef))[0].status, 'refused');
  await assert.rejects(store.decideRequest(tempStory.storyRef, { requestId: request.item.id, decider: 'orchestrator', outcome: 'granted', text: 'sample' }), /already answered/);
});

test('decideRequest_PanelApprove_WakesOrchestratorAndSecondPanelAnswerIsRefused', async () => {
  const store = createStore();
  const request = await store.appendItem(tempStory.storyRef, { kind: 'access_request', from: 'agent-a', requestKind: 'other', text: 'sample what, why, risk' });

  const answer = await store.decideRequest(tempStory.storyRef, { requestId: request.item.id, decider: 'panel', outcome: 'approved', text: 'sample reason' });

  assert.equal(answer.to, 'orchestrator');
  assert.equal((await store.listRequests(tempStory.storyRef))[0].status, 'approved');
  await assert.rejects(store.decideRequest(tempStory.storyRef, { requestId: request.item.id, decider: 'panel', outcome: 'refused', text: 'sample' }), /already decided/);
});

test('createFileStore_SecondStoreOnSameFolders_KeepsItemsAndCursors', async () => {
  const store = createStore();
  await store.appendItem(tempStory.storyRef, { kind: 'message', from: 'agent-a', to: 'agent-b', text: 'first sample' });
  await store.readUnread(tempStory.storyRef, 'agent-b');
  const unreadItem = await store.appendItem(tempStory.storyRef, { kind: 'message', from: 'agent-a', to: 'agent-b', text: 'second sample' });

  const reloadedStore = createStore();

  assert.equal((await reloadedStore.readItems(tempStory.storyRef)).length, 2);
  assert.deepEqual((await reloadedStore.readUnread(tempStory.storyRef, 'agent-b')).map(item => item.id), [unreadItem.item.id]);
  assert.deepEqual(await reloadedStore.readUnread(tempStory.storyRef, 'agent-b'), []);
});

test('readUnread_AfterBadSidecar_ReaderWithoutCursorGetsEarlierItemsOnce', async () => {
  await mkdir(tempStory.dataFolder, { recursive: true });
  await writeFile(join(tempStory.dataFolder, 'agent-comms-1.json'), 'not json');
  const store = createStore();
  const sent = await store.appendItem(tempStory.storyRef, { kind: 'message', from: 'agent-a', to: 'agent-b', text: 'sample text' });

  const firstRead = await store.readUnread(tempStory.storyRef, 'agent-b');
  const secondRead = await store.readUnread(tempStory.storyRef, 'agent-b');

  assert.deepEqual(firstRead.map(item => item.id), [sent.item.id]);
  assert.deepEqual(secondRead, []);
});

test('decideRequest_OrchestratorRefusesEscalatedRequest_Refused', async () => {
  const store = createStore();
  const request = await store.appendItem(tempStory.storyRef, { kind: 'access_request', from: 'agent-a', requestKind: 'read-file', text: 'sample what, why, risk' });
  await store.decideRequest(tempStory.storyRef, { requestId: request.item.id, decider: 'orchestrator', outcome: 'escalated', text: 'sample reason' });

  await assert.rejects(store.decideRequest(tempStory.storyRef, { requestId: request.item.id, decider: 'orchestrator', outcome: 'refused', text: 'sample' }), /escalated and waits on the panel/);
});

test('appendItem_DuplicateWhoseFirstItemIsGone_AppendsAsNew', async () => {
  const store = createStore();
  const first = await store.appendItem(tempStory.storyRef, { kind: 'message', from: 'agent-a', to: 'agent-b', text: 'sample text' });
  await rm(join(tempStory.storyRef.folder, 'messages.jsonl'));
  clockMilliseconds += 30_000;

  const second = await store.appendItem(tempStory.storyRef, { kind: 'message', from: 'agent-a', to: 'agent-b', text: 'sample text' });

  assert.equal(second.isDuplicate, false);
  assert.notEqual(second.item.id, first.item.id);
});
