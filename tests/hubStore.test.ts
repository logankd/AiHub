import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { openHubStore } from '../src/server/hubStore.ts';
import type { HubItemInput } from '../src/server/hubStore.ts';

let tempFolder: string;

before(async () => {
  tempFolder = await mkdtemp(join(tmpdir(), 'aihub-hub-store-test-'));
});

after(async () => {
  await rm(tempFolder, { recursive: true, force: true });
});

function buildItem(overrides: Partial<HubItemInput>): HubItemInput {
  return {
    source: 'calendar',
    externalId: 'event-1',
    title: 'Sample meeting',
    time: '2026-12-11T08:00:00.000Z',
    text: 'Sample body',
    kind: 'event',
    fetchedAt: '2026-12-11T08:05:00.000Z',
    ...overrides,
  };
}

function openStore(name: string, isPidAlive: (pid: number) => boolean = () => true) {
  return openHubStore(join(tempFolder, `${name}.sqlite`), { isPidAlive });
}

test('upsertItems_SameSourceAndExternalIdTwice_KeepsOneRow', () => {
  const store = openStore('upsert');
  store.upsertItems([buildItem({ title: 'First title' })]);
  store.upsertItems([buildItem({ title: 'Second title' })]);

  const items = store.listItems({ limit: 10 });
  store.close();

  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Second title');
});

test('finishRun_AfterStartRun_WritesOneFetchRunsRow', () => {
  const store = openStore('runs');
  store.startRun({ id: 'run-1', trigger: 'manual', sources: ['calendar'], startedAt: '2026-12-11T08:00:00.000Z', attempt: 1 });
  const isFinished = store.finishRun({ id: 'run-1', status: 'success', endedAt: '2026-12-11T08:01:00.000Z', attempt: 1, itemCounts: { calendar: 3 } });

  const runs = store.listRuns(10);
  const lastSuccess = store.readLastSuccess();
  store.close();

  assert.equal(isFinished, true);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'success');
  assert.deepEqual(runs[0].itemCounts, { calendar: 3 });
  assert.equal(lastSuccess?.id, 'run-1');
});

test('readRun_AfterStartRun_ReturnsRunSources', () => {
  const store = openStore('read-run');
  store.startRun({ id: 'run-1', trigger: 'view', sources: ['calendar'], startedAt: '2026-12-11T08:00:00.000Z', attempt: 1 });

  const run = store.readRun('run-1');
  store.close();

  assert.deepEqual(run?.sources, ['calendar']);
  assert.equal(run?.status, 'running');
});

test('clearExpiredText_ItemOlderThanRetention_ClearsTextKeepsTitle', () => {
  const store = openStore('retention');
  store.upsertItems([
    buildItem({ externalId: 'old', title: 'Old title', time: '2026-10-01T08:00:00.000Z' }),
    buildItem({ externalId: 'new', title: 'New title', time: '2026-12-10T08:00:00.000Z' }),
  ]);

  const clearedCount = store.clearExpiredText(new Date('2026-12-11T08:00:00.000Z'), 30);
  const items = store.listItems({ limit: 10 });
  store.close();

  const oldItem = items.find(item => item.externalId === 'old');
  const newItem = items.find(item => item.externalId === 'new');
  assert.equal(clearedCount, 1);
  assert.equal(oldItem?.text, null);
  assert.equal(oldItem?.title, 'Old title');
  assert.equal(newItem?.text, 'Sample body');
});

test('tryAcquireLock_HeldByOtherLiveRun_ReturnsHolderRunId', () => {
  const firstStore = openStore('lock-live');
  const secondStore = openStore('lock-live');
  const now = new Date('2026-12-11T08:00:00.000Z');

  const firstResult = firstStore.tryAcquireLock({ runId: 'run-a', pid: 100, port: 4317, leaseMilliseconds: 60000, now });
  const secondResult = secondStore.tryAcquireLock({ runId: 'run-b', pid: 200, port: 4318, leaseMilliseconds: 60000, now });
  firstStore.close();
  secondStore.close();

  assert.deepEqual(firstResult, { isAcquired: true });
  assert.deepEqual(secondResult, { isAcquired: false, holderRunId: 'run-a' });
});

test('tryAcquireLock_HolderPidDead_TakesLock', () => {
  const firstStore = openStore('lock-dead');
  const secondStore = openStore('lock-dead', pid => pid !== 100);
  const now = new Date('2026-12-11T08:00:00.000Z');

  firstStore.tryAcquireLock({ runId: 'run-a', pid: 100, port: 4317, leaseMilliseconds: 60000, now });
  const secondResult = secondStore.tryAcquireLock({ runId: 'run-b', pid: 200, port: 4318, leaseMilliseconds: 60000, now });
  firstStore.close();
  secondStore.close();

  assert.deepEqual(secondResult, { isAcquired: true });
});

test('closeStaleRuns_RunningRowWithoutLiveLock_MarksInterrupted', () => {
  const store = openStore('stale');
  store.startRun({ id: 'run-stale', trigger: 'timer', sources: ['calendar'], startedAt: '2026-12-11T08:00:00.000Z', attempt: 1 });

  const closedCount = store.closeStaleRuns(new Date('2026-12-11T09:00:00.000Z'));
  const runs = store.listRuns(10);
  store.close();

  assert.equal(closedCount, 1);
  assert.equal(runs[0].status, 'failed');
  assert.deepEqual(runs[0].error, [{ source: 'all', failure: 'interrupted' }]);
});
