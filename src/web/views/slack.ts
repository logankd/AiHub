import type { HubItemRow, HubLinkRow, HubRunRow } from '../../server/hubStore.ts';
import { fetchJsonIfAvailable, postJson, readErrorMessage } from '../shared/api.ts';
import { listHubLinks, patchHubLink } from '../shared/hubApi.ts';
import { showCustom } from '../shared/dialog.ts';
import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import { createSkeleton, createSkeletonClock } from '../shared/skeleton.ts';
import { findLastRefreshedAt, formatRefreshedAgo, readFlooredText, startAgoText } from '../shared/refreshedAgo.ts';
import { slackSourcePrefix } from '../shared/slackSource.ts';
import { peekSubject } from '../shared/triage.ts';
import type { View } from '../shared/types.ts';
import { createPollLoop } from '../shell/poller.ts';
import { createLinkChips, rememberLinkTitles, toSafeUrl } from './inbox/render.ts';
import { draftReply, makeStory } from './hubActions.ts';
import { moveCursor } from './inbox/rows.ts';
import { filterThreads, groupThreads, splitSlackText } from './slack/threads.ts';
import type { SlackChip, SlackThread } from './slack/threads.ts';

interface SlackConfig {
  hub?: {
    retentionDays: number;
    slack?: { workspaceAlias: string; userId: string };
  };
}

interface SlackSnapshot {
  rows: HubItemRow[];
  isListFull: boolean;
  runs: HubRunRow[];
  links: HubLinkRow[];
  retentionDays: number;
  userId: string;
}

interface SnoozeChoice {
  label: string;
  untilTime: string;
}

const restartText = 'Slack needs the restarted AiHub';
const unavailableText = 'Slack data is not available';
const patchRestartText = 'Done and Snooze need the restarted AiHub';
const clearedTextNote = 'Text cleared';
const noTextNote = 'No text from Slack (attachment, file or bot card). Open in Slack to see it.';
const pollIntervalMilliseconds = 15000;
const runPollIntervalMilliseconds = 2000;
const itemsLimit = 1000;
const visibleMessageCount = 3;
const millisecondsPerHour = 3600000;
const snoozeHour = 9;
const chips: { chip: SlackChip; label: string }[] = [
  { chip: 'all', label: 'All' },
  { chip: 'asks', label: 'Asks' },
  { chip: 'channels', label: 'Channels' },
  { chip: 'aihub', label: 'AiHub' },
];
const expandedThreadIds = new Set<string>();
const chipButtons = new Map<SlackChip, HTMLButtonElement>();
let contentElement: HTMLElement | undefined;
let refreshButton: HTMLButtonElement | undefined;
let statusElement: HTMLElement | undefined;
let fetchedElement: HTMLElement | undefined;
let partialElement: HTMLElement | undefined;
let lastRefreshedAt: string | undefined;
let stopAgoText: (() => void) | undefined;
const skeletonClock = createSkeletonClock('slack');
let currentSource: string | undefined;
let snapshot: SlackSnapshot | undefined;
let snapshotKey: string | undefined;
let activeChip: SlackChip = 'all';
let loadCounter = 0;
let selectedThreadId: string | undefined;
let isShown = false;

function toSafeSlackUrl(urlText: string | null): string | undefined {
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

function formatTime(timeText: string): string {
  return new Date(timeText).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' });
}

function buildSnoozeChoices(now: Date): SnoozeChoice[] {
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, snoozeHour);
  const daysUntilMonday = (8 - now.getDay()) % 7 || 7;
  const nextMonday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysUntilMonday, snoozeHour);
  return [
    { label: '1 hour', untilTime: new Date(now.getTime() + millisecondsPerHour).toISOString() },
    { label: 'Tomorrow 09:00', untilTime: tomorrow.toISOString() },
    { label: 'Next Monday 09:00', untilTime: nextMonday.toISOString() },
  ];
}

