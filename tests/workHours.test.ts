import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultHubSettings } from '../src/server/config.ts';
import type { HubSettings } from '../src/server/config.ts';
import { isInsideWorkHours, isRefreshDue } from '../src/server/workHours.ts';

const enabledSettings: HubSettings = { ...defaultHubSettings, isEnabled: true };
const johannesburgSettings: HubSettings = {
  ...defaultHubSettings,
  isEnabled: true,
  workHours: { days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], start: '10:00', end: '22:30', timeZone: 'Africa/Johannesburg' },
};

test('isInsideWorkHours_WeekdayInsideHours_ReturnsTrue', () => {
  assert.equal(isInsideWorkHours(new Date('2026-12-14T09:00:00Z'), enabledSettings), true);
});

test('isInsideWorkHours_WeekdayAfterEnd_ReturnsFalse', () => {
  assert.equal(isInsideWorkHours(new Date('2026-12-14T17:01:00Z'), enabledSettings), false);
});

test('isInsideWorkHours_Saturday_ReturnsFalse', () => {
  assert.equal(isInsideWorkHours(new Date('2026-12-12T12:00:00Z'), enabledSettings), false);
});

test('isInsideWorkHours_UtcTimeThatIsInsideInJohannesburg_ReturnsTrue', () => {
  assert.equal(isInsideWorkHours(new Date('2026-12-14T08:30:00Z'), johannesburgSettings), true);
});

test('isRefreshDue_LastSuccessOlderThanInterval_ReturnsTrue', () => {
  const now = new Date('2026-12-14T10:30:00Z');

  assert.equal(isRefreshDue({ now, settings: enabledSettings, lastSuccessAt: new Date('2026-12-14T10:00:00Z'), lastAttemptAt: undefined }), true);
});

test('isRefreshDue_LastSuccessInsideInterval_ReturnsFalse', () => {
  const now = new Date('2026-12-14T10:30:00Z');

  assert.equal(isRefreshDue({ now, settings: enabledSettings, lastSuccessAt: new Date('2026-12-14T10:20:00Z'), lastAttemptAt: undefined }), false);
});

test('isInsideWorkHours_ThursdayInsideHours_ReturnsTrue', () => {
  assert.equal(isInsideWorkHours(new Date('2026-12-17T10:00:00Z'), enabledSettings), true);
});

test('isRefreshDue_LastSuccessExactlyOneIntervalAgo_ReturnsTrue', () => {
  const now = new Date('2026-12-14T10:30:00Z');

  assert.equal(isRefreshDue({ now, settings: enabledSettings, lastSuccessAt: new Date(now.getTime() - enabledSettings.intervalMinutes * 60 * 1000), lastAttemptAt: undefined }), true);
});
