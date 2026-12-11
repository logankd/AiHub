import { openPalette } from './palette.ts';
import { showAlert } from './shared/dialog.ts';
import { getActiveView } from './shell/router.ts';

const keyHelp = [
  { keys: 'Ctrl+K', action: 'Open the command palette' },
  { keys: '?', action: 'Show this list of keys' },
  { keys: 'j / k', action: 'Move down / up in the list' },
  { keys: 'Enter', action: 'Open the selected row' },
  { keys: 'e', action: 'Archive (Inbox)' },
  { keys: 's', action: 'Snooze (Inbox)' },
];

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
    void showAlert(keyHelp.map(help => `${help.keys.padEnd(8)}${help.action}`).join('\n'));
  } else if (keyEvent.key === 'j') {
    listKeys?.move(1);
  } else if (keyEvent.key === 'k') {
    listKeys?.move(-1);
  } else if (keyEvent.key === 'Enter' && (document.activeElement ?? document.body).closest(interactiveSelector) === null) {
    listKeys?.open();
  } else if (keyEvent.key === 'e') {
    listKeys?.archive?.();
  } else if (keyEvent.key === 's') {
    listKeys?.snooze?.();
  }
}

export function installKeys(): void {
  document.addEventListener('keydown', handleKey);
}
