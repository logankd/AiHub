import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quotaErrorPattern, readQuotaResetTime } from '../src/server/agyQuotaText.ts';

test('readQuotaResetTime_HoursMinutesSeconds_AddsToFrom', () => {
  const from = new Date('2026-12-07T22:37:15.000Z');
  assert.equal(readQuotaResetTime('Individual quota reached. Resets in 157h38m51s.', from), '2026-12-14T12:16:06.000Z');
});

test('readQuotaResetTime_NoResetText_ReturnsUndefined', () => {
  assert.equal(readQuotaResetTime('RESOURCE_EXHAUSTED (code 429)', new Date()), undefined);
});

test('quotaErrorPattern_QuotaLine_MatchesAndOkLineDoesNot', () => {
  assert.equal(quotaErrorPattern.test('Individual quota reached. Resets in 1h0m0s.'), true);
  assert.equal(quotaErrorPattern.test('Print mode: run finished with a response'), false);
});
