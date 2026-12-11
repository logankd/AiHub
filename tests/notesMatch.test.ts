import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isNotesMatch } from '../src/server/notesMatch.ts';

const timeZone = 'Africa/Johannesburg';

test('isNotesMatch_SameTitleWithinThirtyMinutes_Matches', () => {
  const isMatch = isNotesMatch('Sample  Review - 2026/12/10 10:20 SAST - Notes by Gemini', 'sample review', '2026-12-10T08:00:00.000Z', timeZone);

  assert.equal(isMatch, true);
});

test('isNotesMatch_UnknownZoneSameDate_Matches', () => {
  const isMatch = isNotesMatch('Sample Review - 2026/12/10 15:00 XYZ - Notes by Gemini', 'Sample Review', '2026-12-10T08:00:00.000Z', timeZone);

  assert.equal(isMatch, true);
});
