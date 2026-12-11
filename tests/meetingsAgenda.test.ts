import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HubItemRow } from '../src/server/hubStore.ts';
import { buildAgenda } from '../src/server/meetingsAgenda.ts';

const now = new Date('2026-12-11T10:00:00.000Z');
const timeZone = 'Africa/Johannesburg';

function buildEvent(overrides: Partial<HubItemRow>, detailOverrides: Record<string, unknown> = {}): HubItemRow {
  return {
    source: 'calendar',
    externalId: 'event-1',
    threadId: null,
    title: 'Sample meeting',
    sender: 'organizer@example.test',
    time: '2026-12-11T12:00:00.000Z',
    text: null,
    url: 'https://calendar.example.test/event-1',
    kind: 'event',
    summary: null,
    state: 'new',
    profile: null,
    fetchedAt: '2026-12-11T09:00:00.000Z',
    kindOverride: null,
    snoozeUntil: null,
    shownKind: 'event',
    endAt: '2026-12-11T13:00:00.000Z',
    details: {
      isAllDay: false,
      organizer: { email: 'organizer@example.test', name: 'Sample Organizer' },
      attendeeCount: 1,
      attendees: [{ email: 'guest@example.test', name: 'Sample Guest' }],
      joinUrl: 'https://meet.example.test/sample',
      location: 'Room 1',
      notesDocIds: [],
      ...detailOverrides,
    },
    ...overrides,
  };
}

function buildNotes(overrides: Partial<HubItemRow>, detailOverrides: Record<string, unknown> = {}): HubItemRow {
  return buildEvent(
    {
      source: 'notes',
      externalId: 'doc-1',
      threadId: 'event-1',
      title: 'Meeting notes',
      kind: 'notes',
      url: 'https://docs.example.test/doc-1',
      endAt: null,
      ...overrides,
    },
    { modifiedTime: '2026-12-10T10:00:00.000Z', summary: 'Sample summary', nextSteps: ['Sample step'], linkKind: 'attachment', ...detailOverrides },
  );
}

test('buildAgenda_EventsOnTwoDays_GroupsByLocalDayAllDayFirst', () => {
  const events = [
    buildEvent({ externalId: 'late-today', time: '2026-12-11T18:00:00.000Z', endAt: '2026-12-11T19:00:00.000Z' }),
    buildEvent({ externalId: 'all-day-tomorrow', time: '2026-12-11T22:00:00.000Z', endAt: '2026-12-12T22:00:00.000Z' }, { isAllDay: true }),
    buildEvent({ externalId: 'early-tomorrow', time: '2026-12-12T07:00:00.000Z', endAt: '2026-12-12T08:00:00.000Z' }),
    buildEvent({ externalId: 'early-today', time: '2026-12-11T12:00:00.000Z' }),
  ];

  const agenda = buildAgenda(events, [], now, timeZone);

  assert.deepEqual(agenda.days.map(day => day.date), ['2026-12-11', '2026-12-12']);
  assert.deepEqual(agenda.days[0].events.map(event => event.id), ['early-today', 'late-today']);
  assert.deepEqual(agenda.days[1].events.map(event => event.id), ['all-day-tomorrow', 'early-tomorrow']);
});

test('buildAgenda_AllDayEventStartedYesterdayEndsTomorrow_SitsInToday', () => {
  const events = [
    buildEvent({ externalId: 'timed-today', time: '2026-12-11T06:00:00.000Z', endAt: '2026-12-11T07:00:00.000Z' }),
    buildEvent({ externalId: 'multi-day', time: '2026-12-09T22:00:00.000Z', endAt: '2026-12-12T22:00:00.000Z' }, { isAllDay: true }),
  ];

  const agenda = buildAgenda(events, [], now, timeZone);

  assert.deepEqual(agenda.days.map(day => day.date), ['2026-12-11']);
  assert.deepEqual(agenda.days[0].events.map(event => event.id), ['multi-day', 'timed-today']);
});

