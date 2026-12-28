import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { calendarAdapter } from '../src/server/calendarAdapter.ts';
import { defaultHubSettings } from '../src/server/config.ts';
import type { ConnectorPlanCall } from '../src/server/connectorHook.ts';
import { connectorRun } from '../src/server/connectorRun.ts';
import type { ConnectorRunResult } from '../src/server/connectorRun.ts';
import { dayLogPath } from '../src/server/diagnostics.ts';
import { createGmailAdapter } from '../src/server/gmailAdapter.ts';
import { createHubRefresh } from '../src/server/hubRefresh.ts';
import type { HubRefreshOptions } from '../src/server/hubRefresh.ts';
import { openHubStore } from '../src/server/hubStore.ts';
import { runInboxSummary } from '../src/server/inboxSummary.ts';
import { meetingHistoryAdapter } from '../src/server/meetingHistoryAdapter.ts';
import { createConnectorAdapter } from '../src/server/sourceAdapter.ts';
import type { ConnectorAdapterDefinition, ConnectorSourceAdapter } from '../src/server/sourceAdapter.ts';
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

test('refresh_EventHasNoSummary_SkipsEventAndWritesSuccessRunWithZeroCounts', async () => {
  const rawResult = JSON.stringify({ events: [{ id: 'sample-event-1', start: { dateTime: '2026-12-14T10:00:00+02:00' }, end: { dateTime: '2026-12-14T11:00:00+02:00' } }] });
  const { store, hubRefresh } = buildRefresh('no-summary', async () => buildRunResult(new Map([['calendar-1', rawResult]]), []));

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  const run = store.listRuns(10)[0];
  assert.equal(run.status, 'success');
  assert.deepEqual(run.itemCounts, { calendar: 0 });
  assert.equal(store.listItems({ source: 'calendar', limit: 10 }).length, 0);
  store.close();
});

function buildEventResult(eventIds: string[], nextPageToken?: string): string {
  const events = eventIds.map(eventId => ({ id: eventId, summary: 'Sample meeting', start: { dateTime: '2026-12-14T10:00:00+02:00' }, end: { dateTime: '2026-12-14T11:00:00+02:00' } }));
  return JSON.stringify({ events, nextPageToken });
}

function seedStoredEvent(store: ReturnType<typeof openHubStore>): void {
  store.upsertItems([{ source: 'calendar', externalId: 'stored-event', title: 'Stored meeting', time: '2026-12-15T08:00:00.000Z', kind: 'event', fetchedAt: '2026-12-13T08:00:00.000Z' }]);
}

test('refresh_CompleteFetchWithoutStoredEvent_DeletesIt', async () => {
  const { store, hubRefresh } = buildRefresh('delete-missing', async () => buildRunResult(new Map([['calendar-1', buildEventResult(['sample-event-1'])]]), []));
  seedStoredEvent(store);

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.deepEqual(store.listItems({ limit: 10 }).map(item => item.externalId), ['sample-event-1']);
  store.close();
});

test('refresh_FetchWithNextPage_DeletesNothing', async () => {
  const { store, hubRefresh } = buildRefresh('next-page', async () => buildRunResult(new Map([['calendar-1', buildEventResult(['sample-event-1'], 'sample-page-token')]]), []));
  seedStoredEvent(store);

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.deepEqual(store.listItems({ limit: 10 }).map(item => item.externalId).sort(), ['sample-event-1', 'stored-event']);
  store.close();
});

test('refresh_FailedFetch_DeletesNothing', async () => {
  const { store, hubRefresh } = buildRefresh('failed-fetch', async () => buildRunResult(new Map(), ['calendar-1']));
  seedStoredEvent(store);

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.deepEqual(store.listItems({ limit: 10 }).map(item => item.externalId), ['stored-event']);
  store.close();
});

const fakeClaudePath = join(import.meta.dirname, 'helpers', 'fakeClaude.ts');
const calendarGmailFixturePath = join(import.meta.dirname, 'fixtures', 'calendar-gmail-stream.jsonl');
const gmailThreadsFixturePath = join(import.meta.dirname, 'fixtures', 'gmail-two-thread-stream.jsonl');

