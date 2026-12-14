import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import { defaultHubSettings } from '../src/server/config.ts';
import { registerHubRoutes } from '../src/server/hubRoutes.ts';
import { openHubStore } from '../src/server/hubStore.ts';
import type { HubStore } from '../src/server/hubStore.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

let tempLogFolder: TempLogFolder;
let store: HubStore;
let server: Server;
let baseUrl: string;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-hub-tasks-test-');
  store = openHubStore(join(tempLogFolder.path, 'tasks.sqlite'), { isPidAlive: () => true });
  const app = express();
  app.use(express.json());
  registerHubRoutes(app, {
    storeHolder: { store },
    hubRefresh: undefined,
    readSettings: async () => defaultHubSettings,
    readOpenEvents: async () => [{ key: 'gate-key-1', kind: 'gate', story: 'sample-story', sessionId: 'session-1', text: 'Sample gate' }],
  });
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

test('getMergedTasks_TasksAndGate_ReturnsAll', async () => {
  await sendJson('POST', '/api/hub/tasks', { text: 'Merged sample task' });

  const response = await fetch(`${baseUrl}/api/hub/tasks/merged`);
  const merged = (await response.json()) as { id: string; text: string; origin: string }[];

  assert.equal(response.status, 200);
  assert.equal(merged[0].id, 'gate-key-1');
  assert.ok(merged.some(task => task.text === 'Merged sample task' && task.origin === 'manual'));
});

test('postTask_ValidText_CreatesManualTask', async () => {
  const response = await sendJson('POST', '/api/hub/tasks', { text: 'Posted sample task', due: '2026-12-20' });
  const task = (await response.json()) as { origin: string; state: string; due: string };

  assert.equal(response.status, 201);
  assert.equal(task.origin, 'manual');
  assert.equal(task.state, 'open');
  assert.equal(task.due, '2026-12-20');
});

test('patchTask_Done_SetsState', async () => {
  const created = (await (await sendJson('POST', '/api/hub/tasks', { text: 'Patched sample task' })).json()) as { id: string };

  const response = await sendJson('PATCH', `/api/hub/tasks/${created.id}`, { state: 'done' });
  const task = (await response.json()) as { state: string };

  assert.equal(response.status, 200);
  assert.equal(task.state, 'done');
});

test('patchTask_NotifierKey_Returns404', async () => {
  const response = await sendJson('PATCH', '/api/hub/tasks/gate-key-1', { state: 'done' });

  assert.equal(response.status, 404);
});

test('getTasks_AfterChange_ReturnsSameShapeAsBefore', async () => {
  const response = await fetch(`${baseUrl}/api/hub/tasks`);
  const tasks = (await response.json()) as Record<string, unknown>[];

  assert.ok(tasks.length > 0);
  assert.deepEqual(Object.keys(tasks[0]).sort(), ['createdAt', 'due', 'externalId', 'id', 'origin', 'profile', 'source', 'state', 'text']);
});

test('postTask_ImpossibleDueDate_Returns400', async () => {
  const response = await sendJson('POST', '/api/hub/tasks', { text: 'Impossible date task', due: '2026-02-31' });

  assert.equal(response.status, 400);
});