function askForSnoozeTime(): Promise<string | undefined> {
  return showCustom<string | undefined>((dialogElement, finish) => {
    dialogElement.append(createElement('div', 'dialog-title', 'Snooze until'));
    const choicesElement = createElement('div', 'dialog-actions');
    for (const choice of buildSnoozeChoices(new Date())) {
      const choiceButton = createElement('button', 'dialog-ok', choice.label) as HTMLButtonElement;
      choiceButton.type = 'button';
      choiceButton.addEventListener('click', () => finish(choice.untilTime));
      choicesElement.append(choiceButton);
    }

    const cancelButton = createElement('button', 'dialog-cancel', 'Cancel') as HTMLButtonElement;
    cancelButton.type = 'button';
    cancelButton.addEventListener('click', () => finish(undefined));
    choicesElement.append(cancelButton);
    dialogElement.append(choicesElement);
  }, undefined);
}

function showEmpty(text: string): void {
  snapshotKey = undefined;
  snapshot = undefined;
  contentElement?.replaceChildren(createEmptyState({ title: 'Slack', text }));
  skeletonClock.clear();
}

function createLabel(thread: SlackThread): string {
  if (thread.channelKind === 'channel' || thread.participantNames.length === 0) {
    return thread.channelLabel;
  }

  return `DM with ${thread.participantNames.join(', ')}`;
}

// Slack search gives an empty sender and text for some posts (webhook bots, file-only messages); the
// fetch fills them from the channel history when it can, and these fallbacks cover the ones it could not.
function readSenderText(message: HubItemRow): string {
  if (message.sender !== null && message.sender !== '') {
    return message.sender;
  }

  return message.details?.isBot === true ? 'Bot' : 'Unknown';
}

function readMessageText(message: HubItemRow): string {
  if (message.text === null) {
    return clearedTextNote;
  }

  if (message.text === '') {
    return noTextNote;
  }

  return splitSlackText(message.text).map(part => (part.kind === 'text' ? part.text : part.label)).join('');
}

function createTextNodes(message: HubItemRow): Array<Node | string> {
  if (message.text === null || message.text === '') {
    return [readMessageText(message)];
  }

  return splitSlackText(message.text).map(part => {
    if (part.kind === 'text') {
      return part.text;
    }

    const safeUrl = toSafeUrl(part.url);
    if (safeUrl === undefined) {
      return part.label;
    }

    const linkElement = createElement('a', 'slack-link', part.label) as HTMLAnchorElement;
    linkElement.href = safeUrl;
    linkElement.target = '_blank';
    linkElement.rel = 'noopener noreferrer';
    linkElement.title = part.url;
    return linkElement;
  });
}

function createMessage(message: HubItemRow): HTMLElement {
  const messageElement = createElement('div', message.state === 'done' ? 'slack-message slack-message-done' : 'slack-message');
  const headerElement = createElement('div', 'slack-message-header');
  headerElement.append(
    createElement('span', 'slack-sender', readSenderText(message)),
    createElement('span', 'slack-time', formatTime(message.time)),
  );
  const textElement = createElement('div', message.text === '' ? 'slack-text slack-text-empty' : 'slack-text');
  textElement.append(...createTextNodes(message));
  messageElement.append(headerElement, textElement);
  return messageElement;
}

async function updateThread(thread: SlackThread, body: { state: string; snoozeUntil?: string }): Promise<void> {
  if (statusElement === undefined) {
    return;
  }

  const address = `/api/hub/threads/${encodeURIComponent(thread.source)}/${encodeURIComponent(thread.threadId)}`;
  const response = await fetch(address, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, untilTime: thread.latestTime }),
  });
  if (!(response.headers.get('content-type') ?? '').includes('application/json')) {
    statusElement.textContent = patchRestartText;
    return;
  }

  if (!response.ok) {
    statusElement.textContent = `Update failed: ${await readErrorMessage(response)}`;
    return;
  }

  statusElement.textContent = '';
  await pollLoop.runNow();
}

async function snoozeThread(thread: SlackThread): Promise<void> {
  const snoozeUntil = await askForSnoozeTime();
  if (snoozeUntil !== undefined) {
    await updateThread(thread, { state: 'snoozed', snoozeUntil });
  }
}

