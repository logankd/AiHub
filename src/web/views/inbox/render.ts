import { listHubLinks, patchHubLink } from '../../shared/hubApi.ts';
import type { HubItemRow, HubLinkRow, HubTaskRow } from '../../shared/hubApi.ts';
import { createElement } from '../../shared/dom.ts';
import { dedupeLinks } from '../../shared/linkDedup.ts';
import { draftReply, makeStory } from '../hubActions.ts';
import { createRowKey } from './rows.ts';
import type { InboxKindChip } from './rows.ts';

export type InboxStateChip = 'new' | 'snoozed' | 'done' | 'all';

export interface InboxToolbar {
  element: HTMLElement;
  stateButtons: Map<InboxStateChip, HTMLButtonElement>;
  kindButtons: Map<InboxKindChip, HTMLButtonElement>;
  refreshButton: HTMLButtonElement;
  statusElement: HTMLElement;
}

interface ToolbarHandlers {
  onState(stateChip: InboxStateChip): void;
  onKind(kindChip: InboxKindChip): void;
  onRefresh(): void;
}

export interface ItemHandlers {
  onPatch(row: HubItemRow, body: object): void;
  onSnooze(row: HubItemRow): void;
}

const stateChips: { chip: InboxStateChip; label: string }[] = [
  { chip: 'new', label: 'New' },
  { chip: 'snoozed', label: 'Snoozed' },
  { chip: 'done', label: 'Done' },
  { chip: 'all', label: 'All' },
];
const kindChips: { chip: InboxKindChip; label: string }[] = [
  { chip: 'ask', label: 'Ask' },
  { chip: 'meeting', label: 'Meeting' },
  { chip: 'tracker', label: 'Tracker' },
  { chip: 'fyi', label: 'FYI' },
  { chip: 'noise', label: 'Noise' },
];
const ruleOptionValue = '';
const linkReadMilliseconds = 3000;
const knownTitles = new Map<string, string>();
const linkReads = new Map<string, { readAt: number; reading: Promise<HubLinkRow[] | undefined> }>();

type LinkDecisionHandler = (links: HubLinkRow[], status: 'confirmed' | 'rejected') => void;
type ChipDecisionHandler = (status: 'confirmed' | 'rejected') => void;

function formatTime(timeText: string): string {
  return new Date(timeText).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' });
}

export function toSafeUrl(urlText: string | null): string | undefined {
  if (urlText === null) {
    return undefined;
  }

  try {
    const parsedUrl = new URL(urlText);
    return parsedUrl.protocol === 'https:' ? parsedUrl.href : undefined;
  } catch {
    return undefined;
  }
}