function buildTwoSourceRefresh(name: string, nowHolder: { now: Date }, runConnector: HubRefreshOptions['runConnector']) {
  const store = openHubStore(join(tempFolder, `${name}.sqlite`), { isPidAlive: () => true });
  const hubRefresh = createHubRefresh({
    store,
    adapters: [calendarAdapter, createGmailAdapter('d2d', [])],
    runConnector,
    readSettings: async () => ({ ...defaultHubSettings, inbox: { trackerSenders: ['azuredevops@microsoft.com'] } }),
    port: 4999,
    pid: process.pid,
    now: () => nowHolder.now,
    leaseMilliseconds: 60000,
  });
  return { store, hubRefresh };
}

test('refresh_CalendarAndGmailFromFakeClaude_StoresGmailRowsAtFirstSeenTime', async () => {
  const savedFixture = process.env.AIHUB_FAKE_CLAUDE_FIXTURE;
  process.env.AIHUB_FAKE_CLAUDE_FIXTURE = calendarGmailFixturePath;
  const savedFixtures = process.env.AIHUB_FAKE_CLAUDE_FIXTURES;
  process.env.AIHUB_FAKE_CLAUDE_FIXTURES = JSON.stringify({ mcp__claude_ai_Gmail__get_thread: gmailThreadsFixturePath });
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const { store, hubRefresh } = buildTwoSourceRefresh('calendar-gmail', nowHolder, ({ calls, runId }) => connectorRun({ calls, runId, executable: process.execPath, executableArgs: [fakeClaudePath] }));

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();
  nowHolder.now = new Date('2026-12-14T09:00:00.000Z');
  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();
  if (savedFixture === undefined) {
    delete process.env.AIHUB_FAKE_CLAUDE_FIXTURE;
  } else {
    process.env.AIHUB_FAKE_CLAUDE_FIXTURE = savedFixture;
  }
  if (savedFixtures === undefined) {
    delete process.env.AIHUB_FAKE_CLAUDE_FIXTURES;
  } else {
    process.env.AIHUB_FAKE_CLAUDE_FIXTURES = savedFixtures;
  }

  const runs = store.listRuns(10);
  assert.deepEqual(runs.map(run => run.status), ['success', 'success']);
  assert.deepEqual(runs[0].itemCounts, { calendar: 1, 'gmail:d2d': 2 });
  const gmailItems = store.listItems({ source: 'gmail:d2d', limit: 10 }).sort((leftItem, rightItem) => leftItem.externalId.localeCompare(rightItem.externalId));
  assert.deepEqual(
    gmailItems.map(item => ({ externalId: item.externalId, time: item.time, url: item.url, kind: item.kind, fetchedAt: item.fetchedAt })),
    [
      { externalId: '00000000000000a1', time: '2026-12-14T08:00:00.000Z', url: 'https://mail.google.com/mail/u/0/#all/00000000000000a1', kind: 'meeting', fetchedAt: '2026-12-14T09:00:00.000Z' },
      { externalId: '00000000000000b1', time: '2026-12-14T08:00:00.000Z', url: 'https://mail.google.com/mail/u/0/#all/00000000000000b1', kind: 'tracker', fetchedAt: '2026-12-14T09:00:00.000Z' },
    ],
  );
  store.close();
});

test('refresh_GmailSourceHasNoRows_PlansQueryWithoutAfter', async () => {
  const plannedCalls: ConnectorPlanCall[] = [];
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const { store, hubRefresh } = buildTwoSourceRefresh('no-gmail-rows', nowHolder, async ({ calls }) => {
    plannedCalls.push(...calls);
    return buildRunResult(new Map([['calendar-1', JSON.stringify({ events: [] })], ['gmail-1', '{}']]), []);
  });
  seedStoredEvent(store);

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  const gmailCall = plannedCalls.find(call => call.callId === 'gmail-1');
  assert.equal(gmailCall?.pinnedInput.query, 'in:inbox newer_than:14d -category:promotions -category:social');
  store.close();
});

const readTool = 'mcp__claude_ai_Google_Drive__read_file_content';

function buildStubAdapter(source: string, overrides: Partial<ConnectorAdapterDefinition> = {}) {
  return createConnectorAdapter({
    source,
    planCalls: () => [{ callId: `${source}-1`, source, tool: 'mcp__claude_ai_Google_Drive__search_files', pinnedInput: {} }],
    toItems: rawResult => ({ items: JSON.parse(rawResult), hasNextPage: false }),
    ...overrides,
  });
}