function createActionButton(label: string, onClick: (button: HTMLButtonElement) => void): HTMLButtonElement {
  const actionButton = createElement('button', 'slack-action pill-button', label) as HTMLButtonElement;
  actionButton.type = 'button';
  actionButton.addEventListener('click', () => onClick(actionButton));
  return actionButton;
}

function createActions(thread: SlackThread): HTMLElement {
  const actionsElement = createElement('div', 'slack-actions');
  const newestMessage = thread.messages[thread.messages.length - 1];
  actionsElement.append(
    createActionButton('Done', () => void updateThread(thread, { state: 'done' })),
    createActionButton('Snooze', () => void snoozeThread(thread)),
    createActionButton('Draft reply', button => void draftReply(thread.source, newestMessage.externalId, button, statusElement)),
    createActionButton('Make story', button => void makeStory({ source: thread.source, externalId: newestMessage.externalId, title: createLabel(thread) }, button, statusElement)),
  );
  const safeUrl = toSafeSlackUrl(thread.url);
  if (safeUrl !== undefined) {
    const linkElement = createElement('a', 'slack-open', 'Open in Slack') as HTMLAnchorElement;
    linkElement.href = safeUrl;
    linkElement.target = '_blank';
    linkElement.rel = 'noopener noreferrer';
    actionsElement.append(linkElement);
  }

  return actionsElement;
}

function createThreadLinks(thread: SlackThread): HTMLElement {
  const linksElement = createElement('div', 'link-chips');
  const messageIds = new Set(thread.messages.map(message => message.externalId));
  const threadLinks = (snapshot?.links ?? []).filter(link => link.source === thread.source && messageIds.has(link.externalId));
  linksElement.append(...createLinkChips(threadLinks, (group, status) => void decideLink(group, status)));
  return linksElement;
}

async function decideLink(group: HubLinkRow[], status: 'confirmed' | 'rejected'): Promise<void> {
  const responses = await Promise.all(group.map(link => patchHubLink(link, status)));
  if (responses.some(response => !response.ok)) {
    return;
  }

  await pollLoop.runNow();
}

function createThreadCard(thread: SlackThread): HTMLElement {
  const cardElement = createElement('div', 'slack-thread');
  cardElement.dataset.threadId = thread.threadId;
  const headerElement = createElement('div', 'slack-thread-header');
  headerElement.append(
    createElement('span', 'slack-label', createLabel(thread)),
    createElement('span', 'slack-time', formatTime(thread.latestTime)),
  );
  cardElement.append(headerElement);

  const isExpanded = expandedThreadIds.has(thread.threadId);
  const hiddenCount = isExpanded ? 0 : Math.max(0, thread.messages.length - visibleMessageCount);
  if (hiddenCount > 0) {
    const moreButton = createElement('button', 'slack-more', `Show ${hiddenCount} earlier`) as HTMLButtonElement;
    moreButton.type = 'button';
    moreButton.addEventListener('click', () => {
      expandedThreadIds.add(thread.threadId);
      render();
    });
    cardElement.append(moreButton);
  }

  for (const message of thread.messages.slice(hiddenCount)) {
    cardElement.append(createMessage(message));
  }

  cardElement.append(createThreadLinks(thread), createActions(thread));
  return cardElement;
}

function render(): void {
  if (contentElement === undefined || snapshot === undefined) {
    return;
  }

  for (const [chip, chipButton] of chipButtons) {
    chipButton.classList.toggle('is-active', chip === activeChip);
  }

  const threads = filterThreads(groupThreads(snapshot.rows, { now: new Date(), retentionDays: snapshot.retentionDays, userId: snapshot.userId }), activeChip);
  const listElement = createElement('div', 'slack-list');
  if (snapshot.isListFull) {
    listElement.append(createElement('div', 'slack-note', 'Older messages not shown'));
  }

  if (threads.length === 0) {
    listElement.append(createEmptyState({ title: 'Slack', text: 'No threads in this view' }));
  }

  for (const thread of threads) {
    listElement.append(createThreadCard(thread));
  }

  contentElement.replaceChildren(listElement);
  skeletonClock.clear();
  applyThreadCursor();
}

