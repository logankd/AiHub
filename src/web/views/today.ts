import { fetchJsonIfAvailable } from '../shared/api.ts';
import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import { createSkeleton, createSkeletonClock } from '../shared/skeleton.ts';
import type { ConfigView, View } from '../shared/types.ts';
import { readNotificationPermission, requestNotificationPermission } from '../notifications.ts';
import { createPollLoop } from '../shell/poller.ts';
import { createMorningPlan } from './todayPlan.ts';
import type { MorningPlan } from './todayPlan.ts';

interface TodaySummary {
  timeZone: string;
  nextMeeting: { isHubEnabled: boolean; meeting: { title: string; start: string; end: string | null; url: string | null } | null };
  openGates: { kind: string; story: string | null; sessionId: string; text: string }[];
  runningStories: { id: string; phase: string; slice: string; sessionId: string; costUsd: number | null }[];
  yesterdaySpend: { dayText: string; label: string; costUsd: number; agentCount: number };
  newAsks: TodayAskGroup[] | { items: unknown[]; note: string };
}

interface TodayAskGroup {
  source: string;
  count: number;
  items: { title: string; sender: string | null; time: string; url: string | null }[];
}

interface HubRunView {
  sources: string[];
  status: string;
  error: { source: string; failure: string }[] | null;
}

interface ChecklistRow {
  label: string;
  isDone: boolean;
  text: string;
  isCounted: boolean;
  fix?: HTMLElement;
}

const pollIntervalMilliseconds = 15000;
const fallbackText = 'Today needs the restarted AiHub';
const gatesNote = 'Includes chats that are waiting for you';

let slotsHostElement: HTMLElement | undefined;
let morningPlan: MorningPlan | undefined;
let isShown = false;
const skeletonClock = createSkeletonClock('today');

function createLink(label: string, hash: string): HTMLElement {
  const linkElement = createElement('a', 'today-link', label) as HTMLAnchorElement;
  linkElement.href = hash;
  return linkElement;
}

function describeConnectors(config: ConfigView | undefined, runs: HubRunView[]): { isDone: boolean; text: string } {
  if (config === undefined || !config.hub.isEnabled) {
    return { isDone: false, text: 'The hub is off' };
  }

  const finishedRuns = runs.filter(run => run.status !== 'running');
  const sources = [...new Set(finishedRuns.flatMap(run => run.sources))];
  if (sources.length === 0) {
    return { isDone: false, text: 'No connector has run yet' };
  }

  const failedSources = sources.filter(source => {
    const latestRun = finishedRuns.find(run => run.sources.includes(source))!;
    return latestRun.status === 'failed' || (latestRun.error ?? []).some(entry => entry.source === source);
  });
  return failedSources.length === 0 ? { isDone: true, text: `${sources.join(', ')}: last run succeeded` } : { isDone: false, text: `Last run failed for ${failedSources.join(', ')}` };
}

function buildChecklistRows(config: ConfigView | undefined, runs: HubRunView[]): ChecklistRow[] {
  const connectors = describeConnectors(config, runs);
  const notificationPermission = readNotificationPermission();
  const isNotificationGranted = notificationPermission === 'granted';
  const isNotificationSupported = notificationPermission !== 'unsupported';
  const enableButton = createElement('button', 'empty-state-fix', 'Enable notifications');
  enableButton.addEventListener('click', () => {
    void requestNotificationPermission().then(() => load());
  });
  const notificationText = isNotificationGranted ? 'Browser notifications are on' : isNotificationSupported ? `Browser permission is ${notificationPermission}` : 'Browser notifications are not supported here';
  return [
    { label: 'Connectors', isDone: connectors.isDone, text: connectors.text, isCounted: true, fix: connectors.isDone ? undefined : createLink('Open Settings', '#/settings') },
    { label: 'Notifications', isDone: isNotificationGranted, text: notificationText, isCounted: true, fix: isNotificationGranted || !isNotificationSupported ? undefined : enableButton },
    { label: 'Work hours', isDone: config?.hub.workHours !== undefined, text: config === undefined ? 'Not read yet' : `${config.hub.workHours.days.join(', ')} ${config.hub.workHours.start}-${config.hub.workHours.end}`, isCounted: true },
    { label: 'Profile', isDone: false, text: 'not available yet', isCounted: false },
  ];
}

