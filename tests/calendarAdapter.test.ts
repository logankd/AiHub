import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calendarAdapter } from '../src/server/calendarAdapter.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';

const sampleTimeZone = 'Africa/Johannesburg';

test('toItems_TwoSyntheticEvents_ReturnsTwoItemsWithUtcTimes', () => {
  const rawResult = JSON.stringify({
    events: [
      {
        id: 'sample-timed-1',
        recurringEventId: 'sample-series-1',
        summary: 'Sample timed meeting',
        organizer: { email: 'organizer@example.test' },
        start: { dateTime: '2026-12-14T10:00:00+02:00' },
        end: { dateTime: '2026-12-14T11:00:00+02:00' },
        description: 'Sample description',
        location: 'Sample room',
        htmlLink: 'https://calendar.example.test/sample-timed-1',
      },
      { id: 'sample-all-day-1', summary: 'Sample all-day event', start: { date: '2026-12-15' }, end: { date: '2026-12-16' } },
    ],
  });

  const result = calendarAdapter.toItems(rawResult, sampleTimeZone);

  assert.equal(result.hasNextPage, false);
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].externalId, 'sample-timed-1');
  assert.equal(result.items[0].threadId, 'sample-series-1');
  assert.equal(result.items[0].sender, 'organizer@example.test');
  assert.equal(result.items[0].time, '2026-12-14T08:00:00.000Z');
  assert.equal(result.items[0].text, 'Sample description\nSample room\nEnds 2026-12-14T09:00:00.000Z');
  assert.equal(result.items[0].kind, 'event');
  assert.equal(result.items[1].time, '2026-12-14T22:00:00.000Z');
});

test('toItems_ResultNotJson_ThrowsWithoutQuotingInput', () => {
  assert.throws(
    () => calendarAdapter.toItems('sample secret words that are not json', sampleTimeZone),
    error => error instanceof Error && error.message === 'not_json',
  );
});

test('toItems_WithPlannedCallContext_ReturnsReplaceWindowFromPinnedRange', () => {
  const now = new Date('2026-12-14T08:00:00.000Z');
  const call = calendarAdapter.planCalls(now, now, sampleTimeZone)[0];

  const result = calendarAdapter.toItems(JSON.stringify({ events: [] }), sampleTimeZone, { call });

  assert.deepEqual(result.replaceWindow, { source: 'calendar', fromTime: '2026-12-13T22:00:00.000Z', untilTime: '2026-12-21T22:00:00.000Z' });
});

test('planCalls_Now_EndsAtLocalMidnightEightDaysAhead', () => {
  const now = new Date('2026-12-14T08:00:00.000Z');

  const call = calendarAdapter.planCalls(now, now, sampleTimeZone)[0];

  assert.equal(call.pinnedInput.startTime, '2026-12-14T00:00:00');
  assert.equal(call.pinnedInput.endTime, '2026-12-22T00:00:00');
});

test('toItems_UpcomingEventWithoutTitle_SkipsItAndKeepsOthers', async () => {
  const tempLogFolder = await useTempLogFolder('aihub-calendar-adapter-test-');
  const rawResult = JSON.stringify({
    events: [
      { id: 'sample-untitled-1', start: { dateTime: '2026-12-14T10:00:00+02:00' }, end: { dateTime: '2026-12-14T11:00:00+02:00' } },
      { id: 'sample-titled-1', summary: 'Sample meeting', start: { dateTime: '2026-12-14T12:00:00+02:00' }, end: { dateTime: '2026-12-14T13:00:00+02:00' } },
    ],
  });

  const result = calendarAdapter.toItems(rawResult, sampleTimeZone);
  await tempLogFolder.restore();

  assert.deepEqual(result.items.map(item => item.externalId), ['sample-titled-1']);
});
