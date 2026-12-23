import { Terminal } from '@xterm/xterm';
import { createElement } from '../shared/dom.ts';
import { createKeyRow } from './keyRow.ts';
import { getUnlockState, onUnlockChange, unlockWithPasskey } from './unlockClient.ts';

const terminalFontFamily = "'JetBrains Mono', Consolas, monospace";
const minimumFontSize = 11;
const maximumFontSize = 16;
const cellWidthRatio = 0.6;
const terminalScrollback = 5000;
const fontWaitMilliseconds = 3000;
const snapshotPrefix = '{"type":"snapshot"';
const openTerminals = new Set<Terminal>();
let isWatchingTheme = false;

interface Snapshot {
  type: 'snapshot';
  cols: number;
  rows: number;
  data: string;
}

function readTheme(): { background: string; foreground: string; cursor: string; selectionBackground: string } {
  const styles = getComputedStyle(document.documentElement);
  const readToken = (name: string) => {
    const value = styles.getPropertyValue(name).trim();
    if (value === '') {
      console.warn(`AiHub phone terminal: the token ${name} has no value, so xterm uses its own default for it`);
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
  const theme = readTheme();
  for (const liveTerminal of openTerminals) {
    liveTerminal.options.theme = theme;
  }

  console.debug('AiHub phone terminal: theme applied', { reason, background: theme.background, foreground: theme.foreground, terminalCount: openTerminals.size });
}

function watchThemeChanges(): void {
  if (isWatchingTheme) {
    return;
  }

  isWatchingTheme = true;
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyThemeToOpenTerminals('os color scheme changed'));
  new MutationObserver(() => applyThemeToOpenTerminals('data-theme changed')).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}

function waitForFont(): Promise<string> {
  return Promise.race([
    document.fonts.load("13px 'JetBrains Mono'").then(fontFaces => (fontFaces.length > 0 ? 'loaded' : 'not found')),
    new Promise<string>(resolve => setTimeout(() => resolve('timed out'), fontWaitMilliseconds)),
  ]).catch(error => `failed: ${String(error)}`);
}

export function openPhoneTerminal(panelElement: HTMLElement, pid: number): () => void {
  watchThemeChanges();
  const bannerElement = createElement('div', 'phone-terminal-banner');
  const bannerText = createElement('span', 'phone-terminal-banner-text', 'Read-only. Unlock to type.');
  const unlockButton = createElement('button', 'phone-terminal-unlock pill-button is-primary', 'Unlock') as HTMLButtonElement;
  unlockButton.type = 'button';
  bannerElement.append(bannerText, unlockButton);
  const scrollElement = createElement('div', 'phone-terminal-scroll');
  const screenElement = createElement('div', 'phone-terminal-screen');
  scrollElement.append(screenElement);
  const keyRow = createKeyRow(sendInput);
  panelElement.append(bannerElement, scrollElement, keyRow.element);

  const terminal = new Terminal({
    fontFamily: terminalFontFamily,
    fontSize: maximumFontSize - 3,
    lineHeight: 1.2,
    scrollback: terminalScrollback,
    theme: readTheme(),
    disableStdin: !getUnlockState().isUnlocked,
  });
  openTerminals.add(terminal);
  let socket: WebSocket | undefined;
  let isDisposed = false;
  let isOpened = false;
  let isFirstMessage = true;

  function sendInput(data: string): void {
    if (!getUnlockState().isUnlocked || socket === undefined || socket.readyState !== WebSocket.OPEN) {
      return;
    }

    socket.send(JSON.stringify({ type: 'input', data }));
  }

  function fitFont(cols: number): void {
    const availableWidth = scrollElement.clientWidth;
    const fittedSize = Math.floor(availableWidth / (cols * cellWidthRatio));
    const fontSize = Math.max(minimumFontSize, Math.min(maximumFontSize, fittedSize));
    terminal.options.fontSize = fontSize;
    console.debug('AiHub phone terminal: font fitted', { pid, cols, availableWidth, fittedSize, fontSize, scrollsSideways: fittedSize < minimumFontSize, meaning: 'the font is sized so all columns of the pty fit; below 11 px the screen scrolls sideways instead' });
  }

  function applyUnlockState(): void {
    const isUnlocked = getUnlockState().isUnlocked;
    terminal.options.disableStdin = !isUnlocked;
    bannerElement.hidden = isUnlocked;
    keyRow.element.hidden = !isUnlocked;
    panelElement.dataset.unlocked = isUnlocked ? '1' : '0';
  }

  function connect(): void {
    isFirstMessage = true;
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const nextSocket = new WebSocket(`${scheme}//${location.host}/pty?pid=${pid}`);
    socket = nextSocket;
    nextSocket.addEventListener('message', messageEvent => {
      const data: string = messageEvent.data;
      if (isFirstMessage) {
        isFirstMessage = false;
        if (data.startsWith(snapshotPrefix)) {
          const snapshot = JSON.parse(data) as Snapshot;
          terminal.reset();
          terminal.resize(snapshot.cols, snapshot.rows);
          fitFont(snapshot.cols);
          terminal.write(snapshot.data);
          return;
        }
      }

      terminal.write(data);
    });
    nextSocket.addEventListener('close', () => {
      console.info('AiHub phone terminal: the connection closed', { pid, isDisposed, meaning: 'the terminal reconnects when the page becomes visible again' });
    });
  }

  function reconnectWhenVisible(): void {
    if (document.hidden || isDisposed) {
      return;
    }

    if (socket === undefined || socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
      console.info('AiHub phone terminal: reconnecting after the page became visible', { pid });
      connect();
    }
  }

  unlockButton.addEventListener('click', () => {
    unlockButton.disabled = true;
    bannerText.textContent = 'Waiting for the passkey...';
    void unlockWithPasskey().then(message => {
      unlockButton.disabled = false;
      bannerText.textContent = message === '' ? 'Read-only. Unlock to type.' : message;
    });
  });
  terminal.onData(data => sendInput(keyRow.applyCtrl(data)));
  const stopListening = onUnlockChange(applyUnlockState);
  applyUnlockState();
  document.addEventListener('visibilitychange', reconnectWhenVisible);
  void waitForFont().then(fontState => {
    if (isDisposed) {
      return;
    }

    console.debug('AiHub phone terminal: opening', { pid, fontState, noAutofocus: 'the keyboard must not pop up on open', neverSendsResize: 'the phone never changes the size of the pty' });
    terminal.open(screenElement);
    isOpened = true;
    fitFont(terminal.cols);
    connect();
  });

  return () => {
    isDisposed = true;
    stopListening();
    document.removeEventListener('visibilitychange', reconnectWhenVisible);
    socket?.close();
    openTerminals.delete(terminal);
    if (isOpened) {
      terminal.dispose();
    }

    panelElement.replaceChildren();
  };
}