function createChecklist(rows: ChecklistRow[]): HTMLElement | undefined {
  if (rows.filter(row => row.isCounted).every(row => row.isDone)) {
    return undefined;
  }

  const checklistElement = createElement('section', 'today-checklist');
  checklistElement.append(createElement('h3', 'today-slot-title', 'Get started'));
  for (const row of rows) {
    const rowElement = createElement('div', row.isDone ? 'today-checklist-row is-done' : 'today-checklist-row');
    rowElement.append(createElement('span', 'today-checklist-mark', row.isDone ? 'Done' : 'To do'), createElement('strong', 'today-checklist-label', row.label), createElement('span', 'today-row-text', row.text));
    if (row.fix !== undefined) {
      rowElement.append(row.fix);
    }

    checklistElement.append(rowElement);
  }

  return checklistElement;
}

function createSlot(title: string, bodyElements: HTMLElement[], note?: string): HTMLElement {
  const slotElement = createElement('section', 'today-slot');
  slotElement.append(createElement('h3', 'today-slot-title', title));
  if (note !== undefined) {
    slotElement.append(createElement('div', 'today-slot-note', note));
  }

  slotElement.append(...bodyElements);
  return slotElement;
}

function createEmptyLine(text: string): HTMLElement {
  return createElement('div', 'today-empty', text);
}