test('buildAgenda_PastEventWithLinkedNotes_CarriesSummaryAndNextSteps', () => {
  const events = [buildEvent({ time: '2026-12-10T08:00:00.000Z', endAt: '2026-12-10T09:00:00.000Z' })];
  const notesRows = [buildNotes({})];

  const agenda = buildAgenda(events, notesRows, now, timeZone);

  assert.equal(agenda.days[0].events[0].isPast, true);
  assert.deepEqual(agenda.days[0].events[0].notes, { url: 'https://docs.example.test/doc-1', summary: 'Sample summary', nextSteps: ['Sample step'] });
});

test('buildAgenda_PastEventWithoutNotes_HasNoNotes', () => {
  const events = [buildEvent({ time: '2026-12-10T08:00:00.000Z', endAt: '2026-12-10T09:00:00.000Z' })];

  const agenda = buildAgenda(events, [], now, timeZone);

  assert.equal(agenda.days[0].events[0].notes, undefined);
});

test('buildAgenda_UpcomingEventWithNotesRow_HasNoNotes', () => {
  const notesRows = [buildNotes({})];

  const agenda = buildAgenda([buildEvent({})], notesRows, now, timeZone);

  assert.equal(agenda.days[0].events[0].isPast, false);
  assert.equal(agenda.days[0].events[0].notes, undefined);
});

test('buildAgenda_NotesWithoutHeadings_GivesLinkOnly', () => {
  const events = [buildEvent({ time: '2026-12-10T08:00:00.000Z', endAt: '2026-12-10T09:00:00.000Z' })];
  const notesRows = [buildNotes({}, { summary: null, nextSteps: [] })];

  const agenda = buildAgenda(events, notesRows, now, timeZone);

  assert.deepEqual(agenda.days[0].events[0].notes, { url: 'https://docs.example.test/doc-1' });
});

test('buildAgenda_TwoNotesRowsForOneEvent_UsesLatestModifiedTime', () => {
  const events = [buildEvent({ time: '2026-12-10T08:00:00.000Z', endAt: '2026-12-10T09:00:00.000Z' })];
  const notesRows = [
    buildNotes({ externalId: 'doc-old' }, { modifiedTime: '2026-12-10T10:00:00.000Z', summary: 'Old summary' }),
    buildNotes({ externalId: 'doc-new' }, { modifiedTime: '2026-12-10T11:00:00.000Z', summary: 'New summary' }),
  ];

  const agenda = buildAgenda(events, notesRows, now, timeZone);

  assert.equal(agenda.days[0].events[0].notes?.summary, 'New summary');
});

test('buildAgenda_EventOlderThanFourteenDays_IsLeftOut', () => {
  const events = [
    buildEvent({ externalId: 'too-old', time: '2026-11-26T08:00:00.000Z', endAt: '2026-11-26T09:00:00.000Z' }),
    buildEvent({ externalId: 'oldest-kept', time: '2026-11-27T08:00:00.000Z', endAt: '2026-11-27T09:00:00.000Z' }),
  ];

  const agenda = buildAgenda(events, [], now, timeZone);

  assert.deepEqual(agenda.days.flatMap(day => day.events.map(event => event.id)), ['oldest-kept']);
});

test('buildAgenda_EventAndNotesRowsWithoutDetails_LeavesThemOut', () => {
  const events = [buildEvent({ externalId: 'without-details', details: null }), buildEvent({ externalId: 'with-details', time: '2026-12-10T08:00:00.000Z', endAt: '2026-12-10T09:00:00.000Z' })];
  const notesRows = [buildNotes({ threadId: 'with-details', details: null })];

  const agenda = buildAgenda(events, notesRows, now, timeZone);

  assert.deepEqual(agenda.days.flatMap(day => day.events.map(event => event.id)), ['with-details']);
  assert.equal(agenda.days[0].events[0].notes, undefined);
});
