import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { openHubStore } from '../src/server/hubStore.ts';
import type { HubItemInput, ThreadSummary } from '../src/server/hubStore.ts';

let tempFolder: string;

before(async () => {
  tempFolder = await mkdtemp(join(tmpdir(), 'aihub-hub-store-test-'));
});

after(async () => {
  await rm(tempFolder, { recursive: true, force: true });
});

function buildItem(overrides: Partial<HubItemInput>): HubItemInput {
  return {
    source: 'calendar',
    externalId: 'event-1',
    title: 'Sample meeting',
    time: '2026-12-11T08:00:00.000Z',
    text: 'Sample body',
    kind: 'event',
    fetchedAt: '2026-12-11T08:05:00.000Z',
    ...overrides,
  };
}

function openStore(name: string, isPidAlive: (pid: number) => boolean = () => true) {
  return openHubStore(join(tempFolder, `${name}.sqlite`), { isPidAlive });
}

test('upsertItems_SameSourceAndExternalIdTwice_KeepsOneRow', () => {
  const store = openStore('upsert');
  store.upsertItems([buildItem({ title: 'First title' })]);
  store.upsertItems([buildItem({ title: 'Second title' })]);

  const items = store.listItems({ limit: 10 });
  store.close();

  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Second title');
});

test('finishRun_AfterStartRun_WritesOneFetchRunsRow', () => {
  const store = openStore('runs');
  store.startRun({ id: 'run-1', trigger: 'manual', sources: ['calendar'], startedAt: '2026-12-11T08:00:00.000Z', attempt: 1 });
  const isFinished = store.finishRun({ id: 'run-1', status: 'success', endedAt: '2026-12-11T08:01:00.000Z', attempt: 1, itemCounts: { calendar: 3 } });

  const runs = store.listRuns(10);
  const lastSuccess = store.readLastSuccess();
  store.close();

  assert.equal(isFinished, true);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'success');
  assert.deepEqual(runs[0].itemCounts, { calendar: 3 });
  assert.equal(lastSuccess?.id, 'run-1');
});

test('readRun_AfterStartRun_ReturnsRunSources', () => {
  const store = openStore('read-run');
  store.startRun({ id: 'run-1', trigger: 'view', sources: ['calendar'], startedAt: '2026-12-11T08:00:00.000Z', attempt: 1 });

  const run = store.readRun('run-1');
  store.close();

  assert.deepEqual(run?.sources, ['calendar']);
  assert.equal(run?.status, 'running');
});

test('listRunsWithSourceSince_RunsOfOtherSourcesAndOlderRuns_ReturnsOnlyMatchingRecentRuns', () => {
  const store = openStore('runs-with-source');
  store.startRun({ id: 'run-old-notes', trigger: 'manual', sources: ['calendar', 'notes'], startedAt: '2026-12-11T06:00:00.000Z', attempt: 1 });
  store.startRun({ id: 'run-recent-notes', trigger: 'manual', sources: ['calendar', 'notes'], startedAt: '2026-12-11T07:30:00.000Z', attempt: 1 });
  for (let runNumber = 1; runNumber <= 60; runNumber++) {
    store.startRun({ id: `run-calendar-${runNumber}`, trigger: 'view', sources: ['calendar'], startedAt: new Date(Date.UTC(2026, 11, 11, 7, 40, runNumber)).toISOString(), attempt: 1 });
  }

  const runs = store.listRunsWithSourceSince('notes', '2026-12-11T07:00:00.000Z');
  store.close();

  assert.deepEqual(runs.map(run => run.id), ['run-recent-notes']);
});