function createMeetingSlot(summary: TodaySummary): HTMLElement {
  const { isHubEnabled, meeting } = summary.nextMeeting;
  if (!isHubEnabled) {
    const emptyElement = createEmptyLine('Calendar off: ');
    emptyElement.append(createLink('enable in Settings', '#/settings'));
    return createSlot('Next meeting', [emptyElement]);
  }

  if (meeting === null) {
    return createSlot('Next meeting', [createEmptyLine('No meeting in the next 7 days')]);
  }

  const startText = new Intl.DateTimeFormat('en-GB', { timeZone: summary.timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(meeting.start));
  const rowElement = createElement('div', 'today-row');
  rowElement.append(createElement('span', 'today-row-time', startText), createLink(meeting.title, '#/meetings'));
  return createSlot('Next meeting', [rowElement]);
}

function createGatesSlot(summary: TodaySummary): HTMLElement {
  if (summary.openGates.length === 0) {
    return createSlot('Open gates', [createEmptyLine('No open gates')], gatesNote);
  }

  const rowElements = summary.openGates.map(gate => {
    const rowElement = createElement('div', 'today-row');
    rowElement.append(createLink(gate.story ?? 'chat', `#/agents?session=${encodeURIComponent(gate.sessionId)}`), createElement('span', 'today-row-text', gate.text));
    return rowElement;
  });
  return createSlot('Open gates', rowElements, gatesNote);
}

function createStoriesSlot(summary: TodaySummary): HTMLElement {
  if (summary.runningStories.length === 0) {
    return createSlot('Running stories', [createEmptyLine('No story is running: start one with Ctrl+K')]);
  }

  const rowElements = summary.runningStories.map(story => {
    const rowElement = createElement('div', 'today-row');
    const costText = story.costUsd === null ? 'cost unknown' : `$${story.costUsd.toFixed(2)}`;
    rowElement.append(createLink(story.id, `#/stories?story=${encodeURIComponent(story.id)}`), createElement('span', 'today-row-text', `${story.phase}, slice ${story.slice}, ${costText}`));
    return rowElement;
  });
  return createSlot('Running stories', rowElements);
}

function createSpendSlot(summary: TodaySummary): HTMLElement {
  const spend = summary.yesterdaySpend;
  const title = `Yesterday, ${spend.label}`;
  if (spend.agentCount === 0 && spend.costUsd === 0) {
    return createSlot(title, [createEmptyLine('No agent spend yesterday')]);
  }

  return createSlot(title, [createElement('div', 'today-row-text', `$${spend.costUsd.toFixed(2)} across ${spend.agentCount} ${spend.agentCount === 1 ? 'agent' : 'agents'} (${spend.dayText})`)]);
}

function createAskRow(summary: TodaySummary, ask: TodayAskGroup['items'][number]): HTMLElement {
  const rowElement = createElement('div', 'today-row');
  const timeText = new Intl.DateTimeFormat('en-GB', { timeZone: summary.timeZone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ask.time));
  const isLinkSafe = ask.url !== null && ask.url.startsWith('https://');
  const titleElement = isLinkSafe ? createElement('a', 'today-link', ask.title) : createElement('span', 'today-row-text', ask.title);
  if (isLinkSafe) {
    const linkElement = titleElement as HTMLAnchorElement;
    linkElement.href = ask.url!;
    linkElement.target = '_blank';
    linkElement.rel = 'noopener noreferrer';
  }

  rowElement.append(createElement('span', 'today-row-time', timeText), titleElement);
  if (ask.sender !== null) {
    rowElement.append(createElement('span', 'today-row-text', ask.sender));
  }

  return rowElement;
}

function createAsksSlot(summary: TodaySummary): HTMLElement[] {
  if (!Array.isArray(summary.newAsks)) {
    return [createSlot('New asks', [createEmptyLine(summary.newAsks.note)])];
  }

  if (summary.newAsks.length === 0) {
    return [createSlot('New asks', [createEmptyLine('No new asks')])];
  }

  return summary.newAsks.map(askGroup => {
    const countText = askGroup.count > askGroup.items.length ? `${askGroup.count} new, newest ${askGroup.items.length} shown` : `${askGroup.count} new`;
    return createSlot(`New asks: ${askGroup.source}`, askGroup.items.map(ask => createAskRow(summary, ask)), countText);
  });
}

async function load(): Promise<void> {
  const [summary, config, runs] = await Promise.all([
    fetchJsonIfAvailable<TodaySummary>('/api/today'),
    fetchJsonIfAvailable<ConfigView>('/api/config'),
    fetchJsonIfAvailable<HubRunView[]>('/api/hub/runs'),
  ]);
  if (!isShown || slotsHostElement === undefined) {
    return;
  }

  if (summary === undefined) {
    slotsHostElement.replaceChildren(createEmptyState({ title: 'Today', text: fallbackText }));
    skeletonClock.clear();
    return;
  }

  const slotsElement = createElement('div', 'today-slots');
  slotsElement.append(createMeetingSlot(summary), createGatesSlot(summary), createStoriesSlot(summary), createSpendSlot(summary), ...createAsksSlot(summary));
  const checklistElement = createChecklist(buildChecklistRows(config, runs ?? []));
  slotsHostElement.replaceChildren(...(checklistElement === undefined ? [] : [checklistElement]), slotsElement);
  skeletonClock.clear();
}

const todayLoop = createPollLoop(load, pollIntervalMilliseconds, ['hub', 'stories', 'counts', 'sessions']);

export const todayView: View = {
  route: 'today',
  mount(sectionElement) {
    const contentElement = createElement('div', 'today-content');
    morningPlan = createMorningPlan();
    slotsHostElement = createElement('div', 'today-slots-host');
    slotsHostElement.append(createSkeleton(4, 'today'));
    contentElement.append(morningPlan.element, slotsHostElement);
    sectionElement.append(contentElement, createElement('div', 'view-mount'));
  },
  show() {
    skeletonClock.start();
    isShown = true;
    void morningPlan?.reload();
    todayLoop.start();
  },
  hide() {
    isShown = false;
    todayLoop.stop();
  },
};
