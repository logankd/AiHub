import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { defaultHubSettings } from '../src/server/config.ts';
import { dayLogPath } from '../src/server/diagnostics.ts';
import type { HubRefresh } from '../src/server/hubRefresh.ts';
import { startHubScheduler } from '../src/server/hubScheduler.ts';
import { openHubStore } from '../src/server/hubStore.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const insideWorkHours = new Date('2026-12-14T10:30:00Z');
const outsideWorkHours = new Date('2026-12-14T21:00:00Z');

let tempLogFolder: TempLogFolder;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-hub-scheduler-test-');
});

after(async () => {
  await tempLogFolder.restore();
});

function buildScheduler(port: number, name: string, now: Date, sourceNames: string[] = ['calendar']) {
  const store = openHubStore(join(tempLogFolder.path, `${name}.sqlite`), { isPidAlive: () => true });
  const triggers: string[] = [];
  const intervals: number[] = [];
  const hubRefresh = {
    sourceNames,
    refresh: request => {
      triggers.push(request.trigger);
      return { isFloored: false, flooredSources: [], runId: 'sample-run', isJoined: false, sources: ['calendar'] };
    },
    whenIdle: async () => undefined,
  } satisfies HubRefresh;
  const scheduler = startHubScheduler({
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
  return { store, triggers, intervals, scheduler };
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

test('tick_OtherPortWithExpiredSnooze_WakesItemToNew', async () => {
  const { store, scheduler } = buildScheduler(4999, 'port-other-snooze', insideWorkHours);
  await waitForStartupTick();
  store.upsertItems([
    { source: 'gmail:d2d', externalId: 'due', title: 'Due thread', kind: 'ask', fetchedAt: '2026-12-14T07:00:00.000Z' },
    { source: 'gmail:d2d', externalId: 'later', title: 'Later thread', kind: 'ask', fetchedAt: '2026-12-14T07:00:00.000Z' },
  ]);
  store.patchItem('gmail:d2d', 'due', { state: 'snoozed', snoozeUntil: '2026-12-14T08:00:00.000Z' });
  store.patchItem('gmail:d2d', 'later', { state: 'snoozed', snoozeUntil: '2026-12-15T08:00:00.000Z' });

  await scheduler.tick();

  assert.equal(store.readItem('gmail:d2d', 'due')?.state, 'new');
  assert.equal(store.readItem('gmail:d2d', 'due')?.snoozeUntil, null);
  assert.equal(store.readItem('gmail:d2d', 'later')?.state, 'snoozed');
  store.close();
});

test('tick_ExpiredCalendarItem_IsDeleted', async () => {
  const { store, scheduler } = buildScheduler(4999, 'port-other-expired', insideWorkHours);
  await waitForStartupTick();
  store.upsertItems([
    { source: 'calendar', externalId: 'old-event', title: 'Old event', kind: 'event', time: '2026-10-01T08:00:00.000Z', fetchedAt: '2026-12-14T07:00:00.000Z' },
    { source: 'calendar', externalId: 'recent-event', title: 'Recent event', kind: 'event', time: '2026-12-13T08:00:00.000Z', fetchedAt: '2026-12-14T07:00:00.000Z' },
    { source: 'gmail:d2d', externalId: 'old-thread', title: 'Old thread', kind: 'ask', time: '2026-10-01T08:00:00.000Z', fetchedAt: '2026-12-14T07:00:00.000Z' },
  ]);

  await scheduler.tick();

  assert.equal(store.readItem('calendar', 'old-event'), undefined);
  assert.equal(store.readItem('calendar', 'recent-event')?.title, 'Recent event');
  assert.equal(store.readItem('gmail:d2d', 'old-thread')?.title, 'Old thread');
  store.close();
});

test('tick_ExpiredSlackItem_IsDeleted', async () => {
  const { store, scheduler } = buildScheduler(4999, 'port-other-expired-slack', insideWorkHours, ['calendar', 'slack:sample']);
  await waitForStartupTick();
  store.upsertItems([
    { source: 'slack:sample', externalId: 'C0SAMPLE01:1790841600.000100', title: 'Old message', kind: 'fyi', time: '2026-10-01T08:00:00.000Z', fetchedAt: '2026-12-14T07:00:00.000Z' },
    { source: 'slack:sample', externalId: 'C0SAMPLE01:1797231600.000100', title: 'Recent message', kind: 'fyi', time: '2026-12-13T08:00:00.000Z', fetchedAt: '2026-12-14T07:00:00.000Z' },
  ]);

  await scheduler.tick();

  assert.equal(store.readItem('slack:sample', 'C0SAMPLE01:1790841600.000100'), undefined);
  assert.equal(store.readItem('slack:sample', 'C0SAMPLE01:1797231600.000100')?.title, 'Recent message');
  store.close();
});

test('tick_SnoozedTaskPastWake_ReturnsToOpen', async () => {
  const { store, scheduler } = buildScheduler(4999, 'port-other-task-snooze', insideWorkHours);
  await waitForStartupTick();
  const dueTask = store.insertManualTask({ text: 'Due sample task', due: null, now: new Date('2026-12-13T08:00:00.000Z') });
  const laterTask = store.insertManualTask({ text: 'Later sample task', due: null, now: new Date('2026-12-13T08:00:00.000Z') });
  store.patchTask(dueTask.id, { state: 'snoozed', snoozeUntil: '2026-12-14T08:00:00.000Z' });
  store.patchTask(laterTask.id, { state: 'snoozed', snoozeUntil: '2026-12-15T08:00:00.000Z' });

  await scheduler.tick();

  const tasksById = new Map(store.listTasksWithItems({ limit: 10 }).map(task => [task.id, task]));
  assert.equal(tasksById.get(dueTask.id)?.state, 'open');
  assert.equal(tasksById.get(dueTask.id)?.snoozeUntil, null);
  assert.equal(tasksById.get(laterTask.id)?.state, 'snoozed');
  store.close();
});

function buildPresenceScheduler(name: string, readClientLastSeenAt: () => Date | undefined) {
  const store = openHubStore(join(tempLogFolder.path, `${name}.sqlite`), { isPidAlive: () => true });
  const triggers: string[] = [];
  const clock = { now: insideWorkHours };
  const hubRefresh = {
    sourceNames: ['calendar'],
    refresh: request => {
      triggers.push(request.trigger);
      return { isFloored: false, flooredSources: [], runId: 'sample-run', isJoined: false, sources: ['calendar'] };
    },
    whenIdle: async () => undefined,
  } satisfies HubRefresh;
  const scheduler = startHubScheduler({
    port: 4317,
    store,
    hubRefresh,
    readSettings: async () => ({ ...defaultHubSettings, isEnabled: true }),
    setIntervalFunction: () => ({ unref: () => undefined }),
    now: () => clock.now,
    readClientLastSeenAt,
  });
  return { store, triggers, scheduler };
}

function countLogLines(pattern: RegExp): number {
  const logText = readFileSync(dayLogPath(tempLogFolder.path, new Date()), 'utf8');
  return logText.split('\n').filter(line => pattern.test(line)).length;
}

test('tick_ClientAbsentOver60Minutes_SkipsRefreshAndLogsSkipOnce', async () => {
  const skippedBefore = countLogLines(/"event":"hub_timer_skipped".*absent_over_60_min/);
  const { store, triggers, scheduler } = buildPresenceScheduler('presence-absent', () => new Date('2026-12-14T09:29:00.000Z'));
  await waitForStartupTick();

  await scheduler.tick();
  await scheduler.tick();

  assert.deepEqual(triggers, []);
  assert.equal(countLogLines(/"event":"hub_timer_skipped".*absent_over_60_min/) - skippedBefore, 1);
  store.close();
});

test('tick_NoClientEverSeen_SkipsRefreshWithNoClientSeenReason', async () => {
  const skippedBefore = countLogLines(/"event":"hub_timer_skipped".*no_client_seen/);
  const { store, triggers } = buildPresenceScheduler('presence-never', () => undefined);

  await waitForStartupTick();

  assert.deepEqual(triggers, []);
  assert.equal(countLogLines(/"event":"hub_timer_skipped".*no_client_seen/) - skippedBefore, 1);
  store.close();
});

test('tick_ClientPresent_RefreshesWithoutSkipLog', async () => {
  const skippedBefore = countLogLines(/"event":"hub_timer_skipped"/);
  const { store, triggers } = buildPresenceScheduler('presence-present', () => new Date('2026-12-14T10:20:00.000Z'));

  await waitForStartupTick();

  assert.deepEqual(triggers, ['timer']);
  assert.equal(countLogLines(/"event":"hub_timer_skipped"/), skippedBefore);
  store.close();
});

test('tick_ClientAbsentThenPresent_RefreshesWithCatchUpLog', async () => {
  const catchUpBefore = countLogLines(/"event":"hub_timer_catch_up".*"skippedTicks":3/);
  const lastSeen = { at: new Date('2026-12-14T09:00:00.000Z') as Date | undefined };
  const { store, triggers, scheduler } = buildPresenceScheduler('presence-catch-up', () => lastSeen.at);
  await waitForStartupTick();
  await scheduler.tick();
  await scheduler.tick();
  assert.deepEqual(triggers, []);

  lastSeen.at = insideWorkHours;
  await scheduler.tick();

  assert.deepEqual(triggers, ['timer']);
  assert.equal(countLogLines(/"event":"hub_timer_catch_up".*"skippedTicks":3/) - catchUpBefore, 1);
  store.close();
});

test('tick_PresenceReaderThrows_RefreshesAndWarnsOnce', async () => {
  const warnedBefore = countLogLines(/"event":"hub_presence_read_failed"/);
  const { store, triggers, scheduler } = buildPresenceScheduler('presence-throws', () => {
    throw new Error('sample presence failure');
  });
  await waitForStartupTick();

  await scheduler.tick();

  assert.deepEqual(triggers, ['timer']);
  assert.equal(countLogLines(/"event":"hub_presence_read_failed"/) - warnedBefore, 1);
  store.close();
});
