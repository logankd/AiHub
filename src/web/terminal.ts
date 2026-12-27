import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import {
  buildSingleLineDeleteSequence,
  computeSelectionRange,
  deleteWordBackwardSequence,
  isPrintableKey,
  isSelectionMoveKey,
  isWordDeleteBackwardShortcut,
  type KeyboardSelection,
  moveSelectionFocus,
} from './terminalKeys.ts';
import { createTerminalLinkHandler, createTerminalLinkProvider } from './terminalLinks.ts';
import { attachTerminalTouchScroll, type TerminalTouchScrollController } from './terminalTouchScroll.ts';
// xterm's own CSS is imported by styles.css into the "vendor" cascade layer, so it sits under the app's components and views.

interface TerminalColours {
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
}

const openTerminals = new Set<Terminal>();
let isWatchingTheme = false;
const terminalFontFamily = "'JetBrains Mono', Consolas, monospace";
const terminalFontSize = 13;
// xterm measures the cell width once, from the font that is loaded at that moment. If the web font arrives
// later, the glyphs no longer match the measured cells and letters scatter across the line. So the terminal
// opens only after the font has loaded, or after this wait if the font cannot load (offline): then it measures
// the fallback font, which it keeps using.
const fontWaitMilliseconds = 3000;
// A drag or a layout change fires many size changes; only the last one in this window is sent to the pty.
const resizeDebounceMilliseconds = 80;
// Matches the server's mirror scrollback, so a snapshot's history fits.
const terminalScrollback = 5000;
// The server's first message: its mirror of the pty screen and scrollback, drawn at cols x rows.
const snapshotPrefix = '{"type":"snapshot"';

interface Snapshot {
  type: 'snapshot';
  cols: number;
  rows: number;
  data: string;
}

const fontReady: Promise<string> = Promise.race([
  document.fonts.load(`${terminalFontSize}px 'JetBrains Mono'`).then(fontFaces => (fontFaces.length > 0 ? 'loaded' : 'not found')),
  new Promise<string>(resolve => setTimeout(() => resolve('timed out'), fontWaitMilliseconds)),
]).catch(error => `failed: ${error}`);

function readTerminalTheme(): TerminalColours {
  const styles = getComputedStyle(document.documentElement);
  const readToken = (name: string) => {
    const value = styles.getPropertyValue(name).trim();
    if (value === '') {
      console.warn(`AiHub terminal: the token ${name} has no value, so xterm uses its own default for it`);
    }

    return value;
  };
  return {
    background: readToken('--terminal-bg'),
    foreground: readToken('--terminal-fg'),
    cursor: readToken('--terminal-cursor'),
    selectionBackground: readToken('--terminal-selection'),
  };
}

function applyThemeToOpenTerminals(reason: string): void {
  const theme = readTerminalTheme();
  for (const liveTerminal of openTerminals) {
    liveTerminal.options.theme = theme;
  }

  console.debug('AiHub terminal: theme applied', { reason, background: theme.background, foreground: theme.foreground, terminalCount: openTerminals.size });
}

function watchThemeChanges(): void {
  if (isWatchingTheme) {
    return;
  }

  isWatchingTheme = true;
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyThemeToOpenTerminals('os color scheme changed'));
  new MutationObserver(() => applyThemeToOpenTerminals('data-theme changed')).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}

function copySelection(terminal: Terminal): void {
  const selectedText = terminal.getSelection();
  navigator.clipboard.writeText(selectedText)
    .then(() => terminal.clearSelection())
    .catch(error => console.warn('AiHub terminal: clipboard write failed', error));
}

export type TerminalChatTool = 'claude' | 'agy';

// What Shift+Enter sends to each chat tool, so it adds a line to the prompt instead of submitting it. xterm
// sends a plain \r for Shift+Enter, which both tools read as submit.
// claude: Alt+Enter (\x1b\r) inserts a newline in the Claude Code prompt.
// agy: its prompt hint reads "shift/alt+enter" for "Insert newline"; Shift+Enter needs the Kitty keyboard
// protocol, which xterm does not speak here, so Alt+Enter (\x1b\r) is the legacy key that reaches it.
const newlineSequenceByTool: Record<TerminalChatTool, string> = {
  claude: '\x1b\r',
  agy: '\x1b\r',
};

function describeSequence(sequence: string | undefined): string {
  if (sequence === undefined) {
    return 'none (plain Enter)';
  }

  return JSON.stringify(sequence);
}

