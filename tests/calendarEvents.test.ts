import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapCalendarEvents } from '../src/server/calendarEvents.ts';

type UntitledOptions = { onUntitled: 'throw' | 'skip' };
const sampleTimeZone = 'Africa/Johannesburg';
const keepOptions: UntitledOptions = { onUntitled: 'throw' };

function buildEvent(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'sample-event',
    summary: 'Sample meeting',
    start: { dateTime: '2026-12-14T10:00:00+02:00' },
    end: { dateTime: '2026-12-14T11:00:00+02:00' },
    ...overrides,
  };
}

function mapEvents(events: Record<string, unknown>[], options: UntitledOptions = keepOptions) {
  return mapCalendarEvents(JSON.stringify({ events }), sampleTimeZone, options);
}

test('mapCalendarEvents_EventWithAttendeesAndMeetLink_MapsEndDetailsAndJoinUrl', () => {
  const event = buildEvent({
    description: '<p>Sample agenda</p>',
    location: 'Sample room',
    organizer: { email: 'organizer@example.test', displayName: 'Sample Organizer' },
    attendees: [{ email: 'one@example.test', displayName: 'One', responseStatus: 'accepted' }, { email: 'two@example.test', responseStatus: 'needsAction' }],
    conferenceData: { videoEntryPoint: { uri: 'https://meet.example.test/sample' } },
  });

  const item = mapEvents([event]).items[0];

  assert.equal(item.endAt, '2026-12-14T09:00:00.000Z');
  assert.equal(item.text, 'Sample agenda\nSample room\nEnds 2026-12-14T09:00:00.000Z');
  assert.deepEqual(item.details, {
    isAllDay: false,
    organizer: { email: 'organizer@example.test', name: 'Sample Organizer' },
    attendeeCount: 2,
    attendees: [{ email: 'one@example.test', name: 'One' }, { email: 'two@example.test', name: undefined }],
    joinUrl: 'https://meet.example.test/sample',
    location: 'Sample room',
    notesDocIds: [],
  });
});

test('mapCalendarEvents_CancelledDeclinedAndNonMeetingEvents_AreLeftOut', () => {
  const events = [
    buildEvent({ id: 'kept-event' }),
    buildEvent({ id: 'tentative-event', status: 'tentative' }),
    buildEvent({ id: 'cancelled-event', status: 'cancelled' }),
    buildEvent({ id: 'declined-event', attendees: [{ email: 'me@example.test', self: true, responseStatus: 'declined' }] }),
    buildEvent({ id: 'other-declined-event', attendees: [{ email: 'them@example.test', responseStatus: 'declined' }] }),
    buildEvent({ id: 'focus-event', eventType: 'focusTime' }),
    buildEvent({ id: 'out-event', eventType: 'OUT_OF_OFFICE' }),
    buildEvent({ id: 'location-event', eventType: 'workingLocation' }),
  ];

  const ids = mapEvents(events).items.map(item => item.externalId);

  assert.deepEqual(ids, ['kept-event', 'tentative-event', 'other-declined-event']);
});

test('mapCalendarEvents_JoinLinkNotHttps_HasNoJoinUrl', () => {
  const event = buildEvent({ conferenceUrl: 'http://meet.example.test/plain', hangoutLink: 'javascript:alert(1)' });

  const item = mapEvents([event]).items[0];

  assert.equal(item.details?.joinUrl, undefined);
});

test('mapCalendarEvents_AllDayEvent_SetsIsAllDayAndEnd', () => {
  const event = buildEvent({ start: { date: '2026-12-15' }, end: { date: '2026-12-16' } });

  const item = mapEvents([event]).items[0];

  assert.equal(item.details?.isAllDay, true);
  assert.equal(item.time, '2026-12-14T22:00:00.000Z');
  assert.equal(item.endAt, '2026-12-15T22:00:00.000Z');
});

test('mapCalendarEvents_GeminiAndManualNotesAttachments_KeepsOnlyGeminiDocIds', () => {
  const event = buildEvent({
    attachments: [
      { title: 'Notes by Gemini', fileUrl: 'https://docs.google.com/document/d/sample-doc-1/edit' },
      { title: 'Manual notes', fileUrl: 'https://docs.google.com/document/d/sample-doc-2/edit' },
      { title: 'Notes by Gemini', fileUrl: 'http://docs.google.com/document/d/sample-doc-3/edit' },
    ],
  });

  const item = mapEvents([event]).items[0];

  assert.deepEqual(item.details?.notesDocIds, ['sample-doc-1']);
});

test('mapCalendarEvents_UntitledEventWithSkip_LeavesItOut', () => {
  const events = [buildEvent({ id: 'untitled-event', summary: undefined }), buildEvent({ id: 'titled-event' })];

  const ids = mapEvents(events, { onUntitled: 'skip' }).items.map(item => item.externalId);

  assert.deepEqual(ids, ['titled-event']);
});