function renderFetchedText(): void {
  if (fetchedElement === undefined || snapshot === undefined || currentSource === undefined) {
    return;
  }

  const source = currentSource;
  lastRefreshedAt = findLastRefreshedAt(snapshot.runs, [source]);
  const lastRun = snapshot.runs.find(run => run.endedAt === lastRefreshedAt && run.sources.includes(source));
  const isPartial = lastRun?.error?.some(failure => failure.source === source && failure.failure === 'truncated') === true;
  fetchedElement.textContent = formatRefreshedAgo(lastRefreshedAt, Date.now());
  if (partialElement !== undefined) {
    partialElement.textContent = isPartial ? ' (partial: more than 20 results in one search)' : '';
  }
}

async function load(): Promise<void> {
  loadCounter += 1;
  const currentLoad = loadCounter;
  const config = await fetchJsonIfAvailable<SlackConfig>('/api/config');
  if (currentLoad !== loadCounter) {
    return;
  }

  if (config === undefined) {
    showEmpty(unavailableText);
    return;
  }

  if (config.hub?.slack === undefined) {
    showEmpty(restartText);
    return;
  }

  const source = `${slackSourcePrefix}${config.hub.slack.workspaceAlias}`;
  const [items, askItems, runs, links] = await Promise.all([
    fetchJsonIfAvailable<HubItemRow[]>(`/api/hub/items?source=${encodeURIComponent(source)}&limit=${itemsLimit}`),
    fetchJsonIfAvailable<HubItemRow[]>(`/api/hub/items?source=${encodeURIComponent(source)}&state=new&kind=ask&limit=${itemsLimit}`),
    fetchJsonIfAvailable<HubRunRow[]>('/api/hub/runs?limit=50'),
    listHubLinks(source),
  ]);
  if (currentLoad !== loadCounter) {
    return;
  }

  if (items === undefined || askItems === undefined || runs === undefined) {
    showEmpty(unavailableText);
    return;
  }

  const newKey = JSON.stringify([source, config.hub.retentionDays, items, askItems, runs, links]);
  currentSource = source;
  if (newKey === snapshotKey) {
    return;
  }

  snapshotKey = newKey;
  rememberLinkTitles(items);
  snapshot = { rows: [...items, ...askItems], isListFull: items.length >= itemsLimit, runs, links: links ?? [], retentionDays: config.hub.retentionDays, userId: config.hub.slack.userId };
  renderFetchedText();
  render();
}

const pollLoop = createPollLoop(load, pollIntervalMilliseconds, ['hub']);

function waitForNextRunPoll(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, runPollIntervalMilliseconds));
}

async function waitForRunToEnd(): Promise<string> {
  while (isShown) {
    await waitForNextRunPoll();
    const runs = await fetchJsonIfAvailable<HubRunRow[]>('/api/hub/runs?limit=1');
    if (runs !== undefined && runs.length > 0 && runs[0].status !== 'running') {
      return runs[0].status;
    }
  }

  return 'hidden';
}

async function refresh(): Promise<void> {
  if (refreshButton === undefined || statusElement === undefined || currentSource === undefined) {
    return;
  }

  refreshButton.disabled = true;
  statusElement.textContent = 'Refreshing';
  const response = await postJson('/api/hub/refresh', { trigger: 'manual', sources: [currentSource] });
  if (!response.ok) {
    const message = await readErrorMessage(response);
    if (message.startsWith('Body sources')) {
      showEmpty(restartText);
      statusElement.textContent = '';
    } else {
      statusElement.textContent = `Refresh failed: ${message}`;
    }

    refreshButton.disabled = false;
    return;
  }

  const flooredText = await readFlooredText(response);
  if (flooredText !== undefined) {
    statusElement.textContent = flooredText;
    refreshButton.disabled = false;
    if (isShown) {
      await pollLoop.runNow();
    }

    return;
  }

  const runStatus = await waitForRunToEnd();
  statusElement.textContent = runStatus === 'success' || runStatus === 'hidden' ? '' : `Refresh ended as ${runStatus}`;
  refreshButton.disabled = false;
  if (isShown) {
    await pollLoop.runNow();
  }
}

