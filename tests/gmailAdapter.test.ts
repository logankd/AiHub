import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultHubSettings } from '../src/server/config.ts';
import { createGmailAdapter } from '../src/server/gmailAdapter.ts';

const userAddress = 'sample.user@example.com';
const sampleTimeZone = 'UTC';
const gmailAdapter = createGmailAdapter('sample', [userAddress]);
const sampleSettings = { ...defaultHubSettings, inbox: { addresses: [userAddress] } };

test('toItems_TwoThreads_ReturnsOneItemPerThreadFromNewestMessage', () => {
  const rawResult = JSON.stringify({
    resultCountEstimate: '2',
    threads: [
      {
        id: '00000000000000a1',
        messageCount: 2,
        messages: [
          { id: '00000000000000a1', threadId: '00000000000000a1', sender: 'colleague@example.com', subject: 'Sample question', toRecipients: [userAddress] },
          { id: '00000000000000a2', threadId: '00000000000000a1', sender: 'colleague@example.com', subject: 'Re: Sample question', toRecipients: [userAddress] },
        ],
      },
      {
        id: '00000000000000b1',
        messageCount: 1,
        messages: [{ id: '00000000000000b1', threadId: '00000000000000b1', sender: 'azuredevops@microsoft.com', subject: 'Sample work item changed', toRecipients: [userAddress] }],
      },
    ],
  });

  const result = gmailAdapter.toItems(rawResult, sampleTimeZone, { settings: sampleSettings, meetingTitles: [] });

  assert.equal(gmailAdapter.source, 'gmail:sample');
  assert.equal(result.hasNextPage, false);
  assert.deepEqual(result.items, [
    {
      externalId: '00000000000000a1',
      threadId: '00000000000000a1',
      title: 'Re: Sample question',
      sender: 'colleague@example.com',
      url: `https://mail.google.com/mail/?authuser=sample.user%40example.com#all/00000000000000a1`,
      kind: 'ask',
    },
    {
      externalId: '00000000000000b1',
      threadId: '00000000000000b1',
      title: 'Sample work item changed',
      sender: 'azuredevops@microsoft.com',
      url: `https://mail.google.com/mail/?authuser=sample.user%40example.com#all/00000000000000b1`,
      kind: 'tracker',
    },
  ]);
});

test('toItems_NewestMessageIsUserReply_KeepsKindOfNewestInboundMessage', () => {
  const rawResult = JSON.stringify({
    threads: [
      {
        id: '00000000000000c1',
        messages: [
          { id: '00000000000000c1', sender: 'colleague@example.com', subject: 'Sample question', toRecipients: [userAddress] },
          { id: '00000000000000c2', sender: userAddress, subject: 'Re: Sample question', toRecipients: ['colleague@example.com'] },
        ],
      },
    ],
  });

  const result = gmailAdapter.toItems(rawResult, sampleTimeZone, { settings: sampleSettings, meetingTitles: [] });

  assert.equal(result.items[0].kind, 'ask');
  assert.equal(result.items[0].title, 'Re: Sample question');
});

test('toItems_AllMessagesFromUser_ReturnsFyi', () => {
  const rawResult = JSON.stringify({
    threads: [
      {
        id: '00000000000000d1',
        messages: [{ id: '00000000000000d1', sender: userAddress, subject: 'Sample note to self', toRecipients: [userAddress] }],
      },
    ],
  });

  const result = gmailAdapter.toItems(rawResult, sampleTimeZone, { settings: sampleSettings, meetingTitles: [] });

  assert.equal(result.items[0].kind, 'fyi');
});

test('toItems_EmptyObject_ReturnsNoItems', () => {
  const result = gmailAdapter.toItems('{}', sampleTimeZone);

  assert.deepEqual(result, { items: [], hasNextPage: false });
});

test('planCalls_WithoutSince_PinsQueryWithoutAfter', () => {
  const calls = gmailAdapter.planCalls(undefined, new Date('2026-12-14T08:00:00.000Z'), sampleTimeZone);

  assert.deepEqual(calls, [
    {
      callId: 'gmail-1',
      source: 'gmail:sample',
      tool: 'mcp__claude_ai_Gmail__search_threads',
      pinnedInput: { query: 'in:inbox newer_than:14d -category:promotions -category:social', pageSize: 50, view: 'THREAD_VIEW_SUMMARY' },
    },
  ]);
});

test('planCalls_WithSince_AddsAfterFiveMinutesEarlier', () => {
  const calls = gmailAdapter.planCalls(new Date('2026-12-14T08:05:00.000Z'), new Date('2026-12-14T09:00:00.000Z'), sampleTimeZone);

  assert.equal(calls[0].pinnedInput.query, `in:inbox newer_than:14d -category:promotions -category:social after:${Date.parse('2026-12-14T08:00:00.000Z') / 1000}`);
});
