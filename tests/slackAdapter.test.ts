import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HubRunRow } from '../src/server/hubStore.ts';
import { createSlackAdapter, pickSlackWindow } from '../src/server/slackAdapter.ts';
import { buildSlackBlock, buildSlackRawResult, sampleChannelId, sampleChannelLabel, sampleOtherUserId, sampleUserId } from './helpers/slackFixture.ts';

const sampleTimeZone = 'UTC';
const sampleSource = 'slack:sample';
const sampleSettings = { workspaceAlias: 'sample', userId: sampleUserId, channels: ['sample-channel-one'] };
const sampleNow = new Date('2026-12-14T08:00:00.000Z');
const searchTool = 'mcp__claude_ai_Slack__slack_search_public_and_private';

const sampleRetentionDays = 30;

function buildAdapter(lastCleanRunAt: Date | undefined = undefined, resumeRanges = new Map<string, { after: string; before: string; failCount: number }>()) {
  return createSlackAdapter(sampleSettings, { readSlackWindow: () => ({ lastCleanRunAt, resumeRanges }), retentionDays: sampleRetentionDays });
}

function buildRun(overrides: Partial<HubRunRow>): HubRunRow {
  return {
    id: 'sample-run',
    trigger: 'timer',
    sources: [sampleSource],
    startedAt: '2026-12-14T07:00:00.000Z',
    endedAt: '2026-12-14T07:01:00.000Z',
    status: 'success',
    attempt: 1,
    costUsd: 0.01,
    durationMs: 60000,
    itemCounts: {},
    error: null,
    ...overrides,
  };
}

test('planCalls_CleanRunKnown_AfterIsCleanRunMinusFiveMinutesAsString', () => {
  const adapter = buildAdapter(new Date('2026-12-14T06:00:00.000Z'));

  const calls = adapter.planCalls(undefined, sampleNow, sampleTimeZone);

  const sharedInput = { response_format: 'detailed', sort: 'timestamp', sort_dir: 'desc', limit: 20, include_context: false, content_types: 'messages', after: '1797227700' };
  assert.equal(adapter.source, sampleSource);
  assert.deepEqual(
    calls.map(call => ({ callId: call.callId, source: call.source, tool: call.tool, pinnedInput: call.pinnedInput })),
    [
      { callId: 'slack-mentions', source: sampleSource, tool: searchTool, pinnedInput: { ...sharedInput, keywords: [`<@${sampleUserId}>`] } },
      { callId: 'slack-dms', source: sampleSource, tool: searchTool, pinnedInput: { ...sharedInput, channel_types: 'im,mpim' } },
      { callId: 'slack-threads', source: sampleSource, tool: searchTool, pinnedInput: { ...sharedInput, filters: `is:thread with:<@${sampleUserId}>` } },
      { callId: 'slack-channel-sample-channel-one', source: sampleSource, tool: searchTool, pinnedInput: { ...sharedInput, filters: 'in:#sample-channel-one' } },
    ],
  );
});

test('planCalls_NoCleanRun_AfterIsTwoDaysBack', () => {
  const adapter = buildAdapter();

  const calls = adapter.planCalls(undefined, sampleNow, sampleTimeZone);

  assert.deepEqual(
    calls.map(call => call.pinnedInput.after),
    ['1797062400', '1797062400', '1797062400', '1797062400'],
  );
});

test('planCalls_LastCleanRunHasDmsRange_AddsDmsBackfillCallWithAfterAndBefore', () => {
  const resumeRanges = new Map([['slack-dms', { after: '1797200000', before: '1797220000', failCount: 0 }]]);
  const adapter = buildAdapter(new Date('2026-12-14T06:00:00.000Z'), resumeRanges);

  const calls = adapter.planCalls(undefined, sampleNow, sampleTimeZone);

  const backfillCall = calls.find(call => call.callId === 'slack-dms-backfill');
  assert.equal(calls.length, 5);
  assert.deepEqual(backfillCall?.pinnedInput, { response_format: 'detailed', sort: 'timestamp', sort_dir: 'desc', limit: 20, include_context: false, content_types: 'messages', after: '1797200000', before: '1797220000', channel_types: 'im,mpim' });
  assert.deepEqual(backfillCall?.context, { resumeAfter: '1797200000', resumeBefore: '1797220000', resumeFailCount: '0' });
});

test('planCalls_BackfillOfLastRunNotFull_PlansNoBackfill', () => {
  const slackWindow = pickSlackWindow([buildRun({ startedAt: '2026-12-14T06:00:00.000Z' })], sampleSource);
  const adapter = buildAdapter(slackWindow.lastCleanRunAt, slackWindow.resumeRanges);

  const calls = adapter.planCalls(undefined, sampleNow, sampleTimeZone);

  assert.deepEqual(
    calls.map(call => call.callId),
    ['slack-mentions', 'slack-dms', 'slack-threads', 'slack-channel-sample-channel-one'],
  );
});