test('clearExpiredText_ItemOlderThanRetention_ClearsTextKeepsTitle', () => {
  const store = openStore('retention');
  store.upsertItems([
    buildItem({ externalId: 'old', title: 'Old title', time: '2026-10-01T08:00:00.000Z' }),
    buildItem({ externalId: 'new', title: 'New title', time: '2026-12-10T08:00:00.000Z' }),
  ]);

  const clearedCount = store.clearExpiredText(new Date('2026-12-11T08:00:00.000Z'), 30);
  const items = store.listItems({ limit: 10 });
  store.close();

  const oldItem = items.find(item => item.externalId === 'old');
  const newItem = items.find(item => item.externalId === 'new');
  assert.equal(clearedCount, 1);
  assert.equal(oldItem?.text, null);
  assert.equal(oldItem?.title, 'Old title');
  assert.equal(newItem?.text, 'Sample body');
});

test('tryAcquireLock_HeldByOtherLiveRun_ReturnsHolderRunId', () => {
  const firstStore = openStore('lock-live');
  const secondStore = openStore('lock-live');
  const now = new Date('2026-12-11T08:00:00.000Z');

  const firstResult = firstStore.tryAcquireLock({ runId: 'run-a', pid: 100, port: 4317, leaseMilliseconds: 60000, now });
  const secondResult = secondStore.tryAcquireLock({ runId: 'run-b', pid: 200, port: 4318, leaseMilliseconds: 60000, now });
  firstStore.close();
  secondStore.close();

  assert.deepEqual(firstResult, { isAcquired: true });
  assert.deepEqual(secondResult, { isAcquired: false, holderRunId: 'run-a' });
});

test('tryAcquireLock_HolderPidDead_TakesLock', () => {
  const firstStore = openStore('lock-dead');
  const secondStore = openStore('lock-dead', pid => pid !== 100);
  const now = new Date('2026-12-11T08:00:00.000Z');

  firstStore.tryAcquireLock({ runId: 'run-a', pid: 100, port: 4317, leaseMilliseconds: 60000, now });
  const secondResult = secondStore.tryAcquireLock({ runId: 'run-b', pid: 200, port: 4318, leaseMilliseconds: 60000, now });
  firstStore.close();
  secondStore.close();

  assert.deepEqual(secondResult, { isAcquired: true });
});

test('closeStaleRuns_RunningRowWithoutLiveLock_MarksInterrupted', () => {
  const store = openStore('stale');
  store.startRun({ id: 'run-stale', trigger: 'timer', sources: ['calendar'], startedAt: '2026-12-11T08:00:00.000Z', attempt: 1 });

  const closedCount = store.closeStaleRuns(new Date('2026-12-11T09:00:00.000Z'));
  const runs = store.listRuns(10);
  store.close();

  assert.equal(closedCount, 1);
  assert.equal(runs[0].status, 'failed');
  assert.deepEqual(runs[0].error, [{ source: 'all', failure: 'interrupted' }]);
});

function buildThread(overrides: Partial<HubItemInput>): HubItemInput {
  return { source: 'gmail:d2d', externalId: 'thread-1', title: 'Sample thread', kind: 'ask', fetchedAt: '2026-12-11T08:00:00.000Z', ...overrides };
}

function buildSummary(overrides: Partial<ThreadSummary>): ThreadSummary {
  return { externalId: 'thread-1', kind: 'ask', summary: 'Sample summary', asks: [], links: [], ...overrides };
}

