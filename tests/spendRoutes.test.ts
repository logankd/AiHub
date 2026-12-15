import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import { readRunEvents } from '../src/server/runLog.ts';
import { registerSpendRoutes } from '../src/server/spendRoutes.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';
import { createTempStory } from './helpers/tempStory.ts';
import type { TempStory } from './helpers/tempStory.ts';

const now = new Date('2026-12-14T12:00:00Z');

let tempLogFolder: TempLogFolder;
let ownStory: TempStory;
let server: Server;
let baseUrl: string;
let fetchRunListCount = 0;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-spend-routes-test-');
  ownStory = await createTempStory();
  const storyRoot = dirname(ownStory.storyRef.folder);
  const app = express();
  registerSpendRoutes(app, {
    listStories: async () => [{ id: ownStory.storyRef.story, root: storyRoot, session: 'sample-session' }],
    readRunViews: storyFolder => readRunEvents(storyFolder),
    readTimeZone: async () => 'UTC',
    readAgentCost: async () => ({ costUsd: 0 }),
    readSessionCost: async () => undefined,
    listFetchRuns: () => {
      fetchRunListCount += 1;
      return [];
    },
    now: () => now,
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  await ownStory.cleanup();
  await tempLogFolder.restore();
});

test('getSpend_DaysFourteen_Returns200WithEveryGrouping', async () => {
  const response = await fetch(`${baseUrl}/api/spend?days=14`);

  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.days, 14);
  for (const key of ['byDay', 'byProfile', 'byStory', 'byRole', 'byModel', 'phases']) {
    assert.ok(Array.isArray(body[key]), key);
  }
});

test('getSpend_DaysZeroOrNinetyOne_Returns400', async () => {
  for (const days of ['0', '91']) {
    const response = await fetch(`${baseUrl}/api/spend?days=${days}`);

    assert.equal(response.status, 400, days);
    assert.deepEqual(await response.json(), { error: 'Query days must be a whole number from 1 to 90' });
  }
});

test('getSpend_TwoConcurrentCalls_ShareOneBuild', async () => {
  const listCountBefore = fetchRunListCount;

  const [firstResponse, secondResponse] = await Promise.all([fetch(`${baseUrl}/api/spend?days=7`), fetch(`${baseUrl}/api/spend?days=7`)]);

  const firstBody = await firstResponse.json();
  const secondBody = await secondResponse.json();
  assert.equal(firstBody.generatedAt, secondBody.generatedAt);
  assert.equal(fetchRunListCount - listCountBefore, 1);
});
