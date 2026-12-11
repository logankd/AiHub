import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { calendarAdapter } from '../src/server/calendarAdapter.ts';
import { defaultHubSettings } from '../src/server/config.ts';
import type { ConnectorRunResult } from '../src/server/connectorRun.ts';
import { createHubRefresh } from '../src/server/hubRefresh.ts';
import { openHubStore } from '../src/server/hubStore.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

let tempLogFolder: TempLogFolder;
let tempFolder: string;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-hub-refresh-test-');
  tempFolder = tempLogFolder.path;
});

after(async () => {
  await tempLogFolder.restore();
});

function buildRunResult(results: Map<string, string>, missingCallIds: string[]): ConnectorRunResult {
  return {
    results,
    missingCallIds,
    failures: missingCallIds.map(callId => ({ callId, failure: 'hook_missing' as const })),
    attempts: 1,
    costUsd: 0.01,
    durationMs: 5,
    terminalReason: 'hook_stopped',
    deniedTools: [],
  };
}

function buildRefresh(name: string, runConnector: () => Promise<ConnectorRunResult>) {
  const store = openHubStore(join(tempFolder, `${name}.sqlite`), { isPidAlive: () => true });
  const hubRefresh = createHubRefresh({
    store,
    adapters: [calendarAdapter],
    runConnector,
    readSettings: async () => defaultHubSettings,
    port: 4999,
    pid: process.pid,
    now: () => new Date('2026-12-14T08:00:00.000Z'),
    leaseMilliseconds: 60000,
  });
  return { store, hubRefresh };
}

test('refresh_StubRunnerReturnsEvents_WritesItemsAndSuccessRun', async () => {
  const rawResult = JSON.stringify({ events: [{ id: 'sample-event-1', summary: 'Sample meeting', start: { dateTime: '2026-12-14T10:00:00+02:00' }, end: { dateTime: '2026-12-14T11:00:00+02:00' } }] });
  const { store, hubRefresh } = buildRefresh('success', async () => buildRunResult(new Map([['calendar-1', rawResult]]), []));

  const started = hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.equal(started.isJoined, false);
  assert.equal(store.listItems({ limit: 10 }).length, 1);
  const runs = store.listRuns(10);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'success');
  assert.deepEqual(runs[0].itemCounts, { calendar: 1 });
  store.close();
});

test('refresh_SecondTriggerDuringRun_ReturnsSameRunId', async () => {
  const { store, hubRefresh } = buildRefresh('join', async () => buildRunResult(new Map([['calendar-1', JSON.stringify({ events: [] })]]), []));

  const first = hubRefresh.refresh({ trigger: 'manual' });
  const second = hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.equal(second.runId, first.runId);
  assert.equal(second.isJoined, true);
  assert.equal(store.listRuns(10).length, 1);
  store.close();
});

test('refresh_LockHeldByOtherProcess_ReturnsHolderSources', async () => {
  const { store, hubRefresh } = buildRefresh('other-holder', async () => buildRunResult(new Map(), []));
  const now = new Date('2026-12-14T08:00:00.000Z');
  store.tryAcquireLock({ runId: 'holder-run', pid: 1, port: 4998, leaseMilliseconds: 60000, now });
  store.startRun({ id: 'holder-run', trigger: 'timer', sources: ['slack'], startedAt: now.toISOString(), attempt: 1 });

  const started = hubRefresh.refresh({ trigger: 'view', sources: ['calendar'] });
  store.close();

  assert.equal(started.runId, 'holder-run');
  assert.equal(started.isJoined, true);
  assert.deepEqual(started.sources, ['slack']);
});

test('refresh_SourceResultMissing_WritesFailedRunWithFailureWord', async () => {
  const { store, hubRefresh } = buildRefresh('missing', async () => buildRunResult(new Map(), ['calendar-1']));

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  const run = store.listRuns(10)[0];
  assert.equal(run.status, 'failed');
  assert.deepEqual(run.error, [{ source: 'calendar', failure: 'hook_missing' }]);
  store.close();
});

test('refresh_ResultIsNotJson_WritesFailedRunWithNotJson', async () => {
  const { store, hubRefresh } = buildRefresh('not-json', async () => buildRunResult(new Map([['calendar-1', 'plain text']]), []));

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.deepEqual(store.listRuns(10)[0].error, [{ source: 'calendar', failure: 'not_json' }]);
  store.close();
});

test('refresh_ResultHasNoEvents_WritesFailedRunWithBadShape', async () => {
  const { store, hubRefresh } = buildRefresh('no-events', async () => buildRunResult(new Map([['calendar-1', JSON.stringify({ items: [] })]]), []));

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.deepEqual(store.listRuns(10)[0].error, [{ source: 'calendar', failure: 'bad_shape' }]);
  store.close();
});

test('refresh_EventHasNoSummary_WritesFailedRunWithZeroCounts', async () => {
  const rawResult = JSON.stringify({ events: [{ id: 'sample-event-1', start: { dateTime: '2026-12-14T10:00:00+02:00' }, end: { dateTime: '2026-12-14T11:00:00+02:00' } }] });
  const { store, hubRefresh } = buildRefresh('no-summary', async () => buildRunResult(new Map([['calendar-1', rawResult]]), []));

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  const run = store.listRuns(10)[0];
  assert.equal(run.status, 'failed');
  assert.deepEqual(run.error, [{ source: 'calendar', failure: 'store_failed' }]);
  assert.deepEqual(run.itemCounts, { calendar: 0 });
  store.close();
});