function createToolbar(): HTMLElement {
  const toolbarElement = createElement('div', 'slack-toolbar');
  for (const { chip, label } of chips) {
    const chipButton = createElement('button', 'slack-chip', label) as HTMLButtonElement;
    chipButton.type = 'button';
    chipButton.addEventListener('click', () => {
      activeChip = chip;
      render();
    });
    chipButtons.set(chip, chipButton);
    toolbarElement.append(chipButton);
  }

  refreshButton = createElement('button', 'slack-refresh pill-button', 'Refresh') as HTMLButtonElement;
  refreshButton.type = 'button';
  refreshButton.addEventListener('click', () => void refresh());
  fetchedElement = createElement('span', 'slack-fetched');
  partialElement = createElement('span', 'slack-fetched');
  statusElement = createElement('span', 'slack-status');
  toolbarElement.append(refreshButton, fetchedElement, partialElement, statusElement);
  return toolbarElement;
}

function applyThreadCursor(): void {
  for (const cardElement of contentElement?.querySelectorAll<HTMLElement>('.slack-thread[data-thread-id]') ?? []) {
    cardElement.classList.toggle('is-selected', cardElement.dataset.threadId === selectedThreadId);
  }
}

function listVisibleThreads(): SlackThread[] {
  if (snapshot === undefined) {
    return [];
  }

  return filterThreads(groupThreads(snapshot.rows, { now: new Date(), retentionDays: snapshot.retentionDays, userId: snapshot.userId }), activeChip);
}

function findSelectedThread(): SlackThread | undefined {
  return listVisibleThreads().find(thread => thread.threadId === selectedThreadId);
}

function describeThread(thread: SlackThread): string {
  return thread.messages.map(message => `${readSenderText(message)}: ${readMessageText(message)}`).join('\n\n');
}

const slackListKeys: NonNullable<View['listKeys']> = {
  move(delta) {
    const nextId = moveCursor(listVisibleThreads().map(thread => thread.threadId), selectedThreadId, delta);
    if (nextId === undefined) {
      return;
    }

    selectedThreadId = nextId;
    applyThreadCursor();
    contentElement?.querySelector('.slack-thread.is-selected')?.scrollIntoView({ block: 'nearest' });
  },
  open() {
    const safeUrl = toSafeSlackUrl(findSelectedThread()?.url ?? null);
    if (safeUrl !== undefined) {
      window.open(safeUrl, '_blank', 'noopener,noreferrer');
    }
  },
  done() {
    const thread = findSelectedThread();
    if (thread !== undefined) {
      void updateThread(thread, { state: 'done' });
    }
  },
  snooze() {
    const thread = findSelectedThread();
    if (thread !== undefined) {
      void snoozeThread(thread);
    }
  },
  peek() {
    const thread = findSelectedThread();
    if (thread !== undefined) {
      peekSubject({ kind: 'thread', title: createLabel(thread), text: describeThread(thread), onDone: () => void pollLoop.runNow() });
    }
  },
};

export const slackView: View = {
  route: 'slack',
  mount(sectionElement) {
    contentElement = createElement('div', 'slack-content');
    contentElement.append(createSkeleton(5, 'slack'));
    sectionElement.append(createToolbar(), contentElement, createElement('div', 'view-mount'));
  },
  show() {
    skeletonClock.start();
    isShown = true;
    if (fetchedElement !== undefined) {
      stopAgoText = startAgoText(fetchedElement, () => lastRefreshedAt);
    }

    pollLoop.start();
  },
  hide() {
    isShown = false;
    loadCounter += 1;
    stopAgoText?.();
    stopAgoText = undefined;
    pollLoop.stop();
  },
  listKeys: slackListKeys,
};