test('openHubStore_OldSchemaFile_GainsNewColumnsAndTables', () => {
  const path = join(tempFolder, 'old-schema.sqlite');
  const oldDatabase = new DatabaseSync(path);
  oldDatabase.exec(`CREATE TABLE items (
    source TEXT NOT NULL, external_id TEXT NOT NULL, thread_id TEXT, title TEXT NOT NULL, sender TEXT,
    time TEXT NOT NULL, text TEXT, url TEXT, kind TEXT NOT NULL, summary TEXT,
    state TEXT NOT NULL DEFAULT 'new', profile TEXT, fetched_at TEXT NOT NULL,
    PRIMARY KEY (source, external_id))`);
  oldDatabase.close();

  const store = openHubStore(path, { isPidAlive: () => true });
  store.close();

  const upgradedDatabase = new DatabaseSync(path);
  const columnNames = (upgradedDatabase.prepare('PRAGMA table_info(items)').all() as { name: string }[]).map(column => column.name);
  const tableNames = (upgradedDatabase.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(table => table.name);
  upgradedDatabase.close();
  assert.ok(columnNames.includes('kind_override'));
  assert.ok(columnNames.includes('snooze_until'));
  assert.ok(tableNames.includes('links'));
  assert.ok(tableNames.includes('tasks'));
});

test('upsertItems_WithoutTime_StoresFetchedAtAndRefetchKeepsLocalFields', () => {
  const store = openStore('first-seen');
  const cutoff = '2026-11-01T00:00:00.000Z';
  store.upsertItems([buildThread({})]);
  store.patchItem('gmail:d2d', 'thread-1', { state: 'snoozed', snoozeUntil: '2026-12-20T08:00:00.000Z', kindOverride: 'fyi' });
  store.applySummaries({ source: 'gmail:d2d', cutoff, now: '2026-12-11T08:01:00.000Z', summaries: [buildSummary({})] });

  store.upsertItems([buildThread({ title: 'Renamed thread', fetchedAt: '2026-12-12T08:00:00.000Z' })]);
  const item = store.readItem('gmail:d2d', 'thread-1');
  store.close();

  assert.equal(item?.time, '2026-12-11T08:00:00.000Z');
  assert.equal(item?.fetchedAt, '2026-12-12T08:00:00.000Z');
  assert.equal(item?.title, 'Renamed thread');
  assert.equal(item?.state, 'snoozed');
  assert.equal(item?.snoozeUntil, '2026-12-20T08:00:00.000Z');
  assert.equal(item?.kindOverride, 'fyi');
  assert.equal(item?.summary, 'Sample summary');
});

test('upsertItems_WithTimeOnRefetch_OverwritesTime', () => {
  const store = openStore('calendar-time');
  store.upsertItems([buildItem({ time: '2026-12-11T08:00:00.000Z' })]);
  store.upsertItems([buildItem({ time: '2026-12-12T09:00:00.000Z' })]);

  const item = store.readItem('calendar', 'event-1');
  store.close();

  assert.equal(item?.time, '2026-12-12T09:00:00.000Z');
});

test('upsertItems_PastRetention_LeavesTextAndSummaryNull', () => {
  const store = openStore('r8');
  const retention = { now: new Date('2026-12-11T08:00:00.000Z'), retentionDays: 30 };
  store.upsertItems([buildItem({ time: '2026-12-10T08:00:00.000Z' })], retention);
  store.applySummaries({ source: 'calendar', cutoff: '2026-11-01T00:00:00.000Z', now: '2026-12-11T08:01:00.000Z', summaries: [buildSummary({ externalId: 'event-1', kind: 'event' })] });

  store.upsertItems([buildItem({ time: '2026-10-01T08:00:00.000Z', externalId: 'old-event' })], retention);
  store.upsertItems([buildItem({ time: '2026-10-01T08:00:00.000Z' })], retention);
  const oldItem = store.readItem('calendar', 'old-event');
  const refetchedItem = store.readItem('calendar', 'event-1');
  store.close();

  assert.equal(oldItem?.text, null);
  assert.equal(refetchedItem?.text, null);
  assert.equal(refetchedItem?.summary, null);
});

test('clearExpiredText_NullTextWithSummary_ClearsSummary', () => {
  const store = openStore('clear-summary');
  store.upsertItems([buildThread({ time: '2026-10-01T08:00:00.000Z' })]);
  store.applySummaries({ source: 'gmail:d2d', cutoff: '2026-09-01T00:00:00.000Z', now: '2026-12-11T08:01:00.000Z', summaries: [buildSummary({})] });

  const clearedCount = store.clearExpiredText(new Date('2026-12-11T08:00:00.000Z'), 30);
  const item = store.readItem('gmail:d2d', 'thread-1');
  store.close();

  assert.equal(clearedCount, 1);
  assert.equal(item?.summary, null);
});

test('wakeSnoozedItems_PastSnoozeUntil_ReturnsItemToNew', () => {
  const store = openStore('wake');
  store.upsertItems([buildThread({ externalId: 'due' }), buildThread({ externalId: 'later' })]);
  store.patchItem('gmail:d2d', 'due', { state: 'snoozed', snoozeUntil: '2026-12-11T09:00:00.000Z' });
  store.patchItem('gmail:d2d', 'later', { state: 'snoozed', snoozeUntil: '2026-12-12T09:00:00.000Z' });

  const wokenCount = store.wakeSnoozedItems(new Date('2026-12-11T10:00:00.000Z'));
  const dueItem = store.readItem('gmail:d2d', 'due');
  const laterItem = store.readItem('gmail:d2d', 'later');
  store.close();

  assert.equal(wokenCount, 1);
  assert.equal(dueItem?.state, 'new');
  assert.equal(laterItem?.state, 'snoozed');
});

test('listUnsummarisedThreads_MixedRows_SkipsSummarisedDoneAndNoise', () => {
  const store = openStore('unsummarised');
  const cutoff = '2026-11-01T00:00:00.000Z';
  store.upsertItems([
    buildThread({ externalId: 'open' }),
    buildThread({ externalId: 'summarised' }),
    buildThread({ externalId: 'done' }),
    buildThread({ externalId: 'noise', kind: 'noise' }),
    buildThread({ externalId: 'tracker', kind: 'tracker' }),
  ]);
  store.applySummaries({ source: 'gmail:d2d', cutoff, now: '2026-12-11T08:01:00.000Z', summaries: [buildSummary({ externalId: 'summarised' })] });
  store.patchItem('gmail:d2d', 'done', { state: 'done' });

  const threads = store.listUnsummarisedThreads({ source: 'gmail:d2d', cutoff, limit: 20 });
  store.close();

  assert.deepEqual(threads.map(thread => thread.externalId), ['open']);
});

test('listUnsummarisedSlackThreads_ThreadAlreadySummarised_LeavesItOut', () => {
  const store = openStore('unsummarised-slack');
  const cutoff = '2026-11-01T00:00:00.000Z';
  store.upsertItems([
    buildThread({ source: 'slack:d2d', externalId: 'summarised-1', threadId: 'thread-a', time: '2026-12-11T08:00:00.000Z' }),
    buildThread({ source: 'slack:d2d', externalId: 'summarised-2', threadId: 'thread-a', time: '2026-12-11T09:00:00.000Z' }),
    buildThread({ source: 'slack:d2d', externalId: 'open-1', threadId: 'thread-b', time: '2026-12-11T08:00:00.000Z' }),
    buildThread({ source: 'slack:d2d', externalId: 'open-2', threadId: 'thread-b', time: '2026-12-11T09:30:00.000Z' }),
  ]);
  store.applySummaries({ source: 'slack:d2d', cutoff, now: '2026-12-11T10:00:00.000Z', summaries: [buildSummary({ externalId: 'summarised-1' })] });

  const threads = store.listUnsummarisedSlackThreads({ source: 'slack:d2d', cutoff, limit: 20 });
  const texts = store.listThreadTexts('slack:d2d', 'thread-b', 3);
  store.close();

  assert.deepEqual(threads.map(thread => thread.externalId), ['open-2']);
  assert.deepEqual(texts.map(row => row.externalId), ['open-2', 'open-1']);
});

test('applySummaries_ValidSummary_WritesSummaryOverrideTaskAndLink', () => {
  const store = openStore('apply');
  store.upsertItems([buildThread({})]);

  const appliedCount = store.applySummaries({
    source: 'gmail:d2d',
    cutoff: '2026-11-01T00:00:00.000Z',
    now: '2026-12-11T08:01:00.000Z',
    summaries: [buildSummary({ kind: 'noise', asks: [{ text: 'Reply to sender', due: '2026-12-15' }], links: [{ targetKind: 'story', targetId: 'sample-story' }] })],
  });
  const item = store.readItem('gmail:d2d', 'thread-1');
  const tasks = store.listTasks({ state: 'open', limit: 10 });
  const links = store.listLinks('gmail:d2d', 'thread-1');
  store.close();

  assert.equal(appliedCount, 1);
  assert.equal(item?.summary, 'Sample summary');
  assert.equal(item?.kindOverride, 'noise');
  assert.equal(item?.shownKind, 'noise');
  assert.equal(item?.kind, 'ask');
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].text, 'Reply to sender');
  assert.equal(tasks[0].due, '2026-12-15');
  assert.equal(tasks[0].origin, 'model');
  assert.equal(links.length, 1);
  assert.equal(links[0].status, 'suggested');
  assert.equal(links[0].targetId, 'sample-story');
});

