import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describePairCheckFailure } from '../src/web/phone/pairStatus.ts';

test('describePairCheckFailure_Status429_MentionsTooManyTries', () => {
  assert.match(describePairCheckFailure(429), /Too many tries/);
});

test('describePairCheckFailure_Status500_NamesTheStatus', () => {
  assert.match(describePairCheckFailure(500), /HTTP 500/);
});