function buildAdapterRefresh(name: string, adapters: ConnectorSourceAdapter[], nowHolder: { now: Date }, runConnector: HubRefreshOptions['runConnector']) {
  const store = openHubStore(join(tempFolder, `${name}.sqlite`), { isPidAlive: () => true });
  const hubRefresh = createHubRefresh({
    store,
    adapters,
    runConnector,
    readSettings: async () => defaultHubSettings,
    port: 4999,
    pid: process.pid,
    now: () => nowHolder.now,
    leaseMilliseconds: 60000,
  });
  return { store, hubRefresh };
}

const sampleNotesItem = { externalId: 'sample-doc-1', title: 'Sample notes', time: '2026-12-13T09:00:00.000Z', kind: 'notes' };
const sampleFollowUpCall = { callId: 'notes-read-1', source: 'notes', tool: readTool, pinnedInput: { fileId: 'sample-doc-1' } };

test('refresh_AdapterWithFollowUpCalls_RunsSecondStageAndSumsCostAndAttempts', async () => {
  const stageCallIds: string[][] = [];
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const adapter = buildStubAdapter('notes', { planFollowUpCalls: () => [sampleFollowUpCall] });
  const { store, hubRefresh } = buildAdapterRefresh('follow-up', [adapter], nowHolder, async ({ calls }) => {
    stageCallIds.push(calls.map(call => call.callId));
    const rawByCallId: Record<string, string> = { 'notes-1': '[]', 'notes-read-1': JSON.stringify([sampleNotesItem]) };
    return buildRunResult(new Map(calls.map(call => [call.callId, rawByCallId[call.callId]])), []);
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.deepEqual(stageCallIds, [['notes-1'], ['notes-read-1']]);
  const run = store.listRuns(10)[0];
  assert.equal(run.status, 'success');
  assert.equal(run.attempt, 2);
  assert.equal(run.costUsd, 0.02);
  assert.deepEqual(run.itemCounts, { notes: 1 });
  assert.deepEqual(store.listItems({ source: 'notes', limit: 10 }).map(item => item.externalId), ['sample-doc-1']);
  store.close();
});

test('refresh_StageTwoFails_KeepsStageOneItemsAndRunIsPartial', async () => {
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const adapter = buildStubAdapter('notes', { planFollowUpCalls: () => [sampleFollowUpCall] });
  const { store, hubRefresh } = buildAdapterRefresh('stage-two-fails', [adapter], nowHolder, async ({ calls }) => {
    if (calls[0].callId === 'notes-read-1') {
      throw new Error('claude_not_resolved');
    }

    return buildRunResult(new Map([['notes-1', JSON.stringify([sampleNotesItem])]]), []);
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  const run = store.listRuns(10)[0];
  assert.equal(run.status, 'partial');
  assert.deepEqual(run.error, [{ source: 'notes', failure: 'follow_up_failed' }]);
  assert.deepEqual(store.listItems({ source: 'notes', limit: 10 }).map(item => item.externalId), ['sample-doc-1']);
  store.close();
});

test('refresh_FollowUpPlannerThrows_KeepsCalendarAndRecordsFollowUpFailed', async () => {
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const adapter = buildStubAdapter('notes', {
    planFollowUpCalls: () => {
      throw new TypeError('Sample planner failure');
    },
  });
  const sampleEvent = { id: 'sample-event-1', summary: 'Sample meeting', start: { dateTime: '2026-12-14T12:00:00+02:00' }, end: { dateTime: '2026-12-14T13:00:00+02:00' } };
  const { store, hubRefresh } = buildAdapterRefresh('planner-throws', [calendarAdapter, adapter], nowHolder, async ({ calls }) => {
    const rawByCallId: Record<string, string> = { 'calendar-1': JSON.stringify({ events: [sampleEvent] }), 'notes-1': '[]' };
    return buildRunResult(new Map(calls.map(call => [call.callId, rawByCallId[call.callId]])), []);
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  const run = store.listRuns(10)[0];
  assert.equal(run.status, 'partial');
  assert.deepEqual(run.error, [{ source: 'notes', failure: 'follow_up_failed' }]);
  assert.deepEqual(run.itemCounts, { calendar: 1, notes: 0 });
  store.close();
});

test('refresh_StageTwoReadMissing_StoresFailureRowForThatCall', async () => {
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const adapter = buildStubAdapter('notes', {
    planFollowUpCalls: () => [sampleFollowUpCall],
    toFollowUpFailureItem: (call, failure) => ({ externalId: call.pinnedInput.fileId as string, title: `Sample failure ${failure}`, time: '2026-12-13T09:00:00.000Z', kind: 'notes' }),
  });
  const { store, hubRefresh } = buildAdapterRefresh('read-missing', [adapter], nowHolder, async ({ calls }) => {
    if (calls[0].callId === 'notes-read-1') {
      return buildRunResult(new Map(), ['notes-read-1']);
    }

    return buildRunResult(new Map([['notes-1', '[]']]), []);
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.deepEqual(store.listItems({ source: 'notes', limit: 10 }).map(item => item.title), ['Sample failure hook_missing']);
  store.close();
});

test('refresh_ItemNamesOtherSource_IsStoredUnderThatSource', async () => {
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const sampleEvent = { source: 'calendar', externalId: 'sample-event-1', title: 'Sample meeting', time: '2026-12-13T09:00:00.000Z', kind: 'event' };
  const { store, hubRefresh } = buildAdapterRefresh('other-source', [buildStubAdapter('notes')], nowHolder, async () => buildRunResult(new Map([['notes-1', JSON.stringify([sampleEvent])]]), []));

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.deepEqual(store.listItems({ source: 'calendar', limit: 10 }).map(item => item.externalId), ['sample-event-1']);
  assert.deepEqual(store.listRuns(10)[0].itemCounts, { notes: 0, calendar: 1 });
  store.close();
});

async function refreshTwiceWithMinimumInterval(name: string, secondTrigger: string): Promise<string[]> {
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const plannedCallIds: string[][] = [];
  const { store, hubRefresh } = buildAdapterRefresh(name, [calendarAdapter, buildStubAdapter('notes', { minimumIntervalMinutes: 60 })], nowHolder, async ({ calls }) => {
    plannedCallIds.push(calls.map(call => call.callId));
    const rawByCallId: Record<string, string> = { 'calendar-1': JSON.stringify({ events: [] }), 'notes-1': '[]' };
    return buildRunResult(new Map(calls.map(call => [call.callId, rawByCallId[call.callId]])), []);
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();
  nowHolder.now = new Date('2026-12-14T08:30:00.000Z');
  hubRefresh.refresh({ trigger: secondTrigger });
  await hubRefresh.whenIdle();
  store.close();
  return plannedCallIds[1];
}

test('refresh_TimerTriggerInsideMinimumInterval_LeavesAdapterOut', async () => {
  assert.deepEqual(await refreshTwiceWithMinimumInterval('interval-timer', 'timer'), ['calendar-1']);
});

test('refresh_ManualTrigger_IncludesAdapter', async () => {
  assert.deepEqual(await refreshTwiceWithMinimumInterval('interval-manual', 'manual'), ['calendar-1', 'notes-1']);
});

test('refresh_StageWithNoCalls_DoesNotStartRunner', async () => {
  let runnerStartCount = 0;
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const { store, hubRefresh } = buildAdapterRefresh('no-calls', [buildStubAdapter('notes', { planCalls: () => [] })], nowHolder, async () => {
    runnerStartCount += 1;
    return buildRunResult(new Map(), []);
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.equal(runnerStartCount, 0);
  assert.equal(store.listRuns(10)[0].status, 'success');
  store.close();
});

test('refresh_CalendarAndHistory_PlansOnlyAllowListedCalendarAndDriveTools', async () => {
  const plannedTools = new Set<string>();
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const { store, hubRefresh } = buildAdapterRefresh('calendar-history', [calendarAdapter, meetingHistoryAdapter], nowHolder, async ({ calls }) => {
    calls.forEach(call => plannedTools.add(call.tool));
    const rawByCallId: Record<string, string> = { 'notes-search': JSON.stringify({ files: [] }) };
    return buildRunResult(new Map(calls.map(call => [call.callId, rawByCallId[call.callId] ?? JSON.stringify({ events: [] })])), []);
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.deepEqual([...plannedTools].sort(), ['mcp__claude_ai_Google_Calendar__list_events', 'mcp__claude_ai_Google_Drive__search_files']);
  assert.equal(store.listRuns(10)[0].status, 'success');
  store.close();
});

function buildSummaryRefresh(name: string, buildSummarize: (store: ReturnType<typeof openHubStore>) => HubRefreshOptions['summarize']) {
  const store = openHubStore(join(tempFolder, `${name}.sqlite`), { isPidAlive: () => true });
  const hubRefresh = createHubRefresh({
    store,
    adapters: [calendarAdapter, createGmailAdapter('d2d', [])],
    runConnector: async () => buildRunResult(new Map([['calendar-1', JSON.stringify({ events: [] })], ['gmail-1', '{}']]), []),
    readSettings: async () => defaultHubSettings,
    port: 4999,
    pid: process.pid,
    now: () => new Date('2026-12-14T08:00:00.000Z'),
    leaseMilliseconds: 60000,
    summarize: buildSummarize(store),
  });
  return { store, hubRefresh };
}

test('refresh_NoNewEligibleThread_StartsNoSummaryRun', async () => {
  let summaryRunCount = 0;
  const { store, hubRefresh } = buildSummaryRefresh('summary-not-needed', summaryStore => ({ runId, startedAt, retentionDays }) =>
    runInboxSummary({
      store: summaryStore,
      sources: ['gmail:d2d'],
      runId,
      seenAt: startedAt,
      retentionDays,
      runSummary: async () => {
        summaryRunCount += 1;
        return { text: '{}', costUsd: 0, durationMs: 0, terminalReason: 'completed', toolAttemptCount: 0, mcpServerCount: 0 };
      },
      listOpenStoryIds: async () => [],
      listStoryIds: async () => [],
    }),
  );

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.equal(summaryRunCount, 0);
  assert.equal(store.listRuns(10)[0].status, 'success');
  store.close();
});

test('refresh_SummarizeThrows_EndsSuccess', async () => {
  const { store, hubRefresh } = buildSummaryRefresh('summary-throws', () => async () => {
    throw new Error('sample summary failure');
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.equal(store.listRuns(10)[0].status, 'success');
  store.close();
});

const sampleMailThreads = JSON.stringify({
  threads: [
    { id: '00000000000000a1', messages: [{ id: '00000000000000a1', sender: 'colleague@example.com', subject: 'Sample first thread', toRecipients: ['sample.user@example.com'] }] },
    { id: '00000000000000b1', messages: [{ id: '00000000000000b1', sender: 'colleague@example.com', subject: 'Sample second thread', toRecipients: ['sample.user@example.com'] }] },
  ],
});

test('refresh_GetThreadMissing_KeepsRowAndLogsMissing', async () => {
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const threadReply = JSON.stringify({ messages: [{ id: '00000000000000a1', snippet: 'Sample snippet', date: '2026-12-14T07:30:00Z' }] });
  const { store, hubRefresh } = buildAdapterRefresh('get-thread-missing', [createGmailAdapter('d2d', [])], nowHolder, async ({ calls }) => {
    if (calls[0].callId === 'gmail-1') {
      return buildRunResult(new Map([['gmail-1', sampleMailThreads]]), []);
    }

    const returnedCall = calls.find(call => call.context?.threadId === '00000000000000a1') as ConnectorPlanCall;
    const missingCall = calls.find(call => call.context?.threadId === '00000000000000b1') as ConnectorPlanCall;
    return buildRunResult(new Map([[returnedCall.callId, threadReply]]), [missingCall.callId]);
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  const run = store.listRuns(10)[0];
  assert.equal(run.status, 'success');
  const returnedItem = store.readItem('gmail:d2d', '00000000000000a1');
  assert.equal(returnedItem?.time, '2026-12-14T07:30:00.000Z');
  assert.equal(returnedItem?.text, 'Sample snippet');
  const missingItem = store.readItem('gmail:d2d', '00000000000000b1');
  assert.equal(missingItem?.time, '2026-12-14T08:00:00.000Z');
  assert.equal(missingItem?.details, null);
  const logText = readFileSync(dayLogPath(tempLogFolder.path, new Date()), 'utf8');
  assert.match(logText, /"event":"hub_gmail_thread_read_missing"[^\n]*"threadId":"00000000000000b1"/);
  store.close();
});

test('refresh_GmailReadsTimeOut_NotesReadsStillStored', async () => {
  const stageTwoCallIds: string[][] = [];
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const notesAdapter = buildStubAdapter('notes', { planFollowUpCalls: () => [sampleFollowUpCall] });
  const { store, hubRefresh } = buildAdapterRefresh('gmail-reads-time-out', [notesAdapter, createGmailAdapter('d2d', [])], nowHolder, async ({ calls }) => {
    if (calls.some(call => call.callId === 'notes-1')) {
      return buildRunResult(new Map([['notes-1', '[]'], ['gmail-1', sampleMailThreads]]), []);
    }

    stageTwoCallIds.push(calls.map(call => call.callId));
    if (calls[0].callId === 'notes-read-1') {
      return buildRunResult(new Map([['notes-read-1', JSON.stringify([sampleNotesItem])]]), []);
    }

    return { ...buildRunResult(new Map(), calls.map(call => call.callId)), terminalReason: 'timed_out' };
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.deepEqual(stageTwoCallIds, [['notes-read-1'], ['gmail-thread-1', 'gmail-thread-2']]);
  const run = store.listRuns(10)[0];
  assert.equal(run.status, 'partial');
  assert.deepEqual(run.error, [{ source: 'gmail:d2d', failure: 'follow_up_failed' }]);
  assert.deepEqual(store.listItems({ source: 'notes', limit: 10 }).map(item => item.externalId), ['sample-doc-1']);
  store.close();
});

test('refresh_MailNamesStoryPrAndBranch_StoresThreeRuleLinks', async () => {
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const mailText = 'Story sample-story-1 is in https://github.com/sample-owner/sample-repo/pull/12 on feature/1234-sample-change';
  const mailItem = { externalId: 'sample-thread-1', title: 'Sample linked mail', text: mailText, time: '2026-12-14T07:00:00.000Z', kind: 'ask' };
  const adapter = buildStubAdapter('gmail:d2d', { planCalls: () => [{ callId: 'gmail-1', source: 'gmail:d2d', tool: 'mcp__claude_ai_Gmail__search_threads', pinnedInput: {} }] });
  const store = openHubStore(join(tempFolder, 'rule-links.sqlite'), { isPidAlive: () => true });
  const hubRefresh = createHubRefresh({
    store,
    adapters: [adapter],
    runConnector: async () => buildRunResult(new Map([['gmail-1', JSON.stringify([mailItem])]]), []),
    readSettings: async () => ({ ...defaultHubSettings, links: { storyIdPattern: 'sample-story-\\d+' } }),
    listStoryIds: async () => ['sample-story-1'],
    port: 4999,
    pid: process.pid,
    now: () => nowHolder.now,
    leaseMilliseconds: 60000,
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  const links = store.listLinks('gmail:d2d', 'sample-thread-1');
  assert.deepEqual(
    links.map(link => ({ targetKind: link.targetKind, status: link.status, origin: link.origin, rule: link.rule })).sort((first, second) => first.targetKind.localeCompare(second.targetKind)),
    [
      { targetKind: 'branch', status: 'confirmed', origin: 'rule', rule: 'branch' },
      { targetKind: 'pr', status: 'confirmed', origin: 'rule', rule: 'prUrl' },
      { targetKind: 'story', status: 'confirmed', origin: 'rule', rule: 'storyId' },
    ],
  );
  store.close();
});

test('refresh_SameNotesReadTwice_AddsNoDuplicateNextStep', async () => {
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const notesItem = { ...sampleNotesItem, details: { modifiedTime: '2026-12-13T10:00:00.000Z', summary: 'Sample summary', nextSteps: ['Send sample report'] } };
  const adapter = buildStubAdapter('notes');
  const { store, hubRefresh } = buildAdapterRefresh('next-steps-twice', [adapter], nowHolder, async ({ calls }) =>
    buildRunResult(new Map(calls.map(call => [call.callId, JSON.stringify([notesItem])])), []),
  );

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();
  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  const tasks = store.listTasks({ limit: 10 });
  assert.deepEqual(tasks.map(task => task.text), ['Send sample report']);
  assert.equal(tasks[0].origin, 'notes');
  store.close();
});

function buildFlooredRefresh(name: string, adapters: ConnectorSourceAdapter[], nowHolder: { now: Date }, runConnector: HubRefreshOptions['runConnector']) {
  const store = openHubStore(join(tempFolder, `${name}.sqlite`), { isPidAlive: () => true });
  const hubRefresh = createHubRefresh({
    store,
    adapters,
    runConnector,
    readSettings: async () => defaultHubSettings,
    port: 4999,
    pid: process.pid,
    now: () => nowHolder.now,
    leaseMilliseconds: 60000,
    manualFloorMinutes: 2,
  });
  return { store, hubRefresh };
}

function buildEmptyCalendarResult(calls: ConnectorPlanCall[]): ConnectorRunResult {
  const rawByCallId: Record<string, string> = { 'calendar-1': JSON.stringify({ events: [] }), 'notes-1': '[]' };
  return buildRunResult(new Map(calls.map(call => [call.callId, rawByCallId[call.callId]])), []);
}

test('refresh_ManualInsideFloor_StartsNoRunAndReturnsFloored', async () => {
  let runnerStartCount = 0;
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const { store, hubRefresh } = buildFlooredRefresh('floor-inside', [calendarAdapter], nowHolder, async ({ calls }) => {
    runnerStartCount += 1;
    return buildEmptyCalendarResult(calls);
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();
  nowHolder.now = new Date('2026-12-14T08:01:00.000Z');
  const answer = hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.equal(runnerStartCount, 1);
  assert.equal(answer.isFloored, true);
  assert.equal(answer.runId, null);
  assert.deepEqual(answer.flooredSources.map(flooredSource => ({ source: flooredSource.source, ageSeconds: flooredSource.ageSeconds })), [{ source: 'calendar', ageSeconds: 60 }]);
  assert.equal(store.listRuns(10).length, 1);
  store.close();
});

test('refresh_ManualInsideFloorAfterRunLongerThanLease_ReturnsFloored', async () => {
  let runnerStartCount = 0;
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const { store, hubRefresh } = buildFlooredRefresh('floor-long-run', [calendarAdapter], nowHolder, async ({ calls }) => {
    runnerStartCount += 1;
    nowHolder.now = new Date('2026-12-14T08:03:20.000Z');
    return buildEmptyCalendarResult(calls);
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();
  nowHolder.now = new Date('2026-12-14T08:03:30.000Z');
  const answer = hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.equal(runnerStartCount, 1);
  assert.equal(answer.isFloored, true);
  store.close();
});

test('refresh_ManualAfterFloor_StartsRun', async () => {
  let runnerStartCount = 0;
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const { store, hubRefresh } = buildFlooredRefresh('floor-after', [calendarAdapter], nowHolder, async ({ calls }) => {
    runnerStartCount += 1;
    return buildEmptyCalendarResult(calls);
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();
  nowHolder.now = new Date('2026-12-14T08:03:00.000Z');
  const answer = hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.equal(runnerStartCount, 2);
  assert.equal(answer.isFloored, false);
  store.close();
});

test('refresh_ManualInsideFloorAfterFailedRun_StartsRun', async () => {
  let runnerStartCount = 0;
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const { store, hubRefresh } = buildFlooredRefresh('floor-failed', [calendarAdapter], nowHolder, async ({ calls }) => {
    runnerStartCount += 1;
    if (runnerStartCount === 1) {
      throw new Error('no_result');
    }

    return buildEmptyCalendarResult(calls);
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();
  nowHolder.now = new Date('2026-12-14T08:01:00.000Z');
  const answer = hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.equal(store.listRuns(10).map(run => run.status).sort().join(','), 'failed,success');
  assert.equal(answer.isFloored, false);
  assert.equal(runnerStartCount, 2);
  store.close();
});

test('refresh_ManualPartlyFloored_RunsOnlyDueSources', async () => {
  const plannedCallIds: string[][] = [];
  const nowHolder = { now: new Date('2026-12-14T08:00:00.000Z') };
  const { store, hubRefresh } = buildFlooredRefresh('floor-partly', [calendarAdapter, buildStubAdapter('notes')], nowHolder, async ({ calls }) => {
    plannedCallIds.push(calls.map(call => call.callId));
    return buildEmptyCalendarResult(calls);
  });

  hubRefresh.refresh({ trigger: 'manual', sources: ['calendar'] });
  await hubRefresh.whenIdle();
  nowHolder.now = new Date('2026-12-14T08:01:00.000Z');
  const answer = hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.deepEqual(plannedCallIds[1], ['notes-1']);
  assert.equal(answer.isFloored, false);
  assert.deepEqual(answer.sources, ['notes']);
  assert.deepEqual(answer.flooredSources.map(flooredSource => flooredSource.source), ['calendar']);
  store.close();
});
