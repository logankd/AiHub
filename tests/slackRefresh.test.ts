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
import { openHubStore } from '../src/server/hubStore.ts';
import { createSlackAdapter, pickSlackWindow } from '../src/server/slackAdapter.ts';
import type { ConnectorSourceAdapter } from '../src/server/sourceAdapter.ts';
import { buildSlackBlock, buildSlackRawResult, sampleChannelId, sampleUserId } from './helpers/slackFixture.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const slackSource = 'slack:sample';
const fakeClaudePath = join(import.meta.dirname, 'helpers', 'fakeClaude.ts');
const slackFixturePath = join(import.meta.dirname, 'fixtures', 'slack-search-stream.jsonl');
const sampleNow = new Date('2026-12-14T08:00:00.000Z');
const sampleSettings = { workspaceAlias: 'sample', userId: sampleUserId, channels: ['sample-channel-one', 'sample-channel-two'] };

let tempLogFolder: TempLogFolder;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-slack-refresh-test-');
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

function buildRefresh(name: string, adapters: ConnectorSourceAdapter[], runConnector: (request: { calls: ConnectorPlanCall[]; runId: string }) => Promise<ConnectorRunResult>) {
  const store = openHubStore(join(tempLogFolder.path, `${name}.sqlite`), { isPidAlive: () => true });
  const hubRefresh = createHubRefresh({
    store,
    adapters,
    runConnector,
    readSettings: async () => defaultHubSettings,
    port: 4999,
    pid: process.pid,
    now: () => sampleNow,
    leaseMilliseconds: 60000,
  });
  return { store, hubRefresh };
}

function buildSlackAdapter(lastCleanRunAt: Date | undefined = undefined, resumeRanges = new Map<string, { after: string; before: string; failCount: number }>()): ConnectorSourceAdapter {
  return createSlackAdapter(sampleSettings, { readSlackWindow: () => ({ lastCleanRunAt, resumeRanges }), retentionDays: defaultHubSettings.retentionDays });
}

const emptySlackResult = buildSlackRawResult([]);

test('refresh_SlackStreamFromFakeClaude_StoresRowsWithSourceThreadKindTimeUrl', async () => {
  const savedFixture = process.env.AIHUB_FAKE_CLAUDE_FIXTURE;
  process.env.AIHUB_FAKE_CLAUDE_FIXTURE = slackFixturePath;
  const { store, hubRefresh } = buildRefresh('stream', [buildSlackAdapter()], ({ calls, runId }) => connectorRun({ calls, runId, executable: process.execPath, executableArgs: [fakeClaudePath] }));

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();
  if (savedFixture === undefined) {
    delete process.env.AIHUB_FAKE_CLAUDE_FIXTURE;
  } else {
    process.env.AIHUB_FAKE_CLAUDE_FIXTURE = savedFixture;
  }

  const runs = store.listRuns(10);
  assert.equal(runs[0].status, 'success');
  assert.deepEqual(runs[0].itemCounts, { [slackSource]: 5 });
  const rows = store.listItems({ source: slackSource, limit: 10 }).sort((leftItem, rightItem) => leftItem.externalId.localeCompare(rightItem.externalId));
  assert.deepEqual(
    rows.map(row => ({ externalId: row.externalId, threadId: row.threadId, kind: row.kind, time: row.time, url: row.url })),
    [
      { externalId: `${sampleChannelId}:1797231600.000100`, threadId: `${sampleChannelId}:1797231600.000100`, kind: 'ask', time: '2026-12-14T07:00:00.000Z', url: `https://sample.slack.com/archives/${sampleChannelId}/p1797231600000100` },
      {
        externalId: `${sampleChannelId}:1797231780.000400`,
        threadId: `${sampleChannelId}:1797231600.000100`,
        kind: 'fyi',
        time: '2026-12-14T07:03:00.000Z',
        url: `https://sample.slack.com/archives/${sampleChannelId}/p1797231780000400?thread_ts=1797231600.000100&cid=${sampleChannelId}`,
      },
      { externalId: 'C0SAMPLE02:1797231840.000400', threadId: 'C0SAMPLE02:1797231840.000400', kind: 'fyi', time: '2026-12-14T07:04:00.000Z', url: 'https://sample.slack.com/archives/C0SAMPLE02/p1797231840000400' },
      { externalId: 'D0SAMPLE01:1797231660.000200', threadId: 'D0SAMPLE01:1797231660.000200', kind: 'aihub', time: '2026-12-14T07:01:00.000Z', url: 'https://sample.slack.com/archives/D0SAMPLE01/p1797231660000200' },
      { externalId: 'D0SAMPLE02:1797231720.000300', threadId: 'D0SAMPLE02:1797231720.000300', kind: 'ask', time: '2026-12-14T07:02:00.000Z', url: 'https://sample.slack.com/archives/D0SAMPLE02/p1797231720000300' },
    ],
  );
  store.close();
});

