import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import { calendarAdapter } from '../src/server/calendarAdapter.ts';
import { defaultHubSettings } from '../src/server/config.ts';
import { createHubRefresh } from '../src/server/hubRefresh.ts';
import { registerHubRoutes } from '../src/server/hubRoutes.ts';
import { openHubStore } from '../src/server/hubStore.ts';
import type { HubStore } from '../src/server/hubStore.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

let tempLogFolder: TempLogFolder;
let store: HubStore;
let server: Server;
let baseUrl: string;
let hubRefresh: ReturnType<typeof createHubRefresh>;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-hub-routes-test-');
  store = openHubStore(join(tempLogFolder.path,'routes.sqlite'), { isPidAlive: () => true });
  hubRefresh = createHubRefresh({
    store,
    adapters: [calendarAdapter],
    runConnector: async () => ({ results: new Map([['calendar-1', JSON.stringify({ events: [] })]]), missingCallIds: [], failures: [], attempts: 1, costUsd: 0, durationMs: 1, terminalReason: 'hook_stopped', deniedTools: [] }),
    readSettings: async () => defaultHubSettings,
    port: 4998,
    pid: process.pid,
    now: () => new Date(),
    leaseMilliseconds: 60000,
  });
  const app = express();
  app.use(express.json());
  registerHubRoutes(app, { storeHolder: { store }, hubRefresh, readSettings: async () => defaultHubSettings });
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await hubRefresh.whenIdle();
  server.close();
  store.close();
  await tempLogFolder.restore();
});

function postRefresh(body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/api/hub/refresh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

test('getItems_StoreHasItems_ReturnsThem', async () => {
  store.upsertItems([{ source: 'calendar', externalId: 'sample-route-1', title: 'Sample route item', time: '2026-12-14T08:00:00.000Z', kind: 'event', fetchedAt: '2026-12-14T08:00:00.000Z' }]);

  const response = await fetch(`${baseUrl}/api/hub/items?source=calendar`);
  const items = (await response.json()) as { externalId: string }[];

  assert.equal(response.status, 200);
  assert.deepEqual(items.map(item => item.externalId), ['sample-route-1']);
});

test('postRefresh_ManualTrigger_Returns202WithRunId', async () => {
  const response = await postRefresh({ trigger: 'manual' });
  const body = (await response.json()) as { runId: string; isJoined: boolean };
  await hubRefresh.whenIdle();

  assert.equal(response.status, 202);
  assert.equal(typeof body.runId, 'string');
  assert.equal(body.isJoined, false);
});

test('postRefresh_UnknownTrigger_Returns400', async () => {
  const response = await postRefresh({ trigger: 'sample-unknown' });

  assert.equal(response.status, 400);
});

test('getRuns_AfterOneRun_ReturnsIt', async () => {
  const started = (await (await postRefresh({ trigger: 'manual' })).json()) as { runId: string };
  await hubRefresh.whenIdle();

  const runs = (await (await fetch(`${baseUrl}/api/hub/runs`)).json()) as { id: string }[];

  assert.ok(runs.some(run => run.id === started.runId));
});

test('postRefresh_ViewTriggerWhileDisabled_Returns409', async () => {
  const response = await postRefresh({ trigger: 'view' });
  const body = (await response.json()) as { error: string };

  assert.equal(response.status, 409);
  assert.equal(body.error, 'hub is disabled');
});

test('postRefresh_EmptySourcesList_Returns400', async () => {
  const response = await postRefresh({ trigger: 'manual', sources: [] });

  assert.equal(response.status, 400);
});