test('listItems_StateAndKindFilters_ReturnMatchingRowsOnly', () => {
  const store = openStore('filters');
  store.upsertItems([buildThread({ externalId: 'first' }), buildThread({ externalId: 'second' }), buildThread({ externalId: 'third' })]);
  store.patchItem('gmail:d2d', 'second', { state: 'done' });
  store.patchItem('gmail:d2d', 'third', { kindOverride: 'fyi' });

  const doneItems = store.listItems({ state: 'done', limit: 10 });
  const fyiItems = store.listItems({ kind: 'fyi', limit: 10 });
  const askItems = store.listItems({ kind: 'ask', limit: 10 });
  store.close();

  assert.deepEqual(doneItems.map(item => item.externalId), ['second']);
  assert.deepEqual(fyiItems.map(item => item.externalId), ['third']);
  assert.deepEqual(askItems.map(item => item.externalId).sort(), ['first', 'second']);
});

test('readLastFetchedAt_AndCountInsertedEligible_ReflectOwnSourceRows', () => {
  const store = openStore('seen');
  store.upsertItems([buildThread({ externalId: 'ask-thread' }), buildThread({ externalId: 'noise-thread', kind: 'noise' }), buildItem({})]);

  const lastFetchedAt = store.readLastFetchedAt('gmail:d2d');
  const missingFetchedAt = store.readLastFetchedAt('gmail:other');
  const insertedCount = store.countInsertedEligible({ source: 'gmail:d2d', seenAt: '2026-12-11T08:00:00.000Z' });
  store.close();

  assert.equal(lastFetchedAt?.toISOString(), '2026-12-11T08:00:00.000Z');
  assert.equal(missingFetchedAt, undefined);
  assert.equal(insertedCount, 1);
});

