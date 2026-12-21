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

test('getMeetings_StoreHasEvents_ReturnsDays', async () => {
  const meetingsStore = openHubStore(join(tempLogFolder.path, 'meetings.sqlite'), { isPidAlive: () => true });
  meetingsStore.upsertItems([
    {
      source: 'calendar',
      externalId: 'sample-meeting-1',
      title: 'Sample meeting',
      time: '2026-12-11T12:00:00.000Z',
      endAt: '2026-12-11T13:00:00.000Z',
      kind: 'event',
      fetchedAt: '2026-12-11T09:00:00.000Z',
      details: { isAllDay: false, organizer: { email: 'organizer@example.test' }, attendeeCount: 0, attendees: [], joinUrl: 'https://meet.example.test/sample', location: 'Room 1', notesDocIds: [] },
    },
    {
      source: 'calendar',
      externalId: 'sample-meeting-far',
      title: 'Sample far meeting',
      time: '2026-12-30T12:00:00.000Z',
      endAt: '2026-12-30T13:00:00.000Z',
      kind: 'event',
      fetchedAt: '2026-12-11T09:00:00.000Z',
      details: { isAllDay: false, organizer: {}, attendeeCount: 0, attendees: [], notesDocIds: [] },
    },
  ]);
  const meetingsApp = express();
  registerHubRoutes(meetingsApp, { storeHolder: { store: meetingsStore }, hubRefresh: undefined, readSettings: async () => defaultHubSettings, now: () => new Date('2026-12-11T10:00:00.000Z') });
  const meetingsServer = meetingsApp.listen(0, '127.0.0.1');
  await new Promise(resolve => meetingsServer.once('listening', resolve));

  const response = await fetch(`http://127.0.0.1:${(meetingsServer.address() as AddressInfo).port}/api/hub/meetings`);
  const agenda = (await response.json()) as { days: { date: string; events: { id: string; joinUrl: string }[] }[] };
  meetingsServer.close();
  meetingsStore.close();

  assert.equal(response.status, 200);
  assert.deepEqual(agenda.days.map(day => day.date), ['2026-12-11']);
  assert.equal(agenda.days[0].events[0].id, 'sample-meeting-1');
  assert.equal(agenda.days[0].events[0].joinUrl, 'https://meet.example.test/sample');
});

test('getMeetings_StoreNotOpen_Returns503', async () => {
  const closedApp = express();
  registerHubRoutes(closedApp, { storeHolder: { store: undefined }, hubRefresh: undefined, readSettings: async () => defaultHubSettings });
  const closedServer = closedApp.listen(0, '127.0.0.1');
  await new Promise(resolve => closedServer.once('listening', resolve));

  const response = await fetch(`http://127.0.0.1:${(closedServer.address() as AddressInfo).port}/api/hub/meetings`);
  closedServer.close();

  assert.equal(response.status, 503);
});

test('postRefresh_EmptySourcesList_Returns400', async () => {
  const response = await postRefresh({ trigger: 'manual', sources: [] });

  assert.equal(response.status, 400);
});

