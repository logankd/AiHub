import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import { defaultHubSettings } from '../src/server/config.ts';
import { registerHubRoutes } from '../src/server/hubRoutes.ts';
import { openHubStore } from '../src/server/hubStore.ts';
import type { HubItemInput, HubStore } from '../src/server/hubStore.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const source = 'slack:sample';
const untilTime = '2026-12-11T10:00:00.000Z';

let tempLogFolder: TempLogFolder;
let store: HubStore;
let server: Server;
let baseUrl: string;
let hubSettings = defaultHubSettings;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-hub-threads-test-');
  store = openHubStore(join(tempLogFolder.path, 'threads.sqlite'), { isPidAlive: () => true });
  const app = express();
  app.use(express.json());
  registerHubRoutes(app, { storeHolder: { store }, hubRefresh: undefined, readSettings: async () => hubSettings, now: () => new Date('2026-12-11T09:00:00.000Z') });
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.close();
  store.close();
  await tempLogFolder.restore();
});

function buildItem(overrides: Partial<HubItemInput>): HubItemInput {
  return {
    source,
    externalId: 'sample-1',
    threadId: 'sample-thread',
    title: 'Sample title',
    time: '2026-12-11T08:00:00.000Z',
    kind: 'ask',
    fetchedAt: '2026-12-11T08:05:00.000Z',
    ...overrides,
  };
}

test('countNewAsks_AsksInTwoSources_CountsNewAskRowsPerSource', () => {
  store.upsertItems([
    buildItem({ source: 'count-a', externalId: 'a-1' }),
    buildItem({ source: 'count-a', externalId: 'a-2' }),
    buildItem({ source: 'count-a', externalId: 'a-3', kind: 'fyi' }),
    buildItem({ source: 'count-b', externalId: 'b-1' }),
  ]);
  store.patchItem('count-a', 'a-2', { state: 'done', snoozeUntil: null });

  const counts = store.countNewAsks().filter(askCount => askCount.source.startsWith('count-'));

  assert.deepEqual(counts, [{ source: 'count-a', count: 1 }, { source: 'count-b', count: 1 }]);
});

test('patchThread_DoneOnThread_PatchesEveryRowOfThatThreadOnly', () => {
  store.upsertItems([
    buildItem({ source: 'done-source', externalId: 'd-1' }),
    buildItem({ source: 'done-source', externalId: 'd-2' }),
    buildItem({ source: 'done-source', externalId: 'd-3', threadId: 'other-thread' }),
  ]);

  const updatedCount = store.patchThread('done-source', 'sample-thread', { state: 'done', snoozeUntil: null }, untilTime);
  const states = store.listItems({ source: 'done-source', limit: 10 }).map(row => `${row.externalId}:${row.state}`).sort();

  assert.equal(updatedCount, 2);
  assert.deepEqual(states, ['d-1:done', 'd-2:done', 'd-3:new']);
});

test('patchThread_SnoozeThreadWithDoneRow_LeavesDoneRowDone', () => {
  store.upsertItems([
    buildItem({ source: 'snooze-source', externalId: 's-1' }),
    buildItem({ source: 'snooze-source', externalId: 's-2' }),
  ]);
  store.patchItem('snooze-source', 's-2', { state: 'done', snoozeUntil: null });

  const updatedCount = store.patchThread('snooze-source', 'sample-thread', { state: 'snoozed', snoozeUntil: '2026-12-12T08:00:00.000Z' }, untilTime);
  const states = store.listItems({ source: 'snooze-source', limit: 10 }).map(row => `${row.externalId}:${row.state}`).sort();

  assert.equal(updatedCount, 1);
  assert.deepEqual(states, ['s-1:snoozed', 's-2:done']);
});

test('patchThread_RowNewerThanUntilTime_StaysNew', () => {
  store.upsertItems([
    buildItem({ source: 'until-source', externalId: 'u-1' }),
    buildItem({ source: 'until-source', externalId: 'u-2', time: '2026-12-11T11:00:00.000Z' }),
  ]);

  const updatedCount = store.patchThread('until-source', 'sample-thread', { state: 'done', snoozeUntil: null }, untilTime);
  const states = store.listItems({ source: 'until-source', limit: 10 }).map(row => `${row.externalId}:${row.state}`).sort();

  assert.equal(updatedCount, 1);
  assert.deepEqual(states, ['u-1:done', 'u-2:new']);
});

test('getCounts_AsksStored_ReturnsPerSourceCounts', async () => {
  store.upsertItems([buildItem({ source: 'route-counts', externalId: 'r-1' }), buildItem({ source: 'route-counts', externalId: 'r-2' })]);

  hubSettings = { ...defaultHubSettings, isEnabled: true };

  const response = await fetch(`${baseUrl}/api/hub/counts`);
  hubSettings = defaultHubSettings;
  const body = (await response.json()) as { newAsks: { source: string; count: number }[] };

  assert.equal(response.status, 200);
  assert.deepEqual(body.newAsks.filter(askCount => askCount.source === 'route-counts'), [{ source: 'route-counts', count: 2 }]);
});

test('getCounts_HubDisabled_ReturnsEmptyList', async () => {
  store.upsertItems([buildItem({ source: 'disabled-counts', externalId: 'x-1' })]);

  const response = await fetch(`${baseUrl}/api/hub/counts`);
  const body = (await response.json()) as { newAsks: { source: string; count: number }[] };

  assert.equal(response.status, 200);
  assert.deepEqual(body.newAsks, []);
});

test('patchThreadRoute_KindOverride_Returns400', async () => {
  const response = await fetch(`${baseUrl}/api/hub/threads/${source}/sample-thread`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state: 'done', untilTime, kindOverride: 'fyi' }),
  });

  assert.equal(response.status, 400);
});
