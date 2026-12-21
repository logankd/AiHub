import { openKeyHelp } from './keyHelp.ts';
import { openPalette } from './palette.ts';
import { getActiveView } from './shell/router.ts';

const typingSelector = '.xterm, input, textarea, select, [contenteditable]';
const interactiveSelector = 'button, a, summary';

function isTypingTarget(element: Element | null): boolean {
  return (element?.closest(typingSelector) ?? null) !== null || document.querySelector('dialog[open]') !== null;
}

function handleKey(keyEvent: KeyboardEvent): void {
  if (isTypingTarget(document.activeElement) || isTypingTarget(keyEvent.target as Element | null)) {
    return;
  }

  if ((keyEvent.ctrlKey || keyEvent.metaKey) && keyEvent.key.toLowerCase() === 'k') {
    keyEvent.preventDefault();
    void openPalette();
    return;
  }

  if (keyEvent.ctrlKey || keyEvent.metaKey || keyEvent.altKey) {
    return;
  }

  const listKeys = getActiveView()?.listKeys;
  if (keyEvent.key === '?') {
    void openKeyHelp();
  } else if (keyEvent.key === 'j') {
    listKeys?.move(1);
  } else if (keyEvent.key === 'k') {
    listKeys?.move(-1);
  } else if (keyEvent.key === 'Enter' && (document.activeElement ?? document.body).closest(interactiveSelector) === null) {
    listKeys?.open();
  } else if (keyEvent.key === 'e') {
    (listKeys?.done ?? listKeys?.archive)?.();
  } else if (keyEvent.key === 'h') {
    listKeys?.snooze?.();
  } else if (keyEvent.key === 'a') {
    listKeys?.approve?.();
  } else if (keyEvent.key === 'x') {
    listKeys?.refuse?.();
  } else if (keyEvent.key === ' ' && listKeys?.peek !== undefined && (document.activeElement ?? document.body).closest(interactiveSelector) === null) {
    keyEvent.preventDefault();
    listKeys.peek();
  }
}

export function installKeys(): void {
  document.addEventListener('keydown', handleKey);
}
