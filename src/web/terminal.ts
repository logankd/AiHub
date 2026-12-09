import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';

const terminalTheme = {
  background: '#161a22',
  foreground: '#e4e7ee',
  cursor: '#7d9bff',
  selectionBackground: '#2e3a5f',
};
const terminalFontFamily = "'JetBrains Mono', Consolas, monospace";
const terminalFontSize = 13;
// xterm measures the cell width once, from the font that is loaded at that moment. If the web font arrives
// later, the glyphs no longer match the measured cells and letters scatter across the line. So the terminal
// opens only after the font has loaded, or after this wait if the font cannot load (offline): then it measures
// the fallback font, which it keeps using.
const fontWaitMilliseconds = 3000;
// A drag or a layout change fires many size changes; only the last one in this window is sent to the pty.
const resizeDebounceMilliseconds = 80;
// After the replay, the pty is resized one column narrower and back, so the program redraws its screen at the
// real size instead of leaving the replayed output, which was drawn at an older size.
const redrawNudgeMilliseconds = 120;

const fontReady: Promise<string> = Promise.race([
  document.fonts.load(`${terminalFontSize}px 'JetBrains Mono'`).then(fontFaces => (fontFaces.length > 0 ? 'loaded' : 'not found')),
  new Promise<string>(resolve => setTimeout(() => resolve('timed out'), fontWaitMilliseconds)),
]).catch(error => `failed: ${error}`);

function copySelection(terminal: Terminal): void {
  const selectedText = terminal.getSelection();
  navigator.clipboard.writeText(selectedText)
    .then(() => terminal.clearSelection())
    .catch(error => console.warn('AiHub terminal: clipboard write failed', error));
}

export function openTerminal(container: HTMLElement, pid: number, isClaudeChat: boolean): () => void {
  const terminal = new Terminal({
    fontFamily: terminalFontFamily,
    fontSize: terminalFontSize,
    lineHeight: 1.2,
    theme: terminalTheme,
  });
  const fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);

  let isOpened = false;
  let isDisposed = false;
  let isRedrawNudged = false;
  let sentCols = 0;
  let sentRows = 0;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;

  const socket = new WebSocket(`ws://${location.host}/pty?pid=${pid}`);

  function sendResize(cols: number, rows: number, reason: string): void {
    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }

    socket.send(JSON.stringify({ type: 'resize', cols, rows }));
    console.debug('AiHub terminal: resize sent', { pid, cols, rows, reason });
  }

  function sendSize(reason: string): void {
    // A hidden container (another view is open) has no size; fitting it would shrink the pty to the minimum.
    if (!isOpened || isDisposed || container.offsetWidth === 0 || container.offsetHeight === 0) {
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

  function nudgeRedraw(): void {
    if (isRedrawNudged || isDisposed || sentCols < 2 || socket.readyState !== WebSocket.OPEN) {
      return;
    }

    isRedrawNudged = true;
    sendResize(sentCols - 1, sentRows, 'redraw nudge (narrow)');
    setTimeout(() => sendResize(sentCols, sentRows, 'redraw nudge (restore)'), redrawNudgeMilliseconds);
  }

  socket.addEventListener('open', () => {
    sentCols = 0;
    sentRows = 0;
    sendSize('socket open');
  });
  socket.addEventListener('message', messageEvent => {
    terminal.write(messageEvent.data);
    // The first message is the replay; the redraw comes after it so the program paints over it.
    if (isOpened && !isRedrawNudged) {
      setTimeout(nudgeRedraw, redrawNudgeMilliseconds);
    }
  });
  terminal.onData(data => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'input', data }));
    }
  });
  terminal.attachCustomKeyEventHandler(keyboardEvent => {
    const isKeyDown = keyboardEvent.type === 'keydown';
    const key = keyboardEvent.key.toLowerCase();

    // Ctrl+C copies when text is selected; with no selection it stays an interrupt.
    const isCopyShortcut = keyboardEvent.ctrlKey && !keyboardEvent.altKey && key === 'c';
    if (isCopyShortcut && terminal.hasSelection()) {
      if (isKeyDown) {
        copySelection(terminal);
      }

      return false;
    }

    // Ctrl+V: let the browser fire its native paste event, which xterm turns into input.
    const isPasteShortcut = keyboardEvent.ctrlKey && !keyboardEvent.altKey && key === 'v';
    if (isPasteShortcut) {
      return false;
    }

    if (isClaudeChat && keyboardEvent.key === 'Enter' && keyboardEvent.shiftKey) {
      if (isKeyDown && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'input', data: '\x1b\r' }));
      }

      return false;
    }

    return true;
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
    terminal.open(container);
    isOpened = true;
    resizeObserver.observe(container);
    window.addEventListener('focus', onFocus);
    sendSize('opened');
    terminal.focus();
    // A replay that arrived while the font was loading is already written; redraw over it at the real size.
    setTimeout(nudgeRedraw, redrawNudgeMilliseconds);
  });

  return () => {
    isDisposed = true;
    clearTimeout(resizeTimer);
    resizeObserver.disconnect();
    window.removeEventListener('focus', onFocus);
    socket.close();
    terminal.dispose();
  };
}
