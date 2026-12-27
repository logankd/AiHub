export interface BufferPosition {
  col: number;
  row: number;
}

export interface KeyboardSelection {
  anchor: BufferPosition;
  focus: BufferPosition;
}

export interface SelectionRange {
  column: number;
  row: number;
  length: number;
}

export type SelectionMoveKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End';

export interface BufferLineReader {
  cols: number;
  lineCount: number;
  getLineText: (row: number) => string;
}

// Ctrl+W deletes the previous word in Claude Code, agy, PowerShell PSReadLine, and Unix shells.
export const deleteWordBackwardSequence = '\x17';

const wordCharPattern = /[A-Za-z0-9_]/;
const spaceCharPattern = /\s/;

export function isWordDeleteBackwardShortcut(event: { key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): boolean {
  return event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey && event.key === 'Backspace';
}

export function isSelectionMoveKey(event: { key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): event is { key: SelectionMoveKey; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean } {
  if (!event.shiftKey || event.altKey || event.metaKey) {
    return false;
  }

  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    return true;
  }

  return !event.ctrlKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'Home' || event.key === 'End');
}

export function isPrintableKey(event: { key: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean }): boolean {
  return !event.ctrlKey && !event.altKey && !event.metaKey && event.key.length === 1;
}

export function findLineEndCol(lineText: string): number {
  return lineText.trimEnd().length;
}

export function findLineStartCol(lineText: string, currentCol: number): number {
  const firstNonSpace = lineText.search(/\S/);
  if (firstNonSpace < 0 || currentCol <= firstNonSpace) {
    return 0;
  }

  return firstNonSpace;
}

export function findPreviousWordBoundary(lineText: string, col: number): number {
  let index = Math.min(col, lineText.length);
  while (index > 0 && spaceCharPattern.test(lineText[index - 1])) {
    index -= 1;
  }

  if (index === 0) {
    return 0;
  }

  const isWord = wordCharPattern.test(lineText[index - 1]);
  while (index > 0 && !spaceCharPattern.test(lineText[index - 1]) && wordCharPattern.test(lineText[index - 1]) === isWord) {
    index -= 1;
  }

  return index;
}

export function findNextWordBoundary(lineText: string, col: number): number {
  const lineEnd = findLineEndCol(lineText);
  let index = Math.min(col, lineEnd);
  while (index < lineEnd && spaceCharPattern.test(lineText[index])) {
    index += 1;
  }

  if (index >= lineEnd) {
    return lineEnd;
  }

  const isWord = wordCharPattern.test(lineText[index]);
  while (index < lineEnd && !spaceCharPattern.test(lineText[index]) && wordCharPattern.test(lineText[index]) === isWord) {
    index += 1;
  }

  return index;
}

export function moveSelectionFocus(
  focus: BufferPosition,
  key: SelectionMoveKey,
  isWordMove: boolean,
  reader: BufferLineReader,
): BufferPosition {
  const maxRow = Math.max(0, reader.lineCount - 1);
  const clampedRow = Math.max(0, Math.min(focus.row, maxRow));
  const lineText = reader.getLineText(clampedRow);
  const lineEnd = findLineEndCol(lineText);

  if (key === 'ArrowLeft') {
    if (isWordMove) {
      if (focus.col > 0) {
        return { col: findPreviousWordBoundary(lineText, focus.col), row: clampedRow };
      }

      if (clampedRow > 0) {
        const previousRow = clampedRow - 1;
        return { col: findLineEndCol(reader.getLineText(previousRow)), row: previousRow };
      }

      return { col: 0, row: clampedRow };
    }

    if (focus.col > 0) {
      return { col: focus.col - 1, row: clampedRow };
    }

    if (clampedRow > 0) {
      const previousRow = clampedRow - 1;
      return { col: findLineEndCol(reader.getLineText(previousRow)), row: previousRow };
    }

    return { col: 0, row: clampedRow };
  }

  if (key === 'ArrowRight') {
    if (isWordMove) {
      if (focus.col < lineEnd) {
        return { col: findNextWordBoundary(lineText, focus.col), row: clampedRow };
      }

      if (clampedRow < maxRow) {
        return { col: 0, row: clampedRow + 1 };
      }

      return { col: lineEnd, row: clampedRow };
    }

    if (focus.col < lineEnd) {
      return { col: focus.col + 1, row: clampedRow };
    }

    if (clampedRow < maxRow) {
      return { col: 0, row: clampedRow + 1 };
    }

    return { col: lineEnd, row: clampedRow };
  }

  if (key === 'ArrowUp') {
    if (clampedRow === 0) {
      return { col: 0, row: 0 };
    }

    const previousRow = clampedRow - 1;
    return { col: Math.min(focus.col, findLineEndCol(reader.getLineText(previousRow))), row: previousRow };
  }

  if (key === 'ArrowDown') {
    if (clampedRow >= maxRow) {
      return { col: lineEnd, row: clampedRow };
    }

    const nextRow = clampedRow + 1;
    return { col: Math.min(focus.col, findLineEndCol(reader.getLineText(nextRow))), row: nextRow };
  }

  if (key === 'Home') {
    return { col: findLineStartCol(lineText, focus.col), row: clampedRow };
  }

  return { col: lineEnd, row: clampedRow };
}

export function computeSelectionRange(selection: KeyboardSelection, cols: number): SelectionRange | undefined {
  const anchorOffset = selection.anchor.row * cols + selection.anchor.col;
  const focusOffset = selection.focus.row * cols + selection.focus.col;
  if (anchorOffset === focusOffset) {
    return undefined;
  }

  const start = anchorOffset < focusOffset ? selection.anchor : selection.focus;
  return { column: start.col, row: start.row, length: Math.abs(focusOffset - anchorOffset) };
}

export function buildSingleLineDeleteSequence(selection: KeyboardSelection): string | undefined {
  if (selection.anchor.row !== selection.focus.row) {
    return undefined;
  }

  const delta = selection.focus.col - selection.anchor.col;
  if (delta === 0) {
    return undefined;
  }

  if (delta < 0) {
    return '\x7f'.repeat(-delta);
  }

  return `${'\x1b[C'.repeat(delta)}${'\x7f'.repeat(delta)}`;
}