test('upsertItems_CalendarRowMissingFromWindow_DeletesRowAndLinksKeepsTasks', () => {
  const store = openStore('replace-window');
  store.upsertItems([
    buildItem({ externalId: 'kept-event' }),
    buildItem({ externalId: 'missing-event' }),
    buildItem({ externalId: 'outside-event', time: '2026-12-20T08:00:00.000Z' }),
    buildItem({ source: 'notes', externalId: 'other-source' }),
  ]);
  store.applySummaries({
    source: 'calendar',
    cutoff: '2026-11-01T00:00:00.000Z',
    now: '2026-12-11T08:01:00.000Z',
    summaries: [{ externalId: 'missing-event', kind: 'event', summary: 'Sample summary', asks: [{ text: 'Sample ask' }], links: [{ targetKind: 'project', targetId: 'sample-project' }] }],
  });

  const result = store.upsertItems(
    [buildItem({ externalId: 'kept-event' })],
    undefined,
    [{ source: 'calendar', fromTime: '2026-12-10T00:00:00.000Z', untilTime: '2026-12-12T00:00:00.000Z' }],
  );

  const remainingIds = store.listItems({ limit: 10 }).map(item => `${item.source}:${item.externalId}`).sort();
  const links = store.listLinks('calendar', 'missing-event');
  const tasks = store.listTasks({ limit: 10 });
  store.close();
  assert.deepEqual(result.deletedIds, [{ source: 'calendar', externalId: 'missing-event' }]);
  assert.deepEqual(remainingIds, ['calendar:kept-event', 'calendar:outside-event', 'notes:other-source']);
  assert.equal(links.length, 0);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].externalId, 'missing-event');
});

