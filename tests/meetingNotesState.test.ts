import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseOpenNotes, serialiseOpenNotes, withNoteOpen } from '../src/web/views/meetingNotesState.ts';

test('withNoteOpen_OpenThenSerialiseAndParse_RemembersEvent', () => {
  const open = withNoteOpen(new Set(), 'event-1', true);

  const restored = parseOpenNotes(serialiseOpenNotes(open));

  assert.deepEqual([...restored], ['event-1']);
});

test('withNoteOpen_Closed_RemovesEvent', () => {
  const open = withNoteOpen(new Set(['event-1', 'event-2']), 'event-1', false);

  assert.deepEqual([...open], ['event-2']);
});

test('withNoteOpen_MoreThanThreeHundred_KeepsNewestThreeHundred', () => {
  let open = new Set<string>();
  for (let index = 0; index < 305; index += 1) {
    open = withNoteOpen(open, `event-${index}`, true);
  }

  assert.equal(open.size, 300);
  assert.equal(open.has('event-0'), false);
  assert.equal(open.has('event-304'), true);
});

test('parseOpenNotes_BadJson_ReturnsEmptySet', () => {
  assert.equal(parseOpenNotes('{not json').size, 0);
});

test('parseOpenNotes_NotAnArray_ReturnsEmptySet', () => {
  assert.equal(parseOpenNotes('{"event-1":true}').size, 0);
});
