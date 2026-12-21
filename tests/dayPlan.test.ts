import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findFreeGaps, fitPlan, nextWorkDay, pickNextMeeting, readBusyIntervals, readWorkWindow } from '../src/server/dayPlan.ts';
import type { HubItemRow } from '../src/server/hubStore.ts';

const workHours = { days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], start: '09:00', end: '17:00', timeZone: 'UTC' };
const mondayMorning = new Date('2026-12-21T08:00:00.000Z');

function buildEvent(overrides: Partial<HubItemRow>): HubItemRow {
  return {
    source: 'calendar',
    externalId: 'sample-event',
    threadId: null,
    title: 'Sample event',
    sender: null,
    time: '2026-12-21T10:00:00.000Z',
    text: null,
    url: null,
    kind: 'event',
    summary: null,
    state: 'new',
    profile: null,
    fetchedAt: '2026-12-21T07:00:00.000Z',
    kindOverride: null,
    snoozeUntil: null,
    shownKind: 'event',
    endAt: '2026-12-21T11:00:00.000Z',
    details: null,
    ...overrides,
  };
}

test('findFreeGaps_OverlappingEventsAndTinyHole_MergesAndDropsThem', () => {
  const window = readWorkWindow(mondayMorning, workHours);
  const events = [
    buildEvent({ time: '2026-12-21T10:00:00.000Z', endAt: '2026-12-21T11:00:00.000Z' }),
    buildEvent({ time: '2026-12-21T10:30:00.000Z', endAt: '2026-12-21T12:00:00.000Z' }),
    buildEvent({ time: '2026-12-21T12:10:00.000Z', endAt: '2026-12-21T13:00:00.000Z' }),
    buildEvent({ time: '2026-12-21T00:00:00.000Z', endAt: '2026-12-22T00:00:00.000Z', details: { isAllDay: true } }),
  ];

  const busyRead = readBusyIntervals(events);
  const gaps = findFreeGaps(window, busyRead.intervals);

  assert.equal(busyRead.allDaySkipped, 1);
  assert.deepEqual(gaps.map(gap => [new Date(gap.startMs).toISOString().slice(11, 16), new Date(gap.endMs).toISOString().slice(11, 16), gap.minutes]), [
    ['09:00', '10:00', 60],
    ['13:00', '17:00', 240],
  ]);
});

test('readBusyIntervals_EventWithoutEnd_CountsThirtyMinutes', () => {
  const busyRead = readBusyIntervals([buildEvent({ endAt: null })]);

  assert.equal(busyRead.missingEndCount, 1);
  assert.equal(busyRead.intervals[0].endMs - busyRead.intervals[0].startMs, 30 * 60 * 1000);
});

test('fitPlan_ThirdTaskPassesFreeTime_OverflowIsTheThird', () => {
  const result = fitPlan([{ id: 'one', estimateMinutes: 60 }, { id: 'two', estimateMinutes: 120 }, { id: 'three', estimateMinutes: 90 }], 180);

  assert.deepEqual(result, { plannedMinutes: 270, freeMinutes: 180, unestimatedCount: 0, overflowTaskIds: ['three'] });
});

test('fitPlan_UnestimatedTask_IsCountedAndNeverOverflows', () => {
  const result = fitPlan([{ id: 'one', estimateMinutes: null }, { id: 'two', estimateMinutes: 30 }], 10);

  assert.equal(result.unestimatedCount, 1);
  assert.deepEqual(result.overflowTaskIds, ['two']);
});

test('nextWorkDay_Friday_ReturnsMonday', () => {
  assert.equal(nextWorkDay('2026-12-25', workHours), '2026-12-28');
});

test('pickNextMeeting_InProgressAndLaterMeeting_ReturnsInProgress', () => {
  const now = new Date('2026-12-21T10:15:00.000Z');
  const items = [
    buildEvent({ externalId: 'later', title: 'Later', time: '2026-12-21T12:00:00.000Z', endAt: '2026-12-21T13:00:00.000Z' }),
    buildEvent({ externalId: 'current', title: 'Current', time: '2026-12-21T10:00:00.000Z', endAt: '2026-12-21T11:00:00.000Z' }),
  ];

  const result = pickNextMeeting(items, now);

  assert.equal(result.meeting?.title, 'Current');
  assert.equal(result.meeting?.isInProgress, true);
});

test('pickNextMeeting_AllDayAndNonHttpsJoinUrl_SkipsAllDayAndDropsJoinUrl', () => {
  const now = new Date('2026-12-21T08:00:00.000Z');
  const items = [
    buildEvent({ title: 'Holiday', time: '2026-12-21T00:00:00.000Z', endAt: '2026-12-22T00:00:00.000Z', details: { isAllDay: true } }),
    buildEvent({ title: 'Call', time: '2026-12-21T09:00:00.000Z', endAt: '2026-12-21T09:30:00.000Z', details: { joinUrl: 'http://meet.example/abc' } }),
  ];

  const result = pickNextMeeting(items, now);

  assert.equal(result.skippedAllDay, 1);
  assert.equal(result.meeting?.title, 'Call');
  assert.equal(result.meeting?.joinUrl, null);
});

test('pickNextMeeting_HttpsJoinUrl_ReturnsIt', () => {
  const items = [buildEvent({ time: '2026-12-21T09:00:00.000Z', details: { joinUrl: 'https://meet.example/abc' } })];

  assert.equal(pickNextMeeting(items, mondayMorning).meeting?.joinUrl, 'https://meet.example/abc');
});
