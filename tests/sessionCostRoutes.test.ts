import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import express from 'express';
import { registerSessionCostRoutes } from '../src/server/sessionCostRoutes.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const claudeId = '11111111-1111-4111-8111-111111111111';
const agyId = '22222222-2222-4222-8222-222222222222';
const unknownId = '33333333-3333-4333-8333-333333333333';
const emptyTokens = { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 };

let tempLogFolder: TempLogFolder;
let server: Server;
let baseUrl: string;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-session-costs-test-');
  const app = express();
  registerSessionCostRoutes(app, {
    readPrices: async () => ({}),
    readSessionCost: async sessionId => {
      if (sessionId === claudeId) {
        return { models: [], tokens: { ...emptyTokens, output: 40 }, costUsd: 0.42, isEstimated: true, unpricedModels: [], tool: 'claude' };
      }

      if (sessionId === agyId) {
        return { models: [], tokens: { ...emptyTokens, output: 7 }, costUsd: undefined, isEstimated: true, unpricedModels: ['gemini-x'], tool: 'agy' };
      }

      return undefined;
    },
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  await tempLogFolder.restore();
});

test('sessionCosts_TwoKnownIds_ReturnsCostPerIdWithTool', async () => {
  const response = await fetch(`${baseUrl}/api/session-costs?ids=${claudeId},${agyId}`);

  const body = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(body.costs[claudeId], { tool: 'claude', costUsd: 0.42, isEstimated: true, unpricedModels: [], outputTokens: 40 });
  assert.deepEqual(body.costs[agyId], { tool: 'agy', costUsd: null, isEstimated: true, unpricedModels: ['gemini-x'], outputTokens: 7 });
});

test('sessionCosts_BadId_Returns400', async () => {
  const response = await fetch(`${baseUrl}/api/session-costs?ids=not-a-uuid`);

  assert.equal(response.status, 400);
});

test('sessionCosts_ThirtyOneIds_Returns400', async () => {
  const ids = Array.from({ length: 31 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);

  const response = await fetch(`${baseUrl}/api/session-costs?ids=${ids.join(',')}`);

  assert.equal(response.status, 400);
});

test('sessionCosts_UnknownId_ReturnsMissing', async () => {
  const response = await fetch(`${baseUrl}/api/session-costs?ids=${unknownId}`);

  const body = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(body.costs[unknownId], { missing: true });
});
