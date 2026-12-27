import type { IBufferRange, ILink, ILinkHandler, ILinkProvider, Terminal } from '@xterm/xterm';

export interface LinkBufferLine {
  isWrapped: boolean;
  translateToString(trimRight?: boolean): string;
}

export interface LinkBuffer {
  length: number;
  getLine(y: number): LinkBufferLine | undefined;
}

export interface TextLinkMatch {
  url: string;
  startIndex: number;
  endIndex: number;
}

const urlPattern = /https?:\/\/[^\s"'<>`]+/gi;
const trailingPunctuation = new Set(['.', ',', ';', ':', '!', '?', ']', '}', '>']);

export function isLinkActivationClick(event: { ctrlKey: boolean; button: number }): boolean {
  return event.ctrlKey && event.button === 0;
}

export function isSafeHttpUrl(candidate: string): boolean {
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function trimTrailingPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const last = raw[end - 1];
    if (trailingPunctuation.has(last)) {
      end -= 1;
      continue;
    }

    if (last === ')') {
      const slice = raw.slice(0, end);
      let openCount = 0;
      let closeCount = 0;
      for (const ch of slice) {
        if (ch === '(') openCount += 1;
        else if (ch === ')') closeCount += 1;
      }

      if (closeCount > openCount) {
        end -= 1;
        continue;
      }
    }

    break;
  }

  return raw.slice(0, end);
}

export function findLinksInText(text: string): TextLinkMatch[] {
  const matches: TextLinkMatch[] = [];
  urlPattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = urlPattern.exec(text)) !== null) {
    const trimmed = trimTrailingPunctuation(match[0]);
    if (trimmed.length === 0 || !isSafeHttpUrl(trimmed)) {
      continue;
    }

    matches.push({
      url: trimmed,
      startIndex: match.index,
      endIndex: match.index + trimmed.length,
    });
  }

  return matches;
}

interface WrappedSegment {
  bufferRow: number;
  startOffset: number;
  text: string;
}

function collectWrappedLogicalLine(buffer: LinkBuffer, zeroBasedRow: number): WrappedSegment[] {
  let startRow = zeroBasedRow;
  while (startRow > 0 && buffer.getLine(startRow)?.isWrapped) {
    startRow -= 1;
  }

  let endRow = zeroBasedRow;
  while (endRow + 1 < buffer.length && buffer.getLine(endRow + 1)?.isWrapped) {
    endRow += 1;
  }

  const segments: WrappedSegment[] = [];
  let offset = 0;
  for (let row = startRow; row <= endRow; row += 1) {
    const line = buffer.getLine(row);
    if (line === undefined) {
      break;
    }

    const isLastRow = row === endRow;
    const text = line.translateToString(isLastRow);
    segments.push({ bufferRow: row, startOffset: offset, text });
    offset += text.length;
  }

  return segments;
}

function offsetToBufferPosition(segments: WrappedSegment[], offset: number): { x: number; y: number } {
  for (const segment of segments) {
    const segmentEnd = segment.startOffset + segment.text.length;
    if (offset < segmentEnd) {
      return {
        x: offset - segment.startOffset + 1,
        y: segment.bufferRow + 1,
      };
    }
  }

  const last = segments[segments.length - 1];
  return {
    x: Math.max(1, last.text.length),
    y: last.bufferRow + 1,
  };
}

export function provideTerminalLinks(
  buffer: LinkBuffer,
  bufferLineNumber: number,
  onActivate: (event: MouseEvent, url: string) => void,
): ILink[] {
  const zeroBasedRow = bufferLineNumber - 1;
  if (zeroBasedRow < 0 || zeroBasedRow >= buffer.length) {
    return [];
  }

  const segments = collectWrappedLogicalLine(buffer, zeroBasedRow);
  if (segments.length === 0) {
    return [];
  }

  const fullText = segments.map(segment => segment.text).join('');
  const matches = findLinksInText(fullText);
  return matches.map(match => {
    const range: IBufferRange = {
      start: offsetToBufferPosition(segments, match.startIndex),
      end: offsetToBufferPosition(segments, match.endIndex - 1),
    };
    return {
      range,
      text: match.url,
      decorations: { pointerCursor: true, underline: true },
      activate: (event: MouseEvent, text: string) => onActivate(event, text),
    };
  });
}

export function openTerminalLink(
  event: Pick<MouseEvent, 'ctrlKey' | 'button'>,
  text: string,
  openWindow: (url: string, target: string, features: string) => unknown = (url, target, features) => window.open(url, target, features),
): boolean {
  if (!isLinkActivationClick(event) || !isSafeHttpUrl(text)) {
    return false;
  }

  openWindow(text, '_blank', 'noopener,noreferrer');
  return true;
}

export function createTerminalLinkHandler(): ILinkHandler {
  return {
    activate(event: MouseEvent, text: string): void {
      openTerminalLink(event, text);
    },
  };
}

export function createTerminalLinkProvider(terminal: Terminal): ILinkProvider {
  return {
    provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void): void {
      const links = provideTerminalLinks(terminal.buffer.active, bufferLineNumber, (event, url) => {
        openTerminalLink(event, url);
      });
      callback(links.length > 0 ? links : undefined);
    },
  };
}
