import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HubItemRow } from '../src/server/hubStore.ts';
import { filterThreads, formatSlackText, groupThreads } from '../src/web/views/slack/threads.ts';

const options = { now: new Date('2026-12-11T12:00:00.000Z'), retentionDays: 14 };

function buildRow(externalId: string, overrides: Partial<HubItemRow>): HubItemRow {
  return {
    source: 'slack:sample',
    externalId,
    threadId: `C0SAMPLE:${externalId}`,
    title: `Sample: ${externalId}`,
    sender: 'Sample Sender',
    time: '2026-12-11T09:00:00.000Z',
    text: 'sample text',
    url: `https://sample.slack.com/archives/C0SAMPLE/${externalId}`,
    kind: 'fyi',
    summary: null,
    state: 'new',
    profile: null,
    fetchedAt: '2026-12-11T09:05:00.000Z',
    kindOverride: null,
    snoozeUntil: null,
    shownKind: 'fyi',
    endAt: null,
    details: { channelLabel: '#sample-channel', channelKind: 'channel', participantNames: [] },
    ...overrides,
  };
}

test('groupThreads_TwoThreads_NewestActivityFirst', () => {
  const rows = [
    buildRow('older', { threadId: 'C0SAMPLE:one', time: '2026-12-10T09:00:00.000Z' }),
    buildRow('newer', { threadId: 'C0SAMPLE:two', time: '2026-12-11T09:00:00.000Z' }),
    buildRow('reply', { threadId: 'C0SAMPLE:one', time: '2026-12-11T10:00:00.000Z' }),
  ];

  const threads = groupThreads(rows, options);

  assert.deepEqual(threads.map(thread => thread.threadId), ['C0SAMPLE:one', 'C0SAMPLE:two']);
  assert.deepEqual(threads[0].messages.map(message => message.externalId), ['older', 'reply']);
});

test('groupThreads_ThreadWithNoNewRow_IsLeftOut', () => {
  const rows = [buildRow('finished', { state: 'done' })];

  assert.deepEqual(groupThreads(rows, options), []);
});

test('groupThreads_ExpiredRowWithNullText_IsHidden', () => {
  const rows = [
    buildRow('expired', { text: null, time: '2026-11-01T09:00:00.000Z' }),
    buildRow('recent', { threadId: 'C0SAMPLE:recent' }),
  ];

  const threads = groupThreads(rows, options);

  assert.deepEqual(threads.map(thread => thread.threadId), ['C0SAMPLE:recent']);
});

test('groupThreads_AskOnlyInAskList_StillGrouped', () => {
  const askRow = buildRow('only-ask', { kind: 'ask', shownKind: 'ask' });
  const allRows = [buildRow('other', { threadId: 'C0SAMPLE:other' })];

  const threads = groupThreads([...allRows, askRow, askRow], options);

  assert.equal(threads.length, 2);
  assert.equal(threads.find(thread => thread.threadId === askRow.threadId)?.messages.length, 1);
});

test('filterThreads_Asks_KeepsThreadsWithANewAsk', () => {
  const rows = [
    buildRow('ask', { threadId: 'C0SAMPLE:ask', kind: 'ask', shownKind: 'ask' }),
    buildRow('fyi', { threadId: 'C0SAMPLE:fyi' }),
  ];

  const threads = filterThreads(groupThreads(rows, options), 'asks');

  assert.deepEqual(threads.map(thread => thread.threadId), ['C0SAMPLE:ask']);
});

test('filterThreads_AiHub_KeepsSelfDmAiHubThreads', () => {
  const rows = [
    buildRow('note', { threadId: 'D0SAMPLE:note', shownKind: 'aihub', details: { channelLabel: 'DM', channelKind: 'selfDm', participantNames: ['Sample Sender'] } }),
    buildRow('fyi', { threadId: 'C0SAMPLE:fyi' }),
  ];

  const threads = filterThreads(groupThreads(rows, options), 'aihub');

  assert.deepEqual(threads.map(thread => thread.threadId), ['D0SAMPLE:note']);
});

test('formatSlackText_MentionToken_ShowsDisplayName', () => {
  assert.equal(formatSlackText('Hello <@U0SAMPLE1|Sample Name>, see this'), 'Hello @Sample Name, see this');
});