function createButton(className: string, label: string, onClick: () => void): HTMLButtonElement {
  const button = createElement('button', className, label) as HTMLButtonElement;
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

export function rememberLinkTitles(rows: HubItemRow[]): void {
  for (const row of rows) {
    knownTitles.set(row.externalId, row.title);
    knownTitles.set(`${row.source}|${row.externalId}`, row.title);
  }
}

// Recurring meetings share one title, so the start time tells occurrences apart.
function formatMeetingTime(time: string | null | undefined): string {
  if (time === undefined || time === null || Number.isNaN(Date.parse(time))) {
    return '';
  }

  return ` (${new Date(time).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })})`;
}

function describeLinkTarget(link: HubLinkRow): string {
  if (link.targetKind === 'meeting' || link.targetKind === 'item') {
    const title = link.targetTitle ?? knownTitles.get(link.targetId);
    if (title === undefined || title === null) {
      return link.targetKind === 'meeting' ? 'Unknown meeting' : link.targetId;
    }

    return link.targetKind === 'meeting' ? `Meeting: ${title}${formatMeetingTime(link.targetTime)}` : title;
  }

  return link.targetId;
}

function createConfirmedChip(link: HubLinkRow): HTMLElement {
  const label = describeLinkTarget(link);
  const safeUrl = link.targetKind === 'pr' ? toSafeUrl(link.targetId) : undefined;
  if (safeUrl === undefined) {
    return createElement('span', `link-chip link-chip-${link.targetKind}`, label);
  }

  const chipLink = createElement('a', `link-chip link-chip-${link.targetKind}`, label) as HTMLAnchorElement;
  chipLink.href = safeUrl;
  chipLink.target = '_blank';
  chipLink.rel = 'noopener noreferrer';
  return chipLink;
}

function createSuggestedChip(link: HubLinkRow, onDecide: ChipDecisionHandler): HTMLElement {
  const chipElement = createElement('span', `link-chip link-chip-suggested link-chip-${link.targetKind}`);
  chipElement.title = `Suggested link to ${link.targetKind} ${link.targetId}${link.rule === null ? '' : ` (rule: ${link.rule})`}`;
  chipElement.append(
    createElement('span', 'link-chip-label', `${describeLinkTarget(link)}?`),
    createButton('link-chip-button', 'Confirm', () => onDecide('confirmed')),
    createButton('link-chip-button', 'Reject', () => onDecide('rejected')),
  );
  return chipElement;
}

export function createLinkChips(links: HubLinkRow[], onDecide: LinkDecisionHandler): HTMLElement[] {
  const chipElements: HTMLElement[] = [];
  for (const { link, duplicates } of dedupeLinks(links)) {
    if (link.status === 'confirmed') {
      chipElements.push(createConfirmedChip(link));
    } else {
      chipElements.push(createSuggestedChip(link, status => onDecide([link, ...duplicates], status)));
    }
  }

  return chipElements;
}

function readSourceLinks(source: string): Promise<HubLinkRow[] | undefined> {
  const cached = linkReads.get(source);
  if (cached !== undefined && Date.now() - cached.readAt < linkReadMilliseconds) {
    return cached.reading;
  }

  const reading = listHubLinks(source);
  linkReads.set(source, { readAt: Date.now(), reading });
  return reading;
}

async function fillRowLinks(linksElement: HTMLElement, row: HubItemRow): Promise<void> {
  const links = await readSourceLinks(row.source);
  if (links === undefined) {
    return;
  }

  const ownLinks = links.filter(link => link.externalId === row.externalId);
  linksElement.replaceChildren(...createLinkChips(ownLinks, (group, status) => void decideRowLink(linksElement, row, group, status)));
}

async function decideRowLink(linksElement: HTMLElement, row: HubItemRow, group: HubLinkRow[], status: 'confirmed' | 'rejected'): Promise<void> {
  const responses = await Promise.all(group.map(link => patchHubLink(link, status)));
  if (responses.some(response => !response.ok)) {
    return;
  }

  linkReads.delete(row.source);
  await fillRowLinks(linksElement, row);
}

export function createToolbar(handlers: ToolbarHandlers): InboxToolbar {
  const element = createElement('div', 'inbox-toolbar');
  const stateButtons = new Map<InboxStateChip, HTMLButtonElement>();
  const kindButtons = new Map<InboxKindChip, HTMLButtonElement>();
  for (const { chip, label } of stateChips) {
    const chipButton = createButton('inbox-chip', label, () => handlers.onState(chip));
    stateButtons.set(chip, chipButton);
    element.append(chipButton);
  }

  element.append(createElement('span', 'inbox-separator'));
  for (const { chip, label } of kindChips) {
    const chipButton = createButton('inbox-chip', label, () => handlers.onKind(chip));
    kindButtons.set(chip, chipButton);
    element.append(chipButton);
  }

  const refreshButton = createButton('inbox-refresh pill-button', 'Refresh', handlers.onRefresh);
  const statusElement = createElement('span', 'inbox-status');
  element.append(refreshButton, statusElement);
  return { element, stateButtons, kindButtons, refreshButton, statusElement };
}

export function createItemActions(row: HubItemRow, handlers: ItemHandlers): HTMLElement {
  const actionsElement = createElement('div', 'inbox-actions');
  const kindSelect = createElement('select', 'inbox-kind-select') as HTMLSelectElement;
  for (const { chip, label } of kindChips) {
    const option = createElement('option', '', label) as HTMLOptionElement;
    option.value = chip;
    kindSelect.append(option);
  }

  const ruleOption = createElement('option', '', 'rule') as HTMLOptionElement;
  ruleOption.value = ruleOptionValue;
  kindSelect.append(ruleOption);
  kindSelect.value = row.kindOverride ?? ruleOptionValue;
  kindSelect.addEventListener('change', () => handlers.onPatch(row, { kindOverride: kindSelect.value === ruleOptionValue ? null : kindSelect.value }));
  actionsElement.append(kindSelect);
  if (row.state !== 'done') {
    actionsElement.append(createButton('inbox-action pill-button', 'Done', () => handlers.onPatch(row, { state: 'done' })));
  }

  if (row.state === 'new') {
    actionsElement.append(createButton('inbox-action pill-button', 'Snooze', () => handlers.onSnooze(row)));
  }

  if (row.state !== 'new') {
    actionsElement.append(createButton('inbox-action pill-button', 'Reopen', () => handlers.onPatch(row, { state: 'new' })));
  }

  const statusElement = createElement('span', 'inbox-status');
  const draftButton = createButton('inbox-action pill-button', 'Draft reply', () => void draftReply(row.source, row.externalId, draftButton, statusElement));
  const storyButton = createButton('inbox-action pill-button', 'Make story', () => void makeStory({ source: row.source, externalId: row.externalId, title: row.title }, storyButton, statusElement));
  actionsElement.append(draftButton, storyButton, statusElement);
  const safeUrl = toSafeUrl(row.url);
  if (safeUrl !== undefined) {
    const linkElement = createElement('a', 'inbox-open', 'Open in Gmail') as HTMLAnchorElement;
    linkElement.href = safeUrl;
    linkElement.target = '_blank';
    linkElement.rel = 'noopener noreferrer';
    actionsElement.append(linkElement);
  }

  return actionsElement;
}

export function createInboxRow(row: HubItemRow, asks: HubTaskRow[], isSelected: boolean, handlers: ItemHandlers): HTMLElement {
  const classNames = ['inbox-row'];
  if (isSelected) {
    classNames.push('is-selected');
  }

  if (row.state === 'done') {
    classNames.push('inbox-row-done');
  }

  const rowElement = createElement('div', classNames.join(' '));
  rowElement.dataset.rowKey = createRowKey(row);
  const headerElement = createElement('div', 'inbox-row-header');
  headerElement.append(
    createElement('span', 'inbox-sender', row.sender ?? 'Unknown'),
    createElement('span', 'inbox-subject', row.title),
    createElement('span', `inbox-kind inbox-kind-${row.shownKind}`, row.shownKind),
    createElement('span', 'inbox-time', formatTime(row.time)),
  );
  rowElement.append(headerElement);
  if (row.summary !== null) {
    rowElement.append(createElement('div', 'inbox-summary', row.summary));
    if (asks.length > 0) {
      const asksElement = createElement('ul', 'inbox-asks');
      for (const ask of asks) {
        asksElement.append(createElement('li', 'inbox-ask', ask.due === null ? ask.text : `${ask.text} (due ${ask.due})`));
      }

      rowElement.append(asksElement);
    }
  }

  rememberLinkTitles([row]);
  const linksElement = createElement('div', 'link-chips');
  void fillRowLinks(linksElement, row);
  rowElement.append(linksElement, createItemActions(row, handlers));
  return rowElement;
}
