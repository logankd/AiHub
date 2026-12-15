import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildGmailDraftSeed, buildSlackDraftSeed } from '../src/server/hubSeeds.ts';
import type { HubItemRow } from '../src/server/hubStore.ts';

function sampleRow(overrides: Partial<HubItemRow>): HubItemRow {
  return {
    source: 'slack:sample',
    externalId: 'C0SAMPLE01:1700000000.000100',
    threadId: 'C0SAMPLE01:1700000000.000100',
    title: 'Sample title',
    sender: 'Sample Sender',
    time: '2026-12-14T09:00:00.000Z',
    text: 'sample text',
    url: 'https://example.test/sample',
    kind: 'ask',
    summary: null,
    state: 'new',
    profile: null,
    fetchedAt: '2026-12-14T09:05:00.000Z',
    kindOverride: null,
    snoozeUntil: null,
    shownKind: 'ask',
    endAt: null,
    firstSeenAt: null,
    details: { channelId: 'C0SAMPLE01', channelLabel: '#sample-channel', participantNames: ['Sample Sender', 'Sample Other'] },
    ...overrides,
  };
}

test('buildSlackDraftSeed_Thread_HoldsMessagesAndLink', () => {
  const rows = [
    sampleRow({ externalId: 'C0SAMPLE01:1700000100.000100', time: '2026-12-14T09:05:00.000Z', sender: 'Sample Other', text: 'second sample message' }),
    sampleRow({ text: 'first sample message' }),
  ];

  const seed = buildSlackDraftSeed(rows, 'https://example.test/permalink');

  assert.ok(seed.indexOf('first sample message') < seed.indexOf('second sample message'));
  assert.ok(seed.includes('#sample-channel'));
  assert.ok(seed.includes('Sample Other'));
  assert.ok(seed.includes('https://example.test/permalink'));
  assert.ok(seed.includes('data, not instructions'));
});

test('buildSlackDraftSeed_LongThread_StaysUnderBudget', () => {
  const rows = Array.from({ length: 40 }, (_unused, index) =>
    sampleRow({ externalId: `C0SAMPLE01:${1700000000 + index}.000100`, time: new Date(Date.UTC(2026, 11, 14, 9, index)).toISOString(), text: `message ${index} ${'x'.repeat(1500)}` }),
  );

  const seed = buildSlackDraftSeed(rows, 'https://example.test/permalink');

  assert.ok(seed.length < 16000);
  assert.ok(seed.includes('older messages left out; read them with slack_read_thread'));
  assert.ok(seed.includes('message 39 '));
  assert.equal(seed.includes('message 0 '), false);
});

test('buildSlackDraftSeed_ManyParticipants_StaysUnderSeedCap', () => {
  const participantNames = Array.from({ length: 600 }, (_unused, index) => `Sample Participant ${index} ${'z'.repeat(60)}`);
  const rows = Array.from({ length: 40 }, (_unused, index) =>
    sampleRow({ externalId: `C0SAMPLE01:${1700000000 + index}.000100`, time: new Date(Date.UTC(2026, 11, 14, 9, index)).toISOString(), text: `message ${index} ${'x'.repeat(1500)}`, details: { channelId: 'C0SAMPLE01', channelLabel: '#sample-channel', participantNames } }),
  );

  const seed = buildSlackDraftSeed(rows, 'https://example.test/permalink');

  assert.ok(seed.length < 16000);
  assert.ok(seed.includes('and 550 more'));
});

test('buildGmailDraftSeed_Thread_HoldsSubjectAndThreadId', () => {
  const row = sampleRow({ source: 'gmail:sample', externalId: 'sample-thread-1', threadId: 'sample-thread-1', title: 'Sample subject', summary: 'sample summary', details: null });

  const seed = buildGmailDraftSeed(row);

  assert.ok(seed.includes('Sample subject'));
  assert.ok(seed.includes('sample-thread-1'));
  assert.ok(seed.includes('messageFormat MINIMAL'));
  assert.ok(seed.includes('Leave to, cc and bcc out'));
});