test('refresh_FullSlackPage_StoresCallIdAndRangeInRunError', async () => {
  const fullPage = buildSlackRawResult(Array.from({ length: 20 }, (_, index) => buildSlackBlock({ messageTs: `${1797231600 + index}.000100` })));
  const { store, hubRefresh } = buildRefresh('full-page', [buildSlackAdapter(new Date('2026-12-14T07:00:00.000Z'))], async ({ calls }) =>
    buildRunResult(new Map(calls.map(call => [call.callId, call.callId === 'slack-mentions' ? fullPage : emptySlackResult])), []),
  );

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  const run = store.listRuns(10)[0];
  assert.equal(run.status, 'partial');
  assert.deepEqual(run.error, [{ source: slackSource, failure: 'truncated', callId: 'slack-mentions', after: '1797231300', before: '1797231601' }]);
  assert.equal(store.listItems({ source: slackSource, limit: 50 }).length, 20);
  const logText = readFileSync(dayLogPath(tempLogFolder.path, new Date()), 'utf8');
  assert.match(logText, /"event":"hub_slack_page_full","pid":\d+,"callId":"slack-mentions"/);
  store.close();
});

test('refresh_BackfillCallFails_KeepsRangeOpenAndSlackStaysClean', async () => {
  const resumeRanges = new Map([['slack-dms', { after: '1797200000', before: '1797220000', failCount: 0 }]]);
  const { store, hubRefresh } = buildRefresh('backfill-fails', [buildSlackAdapter(new Date('2026-12-14T07:00:00.000Z'), resumeRanges)], async ({ calls }) =>
    buildRunResult(new Map(calls.filter(call => call.callId !== 'slack-dms-backfill').map(call => [call.callId, emptySlackResult])), ['slack-dms-backfill']),
  );

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  const runs = store.listRuns(10);
  assert.equal(runs[0].status, 'partial');
  assert.deepEqual(runs[0].error, [{ source: slackSource, failure: 'truncated', callId: 'slack-dms-backfill', after: '1797200000', before: '1797220000', failCount: 1 }]);
  assert.equal(pickSlackWindow(runs, slackSource).lastCleanRunAt?.toISOString(), sampleNow.toISOString());
  store.close();
});

test('refresh_SlackCallWithoutResult_KeepsCalendarAndGmailRows', async () => {
  const calendarResult = JSON.stringify({ events: [{ id: 'sample-event-1', summary: 'Sample meeting', start: { dateTime: '2026-12-14T10:00:00+02:00' }, end: { dateTime: '2026-12-14T11:00:00+02:00' } }] });
  const gmailResult = JSON.stringify({
    threads: [{ id: '00000000000000a1', messages: [{ id: '00000000000000a1', threadId: '00000000000000a1', sender: 'colleague@example.com', subject: 'Sample subject', toRecipients: ['sample.user@example.com'] }] }],
  });
  const slackCallIds = ['slack-mentions', 'slack-dms', 'slack-threads', 'slack-channel-sample-channel-one', 'slack-channel-sample-channel-two'];
  const { store, hubRefresh } = buildRefresh('slack-missing', [calendarAdapter, createGmailAdapter('sample', []), buildSlackAdapter()], async () =>
    buildRunResult(
      new Map([
        ['calendar-1', calendarResult],
        ['gmail-1', gmailResult],
      ]),
      slackCallIds,
    ),
  );

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  const run = store.listRuns(10)[0];
  assert.equal(run.status, 'partial');
  assert.deepEqual(new Set((run.error ?? []).map(sourceFailure => sourceFailure.source)), new Set([slackSource]));
  assert.equal(store.listItems({ source: 'calendar', limit: 10 }).length, 1);
  assert.equal(store.listItems({ source: 'gmail:sample', limit: 10 }).length, 1);
  assert.equal(store.listItems({ source: slackSource, limit: 10 }).length, 0);
  store.close();
});

test('refresh_SlackMessageOlderThanRetention_StoresNullText', async () => {
  const rawResult = buildSlackRawResult([
    buildSlackBlock({ messageTs: '1790841600.000100', textLines: ['Old message'] }),
    buildSlackBlock({ messageTs: '1797231600.000100', textLines: ['Recent message'] }),
  ]);
  const { store, hubRefresh } = buildRefresh('retention', [buildSlackAdapter()], async ({ calls }) =>
    buildRunResult(new Map(calls.map(call => [call.callId, call.callId === 'slack-mentions' ? rawResult : emptySlackResult])), []),
  );

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();

  assert.equal(store.readItem(slackSource, `${sampleChannelId}:1790841600.000100`)?.text, null);
  assert.equal(store.readItem(slackSource, `${sampleChannelId}:1797231600.000100`)?.text, 'Recent message');
  store.close();
});
