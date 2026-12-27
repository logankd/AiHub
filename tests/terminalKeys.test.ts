import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildSingleLineDeleteSequence,
  computeSelectionRange,
  deleteWordBackwardSequence,
  findNextWordBoundary,
  findPreviousWordBoundary,
  isSelectionMoveKey,
  isWordDeleteBackwardShortcut,
  moveSelectionFocus,
} from '../src/web/terminalKeys.ts';

function makeReader(lines: string[], cols = 80) {
  return {
    cols,
    lineCount: lines.length,
    getLineText: (row: number) => lines[row] ?? '',
  };
}

test('isWordDeleteBackwardShortcut_CtrlBackspaceOnly_ReturnsTrue', () => {
  assert.equal(isWordDeleteBackwardShortcut({ key: 'Backspace', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }), true);
  assert.equal(isWordDeleteBackwardShortcut({ key: 'Backspace', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }), false);
  assert.equal(isWordDeleteBackwardShortcut({ key: 'Backspace', ctrlKey: true, altKey: false, shiftKey: true, metaKey: false }), false);
  assert.equal(deleteWordBackwardSequence, '\x17');
});

test('isSelectionMoveKey_ShiftArrowsAndHomeEnd_Recognised', () => {
  assert.equal(isSelectionMoveKey({ key: 'ArrowLeft', ctrlKey: false, altKey: false, shiftKey: true, metaKey: false }), true);
  assert.equal(isSelectionMoveKey({ key: 'ArrowLeft', ctrlKey: true, altKey: false, shiftKey: true, metaKey: false }), true);
  assert.equal(isSelectionMoveKey({ key: 'ArrowRight', ctrlKey: true, altKey: false, shiftKey: true, metaKey: false }), true);
  assert.equal(isSelectionMoveKey({ key: 'Home', ctrlKey: false, altKey: false, shiftKey: true, metaKey: false }), true);
  assert.equal(isSelectionMoveKey({ key: 'End', ctrlKey: false, altKey: false, shiftKey: true, metaKey: false }), true);
  assert.equal(isSelectionMoveKey({ key: 'ArrowLeft', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }), false);
  assert.equal(isSelectionMoveKey({ key: 'ArrowUp', ctrlKey: true, altKey: false, shiftKey: true, metaKey: false }), false);
});

test('wordBoundary_MovesAcrossWordsAndSpaces', () => {
  const line = 'hello world  foo_bar!';
  assert.equal(findPreviousWordBoundary(line, line.length), 20);
  assert.equal(findPreviousWordBoundary(line, 20), 13);
  assert.equal(findPreviousWordBoundary(line, 13), 6);
  assert.equal(findPreviousWordBoundary(line, 6), 0);

  assert.equal(findNextWordBoundary(line, 0), 5);
  assert.equal(findNextWordBoundary(line, 5), 11);
  assert.equal(findNextWordBoundary(line, 11), 20);
  assert.equal(findNextWordBoundary(line, 20), 21);
});

test('moveSelectionFocus_ShiftLeftRightHomeEndAndWord_UpdatesFocus', () => {
  const reader = makeReader(['  hello world   ', 'second line   ']);

  assert.deepEqual(moveSelectionFocus({ col: 8, row: 0 }, 'ArrowLeft', false, reader), { col: 7, row: 0 });
  assert.deepEqual(moveSelectionFocus({ col: 8, row: 0 }, 'ArrowLeft', true, reader), { col: 2, row: 0 });
  assert.deepEqual(moveSelectionFocus({ col: 2, row: 0 }, 'ArrowRight', true, reader), { col: 7, row: 0 });
  assert.deepEqual(moveSelectionFocus({ col: 8, row: 0 }, 'Home', false, reader), { col: 2, row: 0 });
  assert.deepEqual(moveSelectionFocus({ col: 2, row: 0 }, 'Home', false, reader), { col: 0, row: 0 });
  assert.deepEqual(moveSelectionFocus({ col: 2, row: 0 }, 'End', false, reader), { col: 13, row: 0 });
  assert.deepEqual(moveSelectionFocus({ col: 13, row: 0 }, 'ArrowRight', false, reader), { col: 0, row: 1 });
  assert.deepEqual(moveSelectionFocus({ col: 0, row: 1 }, 'ArrowLeft', false, reader), { col: 13, row: 0 });
});

test('computeSelectionRange_ForwardBackwardAndEmpty_ComputesCells', () => {
  assert.equal(computeSelectionRange({ anchor: { col: 5, row: 1 }, focus: { col: 5, row: 1 } }, 80), undefined);
  assert.deepEqual(computeSelectionRange({ anchor: { col: 5, row: 1 }, focus: { col: 10, row: 1 } }, 80), { column: 5, row: 1, length: 5 });
  assert.deepEqual(computeSelectionRange({ anchor: { col: 10, row: 1 }, focus: { col: 5, row: 1 } }, 80), { column: 5, row: 1, length: 5 });
  assert.deepEqual(computeSelectionRange({ anchor: { col: 2, row: 1 }, focus: { col: 4, row: 2 } }, 80), { column: 2, row: 1, length: 82 });
});

test('buildSingleLineDeleteSequence_BackwardForwardAndMultiLine', () => {
  assert.equal(buildSingleLineDeleteSequence({ anchor: { col: 10, row: 0 }, focus: { col: 7, row: 0 } }), '\x7f\x7f\x7f');
  assert.equal(buildSingleLineDeleteSequence({ anchor: { col: 5, row: 0 }, focus: { col: 7, row: 0 } }), '\x1b[C\x1b[C\x7f\x7f');
  assert.equal(buildSingleLineDeleteSequence({ anchor: { col: 5, row: 0 }, focus: { col: 7, row: 1 } }), undefined);
});