test('planCalls_ThreeOpenRanges_PlansTwoBackfillsAndCarriesThird', () => {
  const resumeRanges = new Map([
    ['slack-mentions', { after: '1797200000', before: '1797210000', failCount: 0 }],
    ['slack-dms', { after: '1797200000', before: '1797220000', failCount: 0 }],
    ['slack-threads', { after: '1797200000', before: '1797230000', failCount: 1 }],
  ]);
  const adapter = buildAdapter(new Date('2026-12-14T06:00:00.000Z'), resumeRanges);

  const calls = adapter.planCalls(undefined, sampleNow, sampleTimeZone);

  assert.deepEqual(
    calls.map(call => call.callId),
    ['slack-mentions', 'slack-dms', 'slack-threads', 'slack-channel-sample-channel-one', 'slack-dms-backfill', 'slack-mentions-backfill'],
  );
  assert.deepEqual(calls.find(call => call.callId === 'slack-threads')?.context, { carryAfter: '1797200000', carryBefore: '1797230000', carryFailCount: '1' });
});

test('planCalls_RangeFailedThreeTimes_DropsRange', () => {
  const resumeRanges = new Map([['slack-dms', { after: '1797200000', before: '1797220000', failCount: 3 }]]);
  const adapter = buildAdapter(new Date('2026-12-14T06:00:00.000Z'), resumeRanges);

  const calls = adapter.planCalls(undefined, sampleNow, sampleTimeZone);

  assert.deepEqual(
    calls.map(call => call.callId),
    ['slack-mentions', 'slack-dms', 'slack-threads', 'slack-channel-sample-channel-one'],
  );
  assert.equal(calls.find(call => call.callId === 'slack-dms')?.context, undefined);
});

test('pickSlackWindow_NewestRunHasSlackTimeout_ReturnsEarlierCleanRun', () => {
  const runs = [
    buildRun({ id: 'newest', status: 'partial', startedAt: '2026-12-14T08:00:00.000Z', error: [{ source: sampleSource, failure: 'timed_out' }] }),
    buildRun({ id: 'earlier', startedAt: '2026-12-14T07:00:00.000Z' }),
  ];

  const lastCleanRunAt = pickSlackWindow(runs, sampleSource).lastCleanRunAt;

  assert.equal(lastCleanRunAt?.toISOString(), '2026-12-14T07:00:00.000Z');
});

test('pickSlackWindow_TruncatedOnly_CountsAsClean', () => {
  const runs = [buildRun({ status: 'partial', startedAt: '2026-12-14T07:30:00.000Z', error: [{ source: sampleSource, failure: 'truncated' }] })];

  const lastCleanRunAt = pickSlackWindow(runs, sampleSource).lastCleanRunAt;

  assert.equal(lastCleanRunAt?.toISOString(), '2026-12-14T07:30:00.000Z');
});

test('pickSlackWindow_NewestRunTimedOut_ReturnsEarlierRunRanges', () => {
  const runs = [
    buildRun({ id: 'newest', status: 'partial', startedAt: '2026-12-14T08:00:00.000Z', error: [{ source: sampleSource, failure: 'timed_out' }] }),
    buildRun({ id: 'earlier', status: 'partial', startedAt: '2026-12-14T07:00:00.000Z', error: [{ source: sampleSource, failure: 'truncated', callId: 'slack-dms', after: '1797200000', before: '1797220000' }] }),
  ];

  const slackWindow = pickSlackWindow(runs, sampleSource);

  assert.equal(slackWindow.lastCleanRunAt?.toISOString(), '2026-12-14T07:00:00.000Z');
  assert.deepEqual([...slackWindow.resumeRanges], [['slack-dms', { after: '1797200000', before: '1797220000', failCount: 0 }]]);
});

test('toItems_Hit_MapsIdThreadTimeUrlTitle', () => {
  const rawResult = buildSlackRawResult([buildSlackBlock({ threadTs: '1797228000.000050', textLines: ['Sample message', 'second line'] })]);

  const result = buildAdapter().toItems(rawResult, sampleTimeZone);

  assert.equal(result.hasNextPage, false);
  assert.deepEqual(result.items, [
    {
      externalId: `${sampleChannelId}:1797231600.000100`,
      threadId: `${sampleChannelId}:1797228000.000050`,
      title: `${sampleChannelLabel}: Sample message second line`,
      sender: 'Sample Person',
      time: '2026-12-14T07:00:00.000Z',
      text: 'Sample message\nsecond line',
      url: `https://sample.slack.com/archives/${sampleChannelId}/p1797231600000100?thread_ts=1797228000.000050&cid=${sampleChannelId}`,
      kind: 'fyi',
      details: { channelId: sampleChannelId, channelLabel: sampleChannelLabel, channelKind: 'channel', participantNames: [], participantIds: [], senderId: sampleOtherUserId, isBot: false, isMention: false },
    },
  ]);
});