test('upsertItems_ItemOlderThanRetentionCutoff_StoresNoText', () => {
  const store = openStore('no-text-old');
  const retention = { now: new Date('2026-12-11T08:00:00.000Z'), retentionDays: 30 };

  store.upsertItems([buildItem({ externalId: 'old-event', time: '2026-10-01T08:00:00.000Z' }), buildItem({ externalId: 'new-event' })], retention);

  const oldItem = store.readItem('calendar', 'old-event');
  const newItem = store.readItem('calendar', 'new-event');
  store.close();
  assert.equal(oldItem?.text, null);
  assert.equal(newItem?.text, 'Sample body');
});

test('upsertItems_ItemWithEndAndDetails_ReadsThemBack', () => {
  const store = openStore('end-details');
  const details = { isAllDay: false, attendeeCount: 2, attendees: [{ email: 'first@example.com', name: 'First Person' }] };

  store.upsertItems([buildItem({ endAt: '2026-12-11T09:00:00.000Z', details })]);

  const item = store.readItem('calendar', 'event-1');
  store.close();
  assert.equal(item?.endAt, '2026-12-11T09:00:00.000Z');
  assert.deepEqual(item?.details, details);
});

test('readNextItem_EventInProgress_SkipsItForTheLaterEvent', () => {
  const store = openStore('next-item');
  store.upsertItems([
    buildItem({ externalId: 'in-progress-all-day', time: '2026-12-11T00:00:00.000Z', endAt: '2026-12-12T00:00:00.000Z' }),
    buildItem({ externalId: 'later-meeting', time: '2026-12-11T15:00:00.000Z', endAt: '2026-12-11T16:00:00.000Z' }),
  ]);

  const nextItem = store.readNextItem('calendar', '2026-12-11T10:00:00.000Z');
  const noItem = store.readNextItem('calendar', '2026-12-11T15:00:00.000Z');

  store.close();
  assert.equal(nextItem?.externalId, 'later-meeting');
  assert.equal(noItem, undefined);
});

test('deleteExpiredItems_ItemsOlderThanRetention_DeletesNamedSourcesOnly', () => {
  const store = openStore('delete-expired');
  store.upsertItems([
    buildItem({ externalId: 'old-event', time: '2026-10-01T08:00:00.000Z' }),
    buildItem({ externalId: 'old-ended-late', time: '2026-10-01T08:00:00.000Z', endAt: '2026-12-10T08:00:00.000Z' }),
    buildItem({ externalId: 'new-event' }),
    buildItem({ source: 'notes', externalId: 'old-notes', time: '2026-10-01T08:00:00.000Z' }),
    buildItem({ source: 'gmail:d2d', externalId: 'old-thread', time: '2026-10-01T08:00:00.000Z' }),
  ]);

  const deletedCount = store.deleteExpiredItems(new Date('2026-12-11T08:00:00.000Z'), 30, ['calendar', 'notes']);

  const remainingIds = store.listItems({ limit: 10 }).map(item => `${item.source}:${item.externalId}`).sort();
  store.close();
  assert.equal(deletedCount, 2);
  assert.deepEqual(remainingIds, ['calendar:new-event', 'calendar:old-ended-late', 'gmail:d2d:old-thread']);
});

