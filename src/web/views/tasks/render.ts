import { createElement } from '../../shared/dom.ts';
import type { MergedTask } from '../../shared/hubApi.ts';
import { toSafeUrl } from '../inbox/render.ts';
import { makeStory } from '../hubActions.ts';
import type { TaskSourceChip, TaskStateChip } from './rows.ts';

export interface TasksToolbar {
  element: HTMLElement;
  textInput: HTMLInputElement;
  dueInput: HTMLInputElement;
  addButton: HTMLButtonElement;
  stateButtons: Map<TaskStateChip, HTMLButtonElement>;
  sourceButtons: Map<TaskSourceChip | 'all', HTMLButtonElement>;
  statusElement: HTMLElement;
}

interface ToolbarHandlers {
  onAdd(text: string, due: string | undefined): void;
  onState(stateChip: TaskStateChip): void;
  onSource(sourceChip: TaskSourceChip | undefined): void;
}

interface TaskHandlers {
  onPatch(task: MergedTask, body: object): void;
  onSnooze(task: MergedTask): void;
}

interface TaskLink {
  href: string;
  isInternal: boolean;
}

const stateChips: { chip: TaskStateChip; label: string }[] = [
  { chip: 'open', label: 'Open' },
  { chip: 'snoozed', label: 'Snoozed' },
  { chip: 'done', label: 'Done' },
  { chip: 'all', label: 'All' },
];
const sourceChips: { chip: TaskSourceChip | 'all'; label: string }[] = [
  { chip: 'all', label: 'All' },
  { chip: 'mail', label: 'Mail' },
  { chip: 'slack', label: 'Slack' },
  { chip: 'meeting', label: 'Meetings' },
  { chip: 'manual', label: 'Manual' },
  { chip: 'agents', label: 'Agents' },
];
const internalLinkPrefix = '#/';
const internalLinkSources: MergedTask['sourceLabel'][] = ['agents', 'meeting'];
const maximumTextCharacters = 300;

export function toTaskLink(task: MergedTask): TaskLink | undefined {
  if (task.link === null) {
    return undefined;
  }

  if (task.link.url.startsWith(internalLinkPrefix) && internalLinkSources.includes(task.sourceLabel)) {
    return { href: task.link.url, isInternal: true };
  }

  const safeUrl = toSafeUrl(task.link.url);
  return safeUrl === undefined ? undefined : { href: safeUrl, isInternal: false };
}

function createButton(className: string, label: string, onClick: () => void): HTMLButtonElement {
  const button = createElement('button', className, label) as HTMLButtonElement;
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

export function createToolbar(handlers: ToolbarHandlers): TasksToolbar {
  const element = createElement('div', 'tasks-toolbar');
  const textInput = createElement('input', 'tasks-add-text') as HTMLInputElement;
  textInput.type = 'text';
  textInput.placeholder = 'New task';
  textInput.maxLength = maximumTextCharacters;
  const dueInput = createElement('input', 'tasks-add-due') as HTMLInputElement;
  dueInput.type = 'date';
  const addButton = createButton('tasks-add-button pill-button is-primary', 'Add', () => {
    const text = textInput.value.trim();
    if (text !== '') {
      handlers.onAdd(text, dueInput.value === '' ? undefined : dueInput.value);
    }
  });
  textInput.addEventListener('keydown', keyEvent => {
    if (keyEvent.key === 'Enter') {
      addButton.click();
    }
  });
  const addBox = createElement('div', 'tasks-add');
  addBox.append(textInput, dueInput, addButton);
  const chipRow = createElement('div', 'tasks-chips');
  const stateButtons = new Map<TaskStateChip, HTMLButtonElement>();
  const sourceButtons = new Map<TaskSourceChip | 'all', HTMLButtonElement>();
  for (const { chip, label } of stateChips) {
    const chipButton = createButton('inbox-chip', label, () => handlers.onState(chip));
    stateButtons.set(chip, chipButton);
    chipRow.append(chipButton);
  }

  chipRow.append(createElement('span', 'inbox-separator'));
  for (const { chip, label } of sourceChips) {
    const chipButton = createButton('inbox-chip', label, () => handlers.onSource(chip === 'all' ? undefined : chip));
    sourceButtons.set(chip, chipButton);
    chipRow.append(chipButton);
  }

  const statusElement = createElement('span', 'inbox-status');
  chipRow.append(statusElement);
  element.append(addBox, chipRow);
  return { element, textInput, dueInput, addButton, stateButtons, sourceButtons, statusElement };
}

function createLinkElement(task: MergedTask): HTMLElement | undefined {
  if (task.link === null) {
    return undefined;
  }

  const taskLink = toTaskLink(task);
  if (taskLink === undefined) {
    return createElement('span', 'tasks-link-text', task.link.label);
  }

  const linkElement = createElement('a', 'tasks-link', task.link.label) as HTMLAnchorElement;
  linkElement.href = taskLink.href;
  if (!taskLink.isInternal) {
    linkElement.target = '_blank';
    linkElement.rel = 'noopener noreferrer';
  }

  return linkElement;
}

function createActions(task: MergedTask, handlers: TaskHandlers): HTMLElement {
  const actionsElement = createElement('div', 'inbox-actions');
  if (task.isReadOnly) {
    return actionsElement;
  }

  if (task.state !== 'done') {
    actionsElement.append(createButton('inbox-action pill-button', 'Done', () => handlers.onPatch(task, { state: 'done' })));
  }

  if (task.state === 'open') {
    actionsElement.append(createButton('inbox-action pill-button', 'Snooze', () => handlers.onSnooze(task)));
  }

  if (task.state !== 'open') {
    actionsElement.append(createButton('inbox-action pill-button', 'Reopen', () => handlers.onPatch(task, { state: 'open' })));
  }

  const statusElement = createElement('span', 'inbox-status');
  const storyButton = createButton('inbox-action pill-button', 'Make story', () => void makeStory({ source: 'task', externalId: task.id, title: task.text }, storyButton, statusElement));
  actionsElement.append(storyButton, statusElement);
  return actionsElement;
}

export function createTaskRow(task: MergedTask, isSelected: boolean, handlers: TaskHandlers): HTMLElement {
  const classNames = ['inbox-row', 'tasks-row'];
  if (isSelected) {
    classNames.push('is-selected');
  }

  if (task.state === 'done') {
    classNames.push('inbox-row-done');
  }

  const rowElement = createElement('div', classNames.join(' '));
  rowElement.dataset.rowKey = task.id;
  const headerElement = createElement('div', 'inbox-row-header');
  headerElement.append(
    createElement('span', 'inbox-kind', task.sourceLabel),
    createElement('span', 'tasks-text', task.text),
  );
  if (task.due !== null) {
    headerElement.append(createElement('span', 'inbox-time', `due ${task.due}`));
  }

  const linkElement = createLinkElement(task);
  if (linkElement !== undefined) {
    headerElement.append(linkElement);
  }

  rowElement.append(headerElement, createActions(task, handlers));
  return rowElement;
}