function patchItem(source: string, externalId: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/api/hub/items/${encodeURIComponent(source)}/${encodeURIComponent(externalId)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

function upsertMail(externalId: string, kind: string): void {
  store.upsertItems([{ source: 'gmail:sample', externalId, title: `Sample ${externalId}`, time: '2026-12-11T08:00:00.000Z', kind, fetchedAt: '2026-12-11T08:00:00.000Z' }]);
}

test('getItems_StateAndKindFilters_ReturnMatchingItems', async () => {
  upsertMail('sample-filter-ask', 'ask');
  upsertMail('sample-filter-fyi', 'fyi');
  await patchItem('gmail:sample', 'sample-filter-fyi', { state: 'done' });

  const byState = (await (await fetch(`${baseUrl}/api/hub/items?source=gmail:sample&state=done`)).json()) as { externalId: string }[];
  const byKind = (await (await fetch(`${baseUrl}/api/hub/items?source=gmail:sample&kind=ask`)).json()) as { externalId: string }[];

  assert.deepEqual(byState.map(item => item.externalId), ['sample-filter-fyi']);
  assert.deepEqual(byKind.map(item => item.externalId), ['sample-filter-ask']);
});

test('getItems_UnknownState_Returns400', async () => {
  const response = await fetch(`${baseUrl}/api/hub/items?state=sample-unknown`);

  assert.equal(response.status, 400);
});

test('getItems_BadKind_Returns400', async () => {
  const response = await fetch(`${baseUrl}/api/hub/items?kind=Bad-Kind`);

  assert.equal(response.status, 400);
});

test('patchItem_SnoozeThenWake_ReturnsItemToNew', async () => {
  upsertMail('sample-snooze', 'ask');
  const snoozeUntil = new Date(Date.now() + 60000).toISOString();

  const response = await patchItem('gmail:sample', 'sample-snooze', { state: 'snoozed', snoozeUntil });
  const snoozed = (await response.json()) as { state: string; snoozeUntil: string };
  store.wakeSnoozedItems(new Date(Date.now() + 120000));
  const woken = store.readItem('gmail:sample', 'sample-snooze');

  assert.equal(response.status, 200);
  assert.equal(snoozed.state, 'snoozed');
  assert.equal(snoozed.snoozeUntil, snoozeUntil);
  assert.equal(woken?.state, 'new');
  assert.equal(woken?.snoozeUntil, null);
});

test('patchItem_SnoozeWithoutUntil_Returns400', async () => {
  upsertMail('sample-snooze-missing', 'ask');

  const response = await patchItem('gmail:sample', 'sample-snooze-missing', { state: 'snoozed' });

  assert.equal(response.status, 400);
});

test('patchItem_KindOverride_ReturnsShownKind', async () => {
  upsertMail('sample-override', 'ask');

  const response = await patchItem('gmail:sample', 'sample-override', { kindOverride: 'noise' });
  const item = (await response.json()) as { kind: string; kindOverride: string; shownKind: string };

  assert.equal(response.status, 200);
  assert.equal(item.kind, 'ask');
  assert.equal(item.kindOverride, 'noise');
  assert.equal(item.shownKind, 'noise');
});

test('patchItem_UnknownItem_Returns404', async () => {
  const response = await patchItem('gmail:sample', 'sample-missing', { state: 'done' });

  assert.equal(response.status, 404);
});

test('getLinks_ItemHasSuggestedLink_ReturnsIt', async () => {
  upsertMail('sample-links', 'ask');
  store.applySummaries({
    source: 'gmail:sample',
    cutoff: '2026-11-01T00:00:00.000Z',
    now: '2026-12-11T09:00:00.000Z',
    summaries: [{ externalId: 'sample-links', kind: 'ask', summary: 'Sample summary', asks: [{ text: 'Sample ask' }], links: [{ targetKind: 'story', targetId: 'sample-story' }] }],
  });

  const response = await fetch(`${baseUrl}/api/hub/items/${encodeURIComponent('gmail:sample')}/sample-links/links`);
  const links = (await response.json()) as { targetId: string; status: string }[];

  assert.equal(response.status, 200);
  assert.deepEqual(links.map(link => [link.targetId, link.status]), [['sample-story', 'suggested']]);
});

test('getLinks_UnknownItem_Returns404', async () => {
  const response = await fetch(`${baseUrl}/api/hub/items/${encodeURIComponent('gmail:sample')}/sample-missing/links`);

  assert.equal(response.status, 404);
});

test('getTasks_AfterSummary_ReturnsOpenTask', async () => {
  const response = await fetch(`${baseUrl}/api/hub/tasks?state=open`);
  const tasks = (await response.json()) as { text: string; origin: string }[];

  assert.equal(response.status, 200);
  assert.ok(tasks.some(task => task.text === 'Sample ask' && task.origin === 'model'));
});

test('getTasks_UnknownState_Returns400', async () => {
  const response = await fetch(`${baseUrl}/api/hub/tasks?state=sample-unknown`);

  assert.equal(response.status, 400);
});

test('postRefresh_ManualInsideFloor_Returns200Floored', async () => {
  const flooredStore = openHubStore(join(tempLogFolder.path, 'routes-floored.sqlite'), { isPidAlive: () => true });
  const flooredRefresh = createHubRefresh({
    store: flooredStore,
    adapters: [calendarAdapter],
    runConnector: async () => ({ results: new Map([['calendar-1', JSON.stringify({ events: [] })]]), missingCallIds: [], failures: [], attempts: 1, costUsd: 0, durationMs: 1, terminalReason: 'hook_stopped', deniedTools: [] }),
    readSettings: async () => defaultHubSettings,
    port: 4997,
    pid: process.pid,
    now: () => new Date(),
    leaseMilliseconds: 60000,
    manualFloorMinutes: 2,
  });
  const flooredApp = express();
  flooredApp.use(express.json());
  registerHubRoutes(flooredApp, { storeHolder: { store: flooredStore }, hubRefresh: flooredRefresh, readSettings: async () => defaultHubSettings });
  const flooredServer = flooredApp.listen(0, '127.0.0.1');
  await new Promise(resolve => flooredServer.once('listening', resolve));
  const flooredUrl = `http://127.0.0.1:${(flooredServer.address() as AddressInfo).port}/api/hub/refresh`;
  const post = () => fetch(flooredUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ trigger: 'manual' }) });

  const firstResponse = await post();
  await flooredRefresh.whenIdle();
  const secondResponse = await post();
  const body = (await secondResponse.json()) as { isFloored: boolean; runId: string | null; flooredSources: { source: string }[] };
  flooredServer.close();
  flooredStore.close();

  assert.equal(firstResponse.status, 202);
  assert.equal(secondResponse.status, 200);
  assert.equal(body.isFloored, true);
  assert.equal(body.runId, null);
  assert.deepEqual(body.flooredSources.map(flooredSource => flooredSource.source), ['calendar']);
});