test('listItems_Until_LeavesLaterItemsOut', () => {
  const store = openStore('until');
  store.upsertItems([
    buildItem({ externalId: 'early-event', time: '2026-12-11T08:00:00.000Z' }),
    buildItem({ externalId: 'late-event', time: '2026-12-20T08:00:00.000Z' }),
  ]);

  const items = store.listItems({ until: '2026-12-15T00:00:00.000Z', limit: 10 });
  store.close();

  assert.deepEqual(items.map(item => item.externalId), ['early-event']);
});

const sampleRetention = { now: new Date('2026-12-14T08:00:00.000Z'), retentionDays: 14 };

test('setThreadDetails_StoredThread_SetsTimeTextAndMarker', () => {
  const store = openStore('thread-details');
  store.upsertItems([buildThread({ externalId: 'thread-1' }), buildThread({ externalId: 'thread-2' })], sampleRetention);

  const changedCount = store.setThreadDetails('gmail:d2d', [{ externalId: 'thread-1', time: '2026-12-13T09:30:00.000Z', text: 'Sample snippet' }], sampleRetention);
  const detailedItem = store.readItem('gmail:d2d', 'thread-1');
  const untouchedItem = store.readItem('gmail:d2d', 'thread-2');
  store.close();

  assert.equal(changedCount, 1);
  assert.equal(detailedItem?.time, '2026-12-13T09:30:00.000Z');
  assert.equal(detailedItem?.text, 'Sample snippet');
  assert.deepEqual(detailedItem?.details, { detailAt: '2026-12-14T08:00:00.000Z' });
  assert.equal(untouchedItem?.details, null);
});

test('setThreadDetails_TimeBeforeRetentionCutoff_DropsText', () => {
  const store = openStore('thread-details-old');
  store.upsertItems([buildThread({})], sampleRetention);

  store.setThreadDetails('gmail:d2d', [{ externalId: 'thread-1', time: '2026-10-01T09:30:00.000Z', text: 'Sample snippet' }], sampleRetention);
  const item = store.readItem('gmail:d2d', 'thread-1');
  store.close();

  assert.equal(item?.time, '2026-10-01T09:30:00.000Z');
  assert.equal(item?.text, null);
});

test('listItemsWithoutDetails_MixedRows_ReturnsRecentUndetailedRowsNewestFirst', () => {
  const store = openStore('without-details');
  store.upsertItems([
    buildThread({ externalId: 'older', fetchedAt: '2026-12-13T09:00:00.000Z' }),
    buildThread({ externalId: 'newer', fetchedAt: '2026-12-14T07:00:00.000Z' }),
    buildThread({ externalId: 'detailed', fetchedAt: '2026-12-14T07:00:00.000Z' }),
    buildThread({ externalId: 'expired', fetchedAt: '2026-12-01T07:00:00.000Z' }),
    buildThread({ source: 'gmail:other', externalId: 'other-source', fetchedAt: '2026-12-14T07:00:00.000Z' }),
  ]);
  store.setThreadDetails('gmail:d2d', [{ externalId: 'detailed' }], sampleRetention);

  const rows = store.listItemsWithoutDetails({ source: 'gmail:d2d', fetchedSince: '2026-12-13T00:00:00.000Z', limit: 10 });
  store.close();

  assert.deepEqual(rows.map(row => row.externalId), ['newer', 'older']);
});

test('countInsertedEligible_TimeRewritten_StillCountsFirstSeenRow', () => {
  const store = openStore('first-seen');
  store.upsertItems([buildThread({})]);
  store.setThreadDetails('gmail:d2d', [{ externalId: 'thread-1', time: '2026-12-09T09:30:00.000Z' }], sampleRetention);

  const insertedCount = store.countInsertedEligible({ source: 'gmail:d2d', seenAt: '2026-12-11T08:00:00.000Z' });
  store.close();

  assert.equal(insertedCount, 1);
});
