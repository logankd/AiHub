import { showCustom } from './shared/dialog.ts';
import { createElement } from './shared/dom.ts';

interface KeyHelpRow {
  keys: string;
  action: string;
  where: string;
}

const openingKeyWindowMilliseconds = 400;

export const keyHelpRows: KeyHelpRow[] = [
  { keys: 'Ctrl+K', action: 'Open the command palette', where: 'Everywhere' },
  { keys: 'Ctrl+Shift+K', action: 'Open the command palette, also from the terminal', where: 'Everywhere' },
  { keys: '?', action: 'Show this list of keys', where: 'Everywhere' },
  { keys: 'j / k', action: 'Move down / up in the list', where: 'Every list' },
  { keys: 'Enter', action: 'Open the selected row', where: 'Every list' },
  { keys: 'e', action: 'Mark the row done (archive in Inbox)', where: 'Needs, Inbox, Slack, Tasks' },
  { keys: 'h', action: 'Snooze the row', where: 'Needs, Inbox, Slack, Tasks' },
  { keys: 'a', action: 'Approve the request', where: 'Needs and Agents, on a request' },
  { keys: 'x', action: 'Refuse the request', where: 'Needs and Agents, on a request' },
  { keys: 'Space', action: 'Peek at the row', where: 'Needs, Inbox, Slack, Tasks, Agents requests' },
  { keys: '1-9', action: 'Pick the numbered option', where: 'Inside the peek' },
  { keys: 'a', action: 'Approve', where: 'Inside the peek' },
  { keys: 'x', action: 'Refuse', where: 'Inside the peek' },
  { keys: 's', action: 'Switch the scope between once and this story', where: 'Inside the peek, on a request with a target' },
  { keys: 'Esc', action: 'Close the peek or this list', where: 'Inside the peek and dialogs' },
];

function matchesFilter(row: KeyHelpRow, filterText: string): boolean {
  const needle = filterText.trim().toLowerCase();
  return needle === '' || [row.keys, row.action, row.where].some(field => field.toLowerCase().includes(needle));
}

function renderRows(listElement: HTMLElement, filterText: string): void {
  const rowElements = keyHelpRows.filter(row => matchesFilter(row, filterText)).map(row => {
    const rowElement = createElement('div', 'key-help-row');
    rowElement.append(createElement('kbd', 'key-help-keys', row.keys), createElement('span', 'key-help-action', row.action), createElement('span', 'key-help-where', row.where));
    return rowElement;
  });
  listElement.replaceChildren(...(rowElements.length === 0 ? [createElement('div', 'key-help-empty', 'No key matches')] : rowElements));
}

export function openKeyHelp(): Promise<void> {
  return showCustom<void>(dialogElement => {
    dialogElement.classList.add('key-help-dialog');
    const filterInput = document.createElement('input');
    filterInput.type = 'search';
    filterInput.className = 'key-help-filter';
    filterInput.placeholder = 'Filter keys';
    filterInput.setAttribute('aria-label', 'Filter keys');
    const listElement = createElement('div', 'key-help-list');
    renderRows(listElement, '');
    let isOpeningKeyHeld = true;
    const releaseOpeningKey = (): void => {
      isOpeningKeyHeld = false;
      document.removeEventListener('keyup', releaseOpeningKey);
    };
    document.addEventListener('keyup', releaseOpeningKey);
    window.setTimeout(releaseOpeningKey, openingKeyWindowMilliseconds);
    filterInput.addEventListener('beforeinput', inputEvent => {
      if (isOpeningKeyHeld && inputEvent.data === '?') {
        inputEvent.preventDefault();
      }
    });
    filterInput.addEventListener('input', () => {
      if (isOpeningKeyHeld && filterInput.value === '?') {
        filterInput.value = '';
      }

      renderRows(listElement, filterInput.value);
    });
    dialogElement.addEventListener('keydown', keyEvent => {
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault();
        dialogElement.close();
      }
    });
    filterInput.value = '';
    dialogElement.append(createElement('div', 'dialog-title', 'Keys'), filterInput, listElement);
  }, undefined);
}
