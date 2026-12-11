import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { defaultHubSettings } from '../src/server/config.ts';
import type { HubRefresh } from '../src/server/hubRefresh.ts';
import { startHubScheduler } from '../src/server/hubScheduler.ts';
import { openHubStore } from '../src/server/hubStore.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const insideWorkHours = new Date('2026-12-14T08:30:00Z');
const outsideWorkHours = new Date('2026-12-14T21:00:00Z');

let tempLogFolder: TempLogFolder;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-hub-scheduler-test-');
});

after(async () => {
  await tempLogFolder.restore();
});

function buildScheduler(port: number, name: string, now: Date) {
  const store = openHubStore(join(tempLogFolder.path, `${name}.sqlite`), { isPidAlive: () => true });
  const triggers: string[] = [];
  const intervals: number[] = [];
  const hubRefresh = {
    sourceNames: ['calendar'],
    refresh: request => {
      triggers.push(request.trigger);
      return { runId: 'sample-run', isJoined: false, sources: ['calendar'] };
    },
    whenIdle: async () => undefined,
  } satisfies HubRefresh;
  startHubScheduler({
    port,
    store,
    hubRefresh,
    readSettings: async () => ({ ...defaultHubSettings, isEnabled: true }),
    setIntervalFunction: (_callback, milliseconds) => {
      intervals.push(milliseconds);
      return { unref: () => undefined };
    },
    now: () => now,
  });
  return { store, triggers, intervals };
}

function waitForStartupTick(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

test('startHubScheduler_Port4317InsideWorkHoursWithNoSuccess_RefreshesOnceAtStart', async () => {
  const { store, triggers, intervals } = buildScheduler(4317, 'port-4317', insideWorkHours);

  await waitForStartupTick();

  assert.deepEqual(intervals, [60000]);
  assert.deepEqual(triggers, ['timer']);
  store.close();
});

test('startHubScheduler_Port4317OutsideWorkHours_DoesNotRefreshAtStart', async () => {
  const { store, triggers } = buildScheduler(4317, 'port-4317-outside', outsideWorkHours);

  await waitForStartupTick();

  assert.deepEqual(triggers, []);
  store.close();
});

test('startHubScheduler_OtherPort_StartsNoFetchTimer', async () => {
  const { store, triggers, intervals } = buildScheduler(4999, 'port-other', insideWorkHours);

  await waitForStartupTick();

  assert.deepEqual(intervals, [60000]);
  assert.deepEqual(triggers, []);
  store.close();
});