test('toItems_MentionFromOther_IsAsk', () => {
  const rawResult = buildSlackRawResult([buildSlackBlock({ textLines: [`Please look <@${sampleUserId}|Sample User>`] })]);

  const result = buildAdapter().toItems(rawResult, sampleTimeZone);

  assert.equal(result.items[0].kind, 'ask');
  assert.equal(result.items[0].details?.isMention, true);
});

test('toItems_DmFromOther_IsAsk', () => {
  const participants = [{ name: 'Sample User', id: sampleUserId }, { name: 'Sample Person', id: sampleOtherUserId }];
  const rawResult = buildSlackRawResult([buildSlackBlock({ channelLabel: 'DM', channelId: 'D0SAMPLE02', participants })]);

  const result = buildAdapter().toItems(rawResult, sampleTimeZone);

  assert.equal(result.items[0].kind, 'ask');
  assert.equal(result.items[0].details?.channelKind, 'dm');
});

test('toItems_SelfDmAiHubLine_IsAihub', () => {
  const participants = [{ name: 'Sample User', id: sampleUserId }, { name: 'Sample User', id: sampleUserId }];
  const rawResult = buildSlackRawResult([buildSlackBlock({ channelLabel: 'DM', channelId: 'D0SAMPLE01', participants, senderId: sampleUserId, textLines: ['AiHub · sample-story · gate: sample question'] })]);

  const result = buildAdapter().toItems(rawResult, sampleTimeZone);

  assert.equal(result.items[0].kind, 'aihub');
  assert.equal(result.items[0].details?.channelKind, 'selfDm');
});

test('toItems_ListedChannelMessage_IsFyi', () => {
  const rawResult = buildSlackRawResult([buildSlackBlock()]);

  const result = buildAdapter().toItems(rawResult, sampleTimeZone);

  assert.equal(result.items[0].kind, 'fyi');
});

test('toItems_BotMention_IsFyi', () => {
  const rawResult = buildSlackRawResult([buildSlackBlock({ isBot: true, textLines: [`Alert for <@${sampleUserId}|Sample User>`] })]);

  const result = buildAdapter().toItems(rawResult, sampleTimeZone);

  assert.equal(result.items[0].kind, 'fyi');
  assert.equal(result.items[0].details?.isBot, true);
});

test('toItems_FullPageOfTwenty_HasNextPage', () => {
  const blocks = Array.from({ length: 20 }, (_, index) => buildSlackBlock({ messageTs: `${1797231600 + index}.000100` }));

  const result = buildAdapter().toItems(buildSlackRawResult(blocks), sampleTimeZone);

  assert.equal(result.items.length, 20);
  assert.equal(result.hasNextPage, true);
});

test('toItems_FullHeadPage_ReturnsResumeRangeFromAfterToOldestSecond', () => {
  const blocks = Array.from({ length: 20 }, (_, index) => buildSlackBlock({ messageTs: `${1797231600 + index}.000100` }));
  const adapter = buildAdapter(new Date('2026-12-14T06:00:00.000Z'));
  const headCall = adapter.planCalls(undefined, sampleNow, sampleTimeZone)[0];

  const result = adapter.toItems(buildSlackRawResult(blocks), sampleTimeZone, { call: headCall });

  assert.equal(result.hasNextPage, true);
  assert.deepEqual(result.resumeRange, { after: '1797227700', before: '1797231601' });
});

test('toItems_BackfillHitNewerThanBefore_ClosesRange', () => {
  const resumeRanges = new Map([['slack-dms', { after: '1797200000', before: '1797220000', failCount: 0 }]]);
  const adapter = buildAdapter(new Date('2026-12-14T06:00:00.000Z'), resumeRanges);
  const backfillCall = adapter.planCalls(undefined, sampleNow, sampleTimeZone).find(call => call.callId === 'slack-dms-backfill');
  const rawResult = buildSlackRawResult([buildSlackBlock({ messageTs: '1797231600.000100' })]);

  const result = adapter.toItems(rawResult, sampleTimeZone, { call: backfillCall });

  assert.equal(result.resumeRange, undefined);
  assert.equal(result.hasNextPage, false);
  assert.deepEqual(result.items.map(item => item.externalId), [`${sampleChannelId}:1797231600.000100`]);
});

test('toItems_NotJson_ThrowsSyntaxError', () => {
  assert.throws(() => buildAdapter().toItems('# Search Results', sampleTimeZone), { name: 'SyntaxError', message: 'not_json' });
});

test('toItems_ResultsNotAString_ThrowsBadShape', () => {
  assert.throws(() => buildAdapter().toItems(JSON.stringify({ results: 5 }), sampleTimeZone), { message: 'bad_shape' });
});
