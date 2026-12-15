import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HubItemRow } from '../src/server/hubStore.ts';
import { buildPrepSeed, pickSeriesNotes } from '../src/server/prepSeed.ts';
import { maximumSeedCharacters } from '../src/server/seededChat.ts';

function sampleRow(overrides: Partial<HubItemRow>): HubItemRow {
  return {
    source: 'calendar',
    externalId: 'sample-event',
    threadId: 'sample-series',
    title: 'Sample meeting',
    sender: null,
    time: '2026-12-15T10:00:00.000Z',
    text: null,
    url: 'https://example.test/sample',
    kind: 'event',
    summary: null,
    state: 'new',
    profile: null,
    fetchedAt: '2026-12-14T09:05:00.000Z',
    kindOverride: null,
    snoozeUntil: null,
    shownKind: 'event',
    endAt: '2026-12-15T11:00:00.000Z',
    firstSeenAt: null,
    details: {},
    ...overrides,
  };
}

function sampleNotes(instanceId: string, modifiedTime: string, summary: string | null): HubItemRow {
  return sampleRow({
    source: 'notes',
    externalId: `notes-${instanceId}-${modifiedTime}`,
    threadId: instanceId,
    url: `https://example.test/notes/${instanceId}`,
    details: { modifiedTime, summary, nextSteps: [] },
  });
}

test('buildPrepSeed_Event_HoldsTitleTimeAttendeesDetailsJoinLink', () => {
  const event = sampleRow({
    externalId: 'sample-event-1',
    title: 'Sample planning meeting',
    text: 'sample agenda line',
    details: { attendees: [{ name: 'Sample Attendee', email: 'attendee@example.test' }], joinUrl: 'https://meet.example.test/sample', location: 'Sample room' },
  });

  const seed = buildPrepSeed({ event, confirmedLinks: [], seriesNotes: undefined, timeZone: 'Europe/London' });

  assert.ok(seed.includes('Sample planning meeting'));
  assert.ok(seed.includes('15 Dec 2026'));
  assert.ok(seed.includes('Sample Attendee'));
  assert.ok(seed.includes('sample agenda line'));
  assert.ok(seed.includes('https://meet.example.test/sample'));
});

test('buildPrepSeed_ConfirmedLinks_ListsThem', () => {
  const seed = buildPrepSeed({ event: sampleRow({}), confirmedLinks: ['story: sample-story', 'ticket: 1234'], seriesNotes: undefined, timeZone: 'Europe/London' });

  assert.ok(seed.includes('Linked items'));
  assert.ok(seed.includes('story: sample-story'));
  assert.ok(seed.includes('ticket: 1234'));
  assert.ok(seed.includes('no notes in this series in the stored history'));
});

test('pickSeriesNotes_RecurringEvent_PicksNewestInstanceWithNotes', () => {
  const event = sampleRow({});
  const calendarRows = [
    event,
    sampleRow({ externalId: 'instance-old', time: '2026-12-01T10:00:00.000Z' }),
    sampleRow({ externalId: 'instance-newest', time: '2026-12-08T10:00:00.000Z' }),
    sampleRow({ externalId: 'instance-mid', time: '2026-12-04T10:00:00.000Z' }),
    sampleRow({ externalId: 'instance-other-series', threadId: 'other-series', time: '2026-12-09T10:00:00.000Z' }),
  ];
  const notesRows = [
    sampleNotes('instance-old', '2026-12-01T12:00:00.000Z', 'old summary'),
    sampleNotes('instance-mid', '2026-12-04T12:00:00.000Z', 'older mid summary'),
    sampleNotes('instance-mid', '2026-12-04T13:00:00.000Z', 'latest mid summary'),
    sampleNotes('instance-newest', '2026-12-08T12:00:00.000Z', null),
  ];

  const picked = pickSeriesNotes(event, calendarRows, notesRows);

  assert.equal(picked?.instance.externalId, 'instance-mid');
  assert.equal(picked?.notes.details?.summary, 'latest mid summary');
});

test('pickSeriesNotes_SingleEvent_ReturnsNone', () => {
  const event = sampleRow({ threadId: null });
  const calendarRows = [event, sampleRow({ externalId: 'instance-old', threadId: null, time: '2026-12-01T10:00:00.000Z' })];
  const notesRows = [sampleNotes('instance-old', '2026-12-01T12:00:00.000Z', 'old summary')];

  assert.equal(pickSeriesNotes(event, calendarRows, notesRows), undefined);
});

test('buildPrepSeed_LongSeriesNotes_StaysUnderSeedCap', () => {
  const instance = sampleRow({ externalId: 'earlier-event' });
  const notes = sampleRow({ source: 'notes', externalId: 'notes-long', details: { summary: 'x'.repeat(40000), nextSteps: [] } });
  const seed = buildPrepSeed({ event: sampleRow({}), confirmedLinks: [], seriesNotes: { instance, notes }, timeZone: 'Europe/London' });

  assert.ok(seed.length <= maximumSeedCharacters);
  assert.ok(seed.includes('[series notes truncated]'));
});

test('buildPrepSeed_SixHundredAttendees_StaysUnderSeedCap', () => {
  const attendees = Array.from({ length: 600 }, (_unused, index) => ({ name: `Sample Attendee ${index} ${'y'.repeat(60)}`, email: `attendee${index}@example.test` }));
  const event = sampleRow({ details: { attendees } });

  const seed = buildPrepSeed({ event, confirmedLinks: [], seriesNotes: undefined, timeZone: 'Europe/London' });

  assert.ok(seed.length <= maximumSeedCharacters);
  assert.ok(seed.includes('and 550 more'));
});
