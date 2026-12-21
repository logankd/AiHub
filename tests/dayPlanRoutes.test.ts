import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import { defaultHubSettings } from '../src/server/config.ts';
import { registerDayPlanRoutes } from '../src/server/dayPlanRoutes.ts';
import { openHubStore } from '../src/server/hubStore.ts';
import type { HubStore } from '../src/server/hubStore.ts';
import type { TodaySummary } from '../src/server/todaySummary.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const now = new Date('2026-12-21T08:00:00.000Z');
const settings = { ...defaultHubSettings, workHours: { days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], start: '09:00', end: '17:00', timeZone: 'UTC' } };
const summary: TodaySummary = {
  now: now.toISOString(),
  timeZone: 'UTC',
  nextMeeting: { isHubEnabled: true, meeting: null },
  openGates: [],
  runningStories: [],
  yesterdaySpend: { dayText: '2026-12-20', label: 'agent spend', costUsd: 0, agentCount: 0 },
  newAsks: [],
};

let tempLogFolder: TempLogFolder;
let store: HubStore;
let server: Server;
let baseUrl: string;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-day-plan-routes-test-');
  store = openHubStore(join(tempLogFolder.path, 'day-plan.sqlite'), { isPidAlive: () => true });
  const app = express();
  app.use(express.json());
  registerDayPlanRoutes(app, { now: () => now, storeHolder: { store }, readSettings: async () => settings, readTodaySummary: async () => summary });
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.close();
  store.close();
  await tempLogFolder.restore();
});

function sendJson(method: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

test('patchPlanTask_EstimateAndPick_AppearInThePlan', async () => {
  const task = store.insertManualTask({ text: 'Sample plan task', due: null, now });

  const patchResponse = await sendJson('PATCH', `/api/today/plan/tasks/${task.id}`, { estimateMinutes: 45, plannedFor: '2026-12-21' });
  const plan = (await (await fetch(`${baseUrl}/api/today/plan`)).json()) as { day: string; fit: { plannedMinutes: number }; tasks: { id: string; estimateMinutes: number | null; plannedFor: string | null }[] };
  const planTask = plan.tasks.find(candidate => candidate.id === task.id);

  assert.equal(patchResponse.status, 200);
  assert.equal(plan.day, '2026-12-21');
  assert.equal(planTask?.estimateMinutes, 45);
  assert.equal(planTask?.plannedFor, '2026-12-21');
  assert.ok(plan.fit.plannedMinutes >= 45);
});

test('patchPlanTask_ZeroEstimate_Returns400', async () => {
  const task = store.insertManualTask({ text: 'Sample zero estimate task', due: null, now });

  const response = await sendJson('PATCH', `/api/today/plan/tasks/${task.id}`, { estimateMinutes: 0 });

  assert.equal(response.status, 400);
});

test('patchPlanTask_UnknownId_Returns404', async () => {
  const response = await sendJson('PATCH', '/api/today/plan/tasks/sample-unknown-id', { estimateMinutes: 10 });

  assert.equal(response.status, 404);
});

test('postPlanMove_OpenTask_SetsNextWorkDayAndKeepsDueAndState', async () => {
  const task = store.insertManualTask({ text: 'Sample move task', due: '2026-12-21', now });

  const response = await sendJson('POST', '/api/today/plan/move', { taskIds: [task.id] });
  const result = (await response.json()) as { movedCount: number; plannedFor: string };
  const moved = store.listTasksWithItems({ state: 'open', limit: 200 }).find(candidate => candidate.id === task.id);

  assert.equal(response.status, 200);
  assert.deepEqual(result, { movedCount: 1, plannedFor: '2026-12-22' });
  assert.equal(moved?.plannedFor, '2026-12-22');
  assert.equal(moved?.due, '2026-12-21');
  assert.equal(moved?.state, 'open');
});

test('postPlanMove_EmptyList_Returns400', async () => {
  const response = await sendJson('POST', '/api/today/plan/move', { taskIds: [] });

  assert.equal(response.status, 400);
});

test('getNextMeeting_TimedEventToday_ReturnsIt', async () => {
  store.upsertItems([{ source: 'calendar', externalId: 'sample-next-meeting', title: 'Sample standup', time: '2026-12-21T09:00:00.000Z', endAt: '2026-12-21T09:30:00.000Z', kind: 'event', fetchedAt: now.toISOString(), details: { isAllDay: false, joinUrl: 'https://meet.example/abc' } }]);

  const result = (await (await fetch(`${baseUrl}/api/today/next-meeting`)).json()) as { meeting: { title: string; joinUrl: string; isInProgress: boolean } | null };

  assert.equal(result.meeting?.title, 'Sample standup');
  assert.equal(result.meeting?.joinUrl, 'https://meet.example/abc');
  assert.equal(result.meeting?.isInProgress, false);
});