// chatTool is undefined for plain shells and run-story card terminals: Shift+Enter then stays xterm's default.
export function openTerminal(container: HTMLElement, pid: number, chatTool: TerminalChatTool | undefined): () => void {
  watchThemeChanges();
  const newlineSequence = chatTool === undefined ? undefined : newlineSequenceByTool[chatTool];
  console.debug('AiHub terminal: shift+enter newline sequence chosen', { pid, chatTool: chatTool ?? 'none', newlineSequence: describeSequence(newlineSequence) });
  const terminal = new Terminal({
    fontFamily: terminalFontFamily,
    fontSize: terminalFontSize,
    lineHeight: 1.2,
    scrollback: terminalScrollback,
    theme: readTerminalTheme(),
    linkHandler: createTerminalLinkHandler(),
  });
  terminal.registerLinkProvider(createTerminalLinkProvider(terminal));
  openTerminals.add(terminal);
  const fitElement = document.createElement('div');
  fitElement.className = 'terminal-fit';
  container.append(fitElement);
  const fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);

  let isOpened = false;
  let isDisposed = false;
  let isFirstMessage = true;
  let sentCols = 0;
  let sentRows = 0;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  let keyboardSelection: KeyboardSelection | undefined;
  let touchScroll: TerminalTouchScrollController | undefined;

  function sendInput(data: string): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'input', data }));
    }
  }

  function clearKeyboardSelection(): void {
    keyboardSelection = undefined;
    terminal.clearSelection();
  }

  const socketScheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${socketScheme}//${location.host}/pty?pid=${pid}`);

  function sendResize(cols: number, rows: number, reason: string): void {
    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }

    socket.send(JSON.stringify({ type: 'resize', cols, rows }));
    console.debug('AiHub terminal: resize sent', { pid, cols, rows, reason });
  }

  function sendSize(reason: string): void {
    // A hidden container (another view is open) has no size; fitting it would shrink the pty to the minimum.
    if (!isOpened || isDisposed || fitElement.offsetWidth === 0 || fitElement.offsetHeight === 0) {
      return;
    }

    fitAddon.fit();
    if (terminal.cols === sentCols && terminal.rows === sentRows) {
      return;
    }

    sentCols = terminal.cols;
    sentRows = terminal.rows;
    sendResize(sentCols, sentRows, reason);
  }

  function scheduleSize(reason: string): void {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => sendSize(reason), resizeDebounceMilliseconds);
  }

  // The snapshot is written at the size it was drawn at, then the terminal refits to its container; xterm
  // reflows it, and the pty and the server mirror get the same new size.
  function writeSnapshot(snapshot: Snapshot): void {
    console.debug('AiHub terminal: snapshot received', { pid, cols: snapshot.cols, rows: snapshot.rows, characters: snapshot.data.length, viewCols: terminal.cols, viewRows: terminal.rows });
    terminal.resize(snapshot.cols, snapshot.rows);
    terminal.write(snapshot.data, () => sendSize('snapshot written'));
  }

  socket.addEventListener('open', () => {
    sentCols = 0;
    sentRows = 0;
    sendSize('socket open');
  });
  socket.addEventListener('message', messageEvent => {
    const data: string = messageEvent.data;
    if (isFirstMessage) {
      isFirstMessage = false;
      if (data.startsWith(snapshotPrefix)) {
        writeSnapshot(JSON.parse(data) as Snapshot);
        return;
      }

      // A server from before the mirror sends raw replay first.
      console.debug('AiHub terminal: first message is raw output, not a snapshot', { pid, characters: data.length });
    }

    terminal.write(data);
  });
  terminal.onData(data => {
    sendInput(data);
  });
  terminal.attachCustomKeyEventHandler(keyboardEvent => {
    const isKeyDown = keyboardEvent.type === 'keydown';
    const key = keyboardEvent.key.toLowerCase();

    if (keyboardEvent.ctrlKey && keyboardEvent.shiftKey && !keyboardEvent.altKey && keyboardEvent.code === 'KeyK') {
      if (isKeyDown) {
        keyboardEvent.preventDefault();
        console.debug('AiHub terminal: palette chord', { pid });
        void import('./palette.ts').then(module => module.openPalette()).catch(error => console.warn('AiHub terminal: palette failed to load', error));
      }

      return false;
    }

    // Ctrl+C copies when text is selected; with no selection it stays an interrupt.
    const isCopyShortcut = keyboardEvent.ctrlKey && !keyboardEvent.altKey && key === 'c';
    if (isCopyShortcut && terminal.hasSelection()) {
      if (isKeyDown) {
        keyboardSelection = undefined;
        copySelection(terminal);
      }

      return false;
    }

    // Ctrl+X copies the selection and, for a single-line keyboard selection, deletes it from the prompt.
    const isCutShortcut = keyboardEvent.ctrlKey && !keyboardEvent.altKey && !keyboardEvent.shiftKey && !keyboardEvent.metaKey && key === 'x';
    if (isCutShortcut && terminal.hasSelection()) {
      if (isKeyDown) {
        const deleteSequence = keyboardSelection === undefined ? undefined : buildSingleLineDeleteSequence(keyboardSelection);
        keyboardSelection = undefined;
        copySelection(terminal);
        if (deleteSequence !== undefined) {
          sendInput(deleteSequence);
        }
      }

      return false;
    }

    // Ctrl+V: let the browser fire its native paste event, which xterm turns into input.
    const isPasteShortcut = keyboardEvent.ctrlKey && !keyboardEvent.altKey && key === 'v';
    if (isPasteShortcut) {
      if (isKeyDown && keyboardSelection !== undefined) {
        const deleteSequence = buildSingleLineDeleteSequence(keyboardSelection);
        clearKeyboardSelection();
        if (deleteSequence !== undefined) {
          sendInput(deleteSequence);
        }
      }

      return false;
    }

    // Shift+Arrow / Shift+Home / Shift+End / Ctrl+Shift+Arrow: select text from the cursor like a search bar.
    if (isSelectionMoveKey(keyboardEvent)) {
      if (isKeyDown) {
        keyboardEvent.preventDefault();
        const buffer = terminal.buffer.active;
        const cursor = { col: buffer.cursorX, row: buffer.baseY + buffer.cursorY };
        const current = keyboardSelection ?? { anchor: cursor, focus: cursor };
        const nextFocus = moveSelectionFocus(current.focus, keyboardEvent.key, keyboardEvent.ctrlKey, {
          cols: terminal.cols,
          lineCount: buffer.length,
          getLineText: row => buffer.getLine(row)?.translateToString(false) ?? '',
        });
        const nextSelection: KeyboardSelection = { anchor: current.anchor, focus: nextFocus };
        const range = computeSelectionRange(nextSelection, terminal.cols);
        if (range === undefined) {
          clearKeyboardSelection();
        } else {
          keyboardSelection = nextSelection;
          terminal.select(range.column, range.row, range.length);
        }
      }

      return false;
    }

    // Ctrl+Backspace deletes the previous word (xterm defaults to \x08, which only deletes one character).
    if (isWordDeleteBackwardShortcut(keyboardEvent)) {
      if (isKeyDown) {
        keyboardEvent.preventDefault();
        if (keyboardSelection !== undefined && terminal.hasSelection()) {
          const deleteSequence = buildSingleLineDeleteSequence(keyboardSelection);
          clearKeyboardSelection();
          if (deleteSequence !== undefined) {
            sendInput(deleteSequence);
            return false;
          }
        }

        sendInput(deleteWordBackwardSequence);
      }

      return false;
    }

    // Backspace / Delete deletes an active single-line keyboard selection.
    if ((keyboardEvent.key === 'Backspace' || keyboardEvent.key === 'Delete') && !keyboardEvent.ctrlKey && !keyboardEvent.altKey && !keyboardEvent.metaKey && keyboardSelection !== undefined && terminal.hasSelection()) {
      if (isKeyDown) {
        const deleteSequence = buildSingleLineDeleteSequence(keyboardSelection);
        clearKeyboardSelection();
        if (deleteSequence !== undefined) {
          keyboardEvent.preventDefault();
          sendInput(deleteSequence);
          return false;
        }
      } else {
        return false;
      }
    }

    if (keyboardEvent.key === 'Escape' && keyboardSelection !== undefined && terminal.hasSelection()) {
      if (isKeyDown) {
        keyboardEvent.preventDefault();
        clearKeyboardSelection();
      }

      return false;
    }

    if (keyboardSelection !== undefined && isKeyDown) {
      if (isPrintableKey(keyboardEvent) && terminal.hasSelection()) {
        const deleteSequence = buildSingleLineDeleteSequence(keyboardSelection);
        clearKeyboardSelection();
        if (deleteSequence !== undefined) {
          sendInput(deleteSequence);
        }
      } else if (keyboardEvent.key !== 'Shift' && keyboardEvent.key !== 'Control' && keyboardEvent.key !== 'Alt' && keyboardEvent.key !== 'Meta') {
        clearKeyboardSelection();
      }
    }

    if (newlineSequence !== undefined && keyboardEvent.key === 'Enter' && keyboardEvent.shiftKey) {
      if (isKeyDown) {
        sendInput(newlineSequence);
      }

      return false;
    }

    return true;
  });

  container.addEventListener('mousedown', () => {
    keyboardSelection = undefined;
  });

  // Right-click copies the selection, or pastes when nothing is selected.
  container.addEventListener('contextmenu', mouseEvent => {
    mouseEvent.preventDefault();
    if (terminal.hasSelection()) {
      copySelection(terminal);
      return;
    }

    navigator.clipboard.readText()
      .then(clipboardText => terminal.paste(clipboardText))
      .catch(error => console.warn('AiHub terminal: clipboard read failed', error));
  });

  // Watches the container itself, so panel drags, a view coming back from hidden, fullscreen and scrollbars
  // all refit the terminal, not only window resizes.
  const resizeObserver = new ResizeObserver(() => scheduleSize('container resized'));
  const onFocus = () => scheduleSize('window focus');

  void fontReady.then(fontState => {
    if (isDisposed) {
      return;
    }

    console.debug('AiHub terminal: opening', { pid, fontState, fontFamily: terminalFontFamily });
    terminal.open(fitElement);
    isOpened = true;
    touchScroll = attachTerminalTouchScroll({
      terminal,
      touchTarget: fitElement,
      screenElement: fitElement,
    });
    resizeObserver.observe(fitElement);
    window.addEventListener('focus', onFocus);
    sendSize('opened');
    terminal.focus();
  });

  return () => {
    isDisposed = true;
    clearTimeout(resizeTimer);
    resizeObserver.disconnect();
    window.removeEventListener('focus', onFocus);
    socket.close();
    touchScroll?.dispose();
    openTerminals.delete(terminal);
    terminal.dispose();
  };
}
