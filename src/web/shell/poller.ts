import { fetchNotifications, renderToasts } from '../notifications.ts';
import type { NotificationItem } from '../notifications.ts';
import { fetchJsonIfAvailable } from '../shared/api.ts';
import { appState, updateAppState } from '../shared/appState.ts';
import { slackSourcePrefix } from '../shared/slackSource.ts';
import type { FocusRequest, HostedChatRow, SessionsResponse, StoryState, UnreadCounts } from '../shared/types.ts';
import { processPendingResumes } from '../views/agents/actions.ts';
import { processFocusRequest } from '../views/agents/focus.ts';
import { agentsState } from '../views/agents/state.ts';
import { startLiveStream } from './events.ts';
import { setBadge } from './rail.ts';
import { getActiveView, resumeActiveView, suspendActiveView } from './router.ts';
import type { Route } from './router.ts';
import { clearingSections, listenForUnreadCounts, markSectionOpened } from './unread.ts';

const badgeIntervalMilliseconds = 3000;
const reMarkIntervalMilliseconds = 3000;
const hiddenIntervalMilliseconds = 15000;

interface PollLoop {
  start(): void;
  stop(): void;
  runNow(): Promise<void>;
}

let firstStartedAt: string | undefined;
let latestTodayCounts: { openGates: number } | undefined;
let latestSlackAskCount = 0;
let latestUnread: UnreadCounts | undefined;
let lastReMarkAt = 0;

interface HubCounts {
  newAsks: { source: string; count: number }[];
}

interface WakeControl {
  isRunning(): boolean;
  topics: readonly string[];
  wake(topic: string): void;
  reload(): Promise<void>;
  resumeAfterStreamDown(): void;
}

export interface LiveData {
  stories?: StoryState[];
  notifications?: { notifications: NotificationItem[] };
  sessions?: SessionsResponse;
  chats?: { chats: HostedChatRow[] };
  focus?: FocusRequest | null;
  counts?: { openGates: number; newAsks?: HubCounts['newAsks']; unread?: UnreadCounts };
  hub?: number | null;
}

const wakeControls = new Set<WakeControl>();
let isStreamUp = false;

export function createPollLoop(task: () => Promise<void>, intervalMilliseconds: number, wakeTopics?: readonly string[]): PollLoop {
  let isStopped = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let lastRunAt = 0;
  let isWakePending = false;

  function isWakeDriven(): boolean {
    return wakeTopics !== undefined && isStreamUp;
  }

  function scheduleWake(): void {
    if (wakeTimer !== undefined) {
      return;
    }

    const waitMilliseconds = Math.max(0, lastRunAt + intervalMilliseconds - Date.now());
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined;
      void runNow();
    }, waitMilliseconds);
  }

  async function tick(): Promise<void> {
    timer = undefined;
    lastRunAt = Date.now();
    try {
      await task();
    } catch (error) {
      console.warn(`AiHub poll task failed: ${String(error)}. It runs again at the next tick.`);
    }

    inFlight = undefined;
    if (isStopped) {
      return;
    }

    if (!isWakeDriven()) {
      timer = setTimeout(() => void runNow(), intervalMilliseconds);
    } else if (isWakePending) {
      isWakePending = false;
      scheduleWake();
    }
  }

  function runNow(): Promise<void> {
    if (inFlight !== undefined) {
      return inFlight;
    }

    clearTimeout(timer);
    clearTimeout(wakeTimer);
    wakeTimer = undefined;
    isWakePending = false;
    inFlight = tick();
    return inFlight;
  }

  if (wakeTopics !== undefined) {
    wakeControls.add({
      isRunning: () => !isStopped,
      topics: wakeTopics,
      wake(topic) {
        if (isStopped || !isStreamUp || !wakeTopics.includes(topic)) {
          return;
        }

        if (inFlight !== undefined) {
          isWakePending = true;
          return;
        }

        scheduleWake();
      },
      reload: () => runNow(),
      resumeAfterStreamDown() {
        if (!isStopped && timer === undefined && inFlight === undefined) {
          void runNow();
        }
      },
    });
  }

  return {
    start() {
      if (!isStopped) {
        return;
      }

      isStopped = false;
      if (wakeTopics?.length === 0 && isStreamUp) {
        return;
      }

      void runNow();
    },
    stop() {
      isStopped = true;
      clearTimeout(timer);
      clearTimeout(wakeTimer);
      timer = undefined;
      wakeTimer = undefined;
      isWakePending = false;
    },
    runNow,
  };
}

export function setStreamUp(isUp: boolean): void {
  if (isStreamUp === isUp) {
    return;
  }

  isStreamUp = isUp;
  console.info('AiHub poller: live stream state changed', { isStreamUp, at: new Date().toISOString(), meaning: isUp ? 'the badge and view loops stop polling and wait for stream topics' : 'the badge and view loops poll again' });
  if (!isUp) {
    for (const control of wakeControls) {
      control.resumeAfterStreamDown();
    }
  }
}

export function wakeLoops(topic: string): void {
  for (const control of wakeControls) {
    control.wake(topic);
  }
}

export function reloadRunningLoops(): Promise<void> {
  const reloads: Promise<void>[] = [];
  for (const control of wakeControls) {
    if (control.isRunning() && control.topics.length > 0) {
      reloads.push(control.reload());
    }
  }

  return Promise.all(reloads).then(() => undefined);
}

async function reloadWhenServerRestarted(): Promise<void> {
  if (!import.meta.env.PROD || isStreamUp) {
    return;
  }

  const status = await fetchJsonIfAvailable<{ startedAt: string }>('/api/status');
  if (status === undefined) {
    return;
  }

  if (firstStartedAt === undefined) {
    firstStartedAt = status.startedAt;
  } else if (status.startedAt !== firstStartedAt) {
    location.reload();
  }
}

function hasOpenGate(story: StoryState): boolean {
  return !story.isDone && story.gate !== '' && story.gate !== '-';
}

function keepOpenSectionCleared(unread: UnreadCounts): void {
  const route = getActiveView()?.route;
  if (route === undefined || !clearingSections.includes(route)) {
    return;
  }

  if (unread[route as keyof UnreadCounts] > 0 && Date.now() - lastReMarkAt >= reMarkIntervalMilliseconds) {
    lastReMarkAt = Date.now();
    void markSectionOpened(route as Route);
  }
}

function updateBadges(): void {
  if (latestUnread !== undefined) {
    for (const route of Object.keys(latestUnread) as (keyof UnreadCounts)[]) {
      setBadge(route, latestUnread[route]);
    }

    keepOpenSectionCleared(latestUnread);
    return;
  }

  const openGateCount = appState.stories.filter(hasOpenGate).length;
  const requestCount = appState.notifications.filter(notification => notification.kind === 'request').length;
  const summary = appState.sessionsSummary;
  const runningRunCount = summary?.runs.filter(run => run.state === 'running').length ?? 0;
  const unfinishedAgentCount = summary?.sessions.reduce((total, session) => total + session.agents.filter(agent => !agent.isFinished).length, 0) ?? 0;
  setBadge('today', latestTodayCounts?.openGates ?? openGateCount + requestCount);
  setBadge('agents', runningRunCount + unfinishedAgentCount);
  setBadge('stories', openGateCount);
  setBadge('slack', latestSlackAskCount);
}

function rememberSlackAskCount(hubCounts: Partial<HubCounts> | undefined): void {
  if (hubCounts === undefined || !Array.isArray(hubCounts.newAsks)) {
    return;
  }

  latestSlackAskCount = hubCounts.newAsks.filter(askCount => askCount.source.startsWith(slackSourcePrefix)).reduce((total, askCount) => total + askCount.count, 0);
}

function showToasts(): void {
  const selectedSessionId = appState.sessionsSummary?.sessions.find(session => session.pid === agentsState.selectedPid)?.sessionId;
  renderToasts(appState.notifications, { isAgentsViewActive: agentsState.isActive, selectedSessionId });
}

async function resumePendingChatsQuietly(): Promise<void> {
  try {
    await processPendingResumes();
  } catch (error) {
    console.warn(`AiHub could not check the waiting resumes: ${String(error)}. It tries again at the next tick.`);
  }
}

async function fetchNotificationsQuietly(): Promise<NotificationItem[] | undefined> {
  try {
    return await fetchNotifications();
  } catch (error) {
    console.warn(`AiHub could not fetch the notifications: ${String(error)}. The last list stays until the next tick.`);
    return undefined;
  }
}

export function applyLiveData(data: LiveData, isWakeEnabled = true): void {
  if (data.counts !== undefined) {
    latestTodayCounts = { openGates: data.counts.openGates };
    rememberSlackAskCount(data.counts);
    if (data.counts.unread !== undefined) {
      latestUnread = data.counts.unread;
    }
  }

  const patch: Parameters<typeof updateAppState>[0] = {};
  if (data.stories !== undefined) {
    patch.stories = data.stories;
  }

  if (data.notifications !== undefined && Array.isArray(data.notifications.notifications)) {
    patch.notifications = data.notifications.notifications;
  }

  if (data.sessions !== undefined) {
    patch.sessionsSummary = data.sessions;
  }

  if (data.chats !== undefined && Array.isArray(data.chats.chats)) {
    patch.hostedChats = data.chats.chats;
  }

  if (Object.keys(patch).length > 0) {
    updateAppState(patch);
  }

  if (data.focus !== undefined && data.focus !== null) {
    processFocusRequest(data.focus);
  }

  if (data.sessions !== undefined) {
    void resumePendingChatsQuietly();
  }

  updateBadges();
  showToasts();
  if (isWakeEnabled) {
    for (const topic of Object.keys(data)) {
      wakeLoops(topic);
    }
  }
}

async function runBadgeTask(): Promise<void> {
  await reloadWhenServerRestarted();
  const [stories, notifications, sessions, chats, focus, todayCounts, hubCounts, uiCounts] = await Promise.all([
    fetchJsonIfAvailable<StoryState[]>('/api/stories'),
    fetchNotificationsQuietly(),
    fetchJsonIfAvailable<SessionsResponse>('/api/sessions'),
    fetchJsonIfAvailable<{ chats: HostedChatRow[] }>('/api/hosted-chats'),
    fetchJsonIfAvailable<FocusRequest>('/api/focus'),
    fetchJsonIfAvailable<{ openGates: number }>('/api/today/counts'),
    fetchJsonIfAvailable<HubCounts>('/api/hub/counts'),
    fetchJsonIfAvailable<{ unread?: UnreadCounts }>('/api/ui/counts'),
  ]);
  rememberSlackAskCount(hubCounts);
  if (uiCounts?.unread !== undefined) {
    latestUnread = uiCounts.unread;
  }

  applyLiveData({
    stories,
    notifications: notifications === undefined ? undefined : { notifications },
    sessions,
    chats,
    focus,
    counts: todayCounts === undefined ? undefined : { openGates: todayCounts.openGates, newAsks: hubCounts?.newAsks },
  }, false);
}

async function runHiddenTask(): Promise<void> {
  await reloadWhenServerRestarted();
  const [notifications, todayCounts, hubCounts] = await Promise.all([
    fetchNotificationsQuietly(),
    fetchJsonIfAvailable<{ openGates: number }>('/api/today/counts'),
    fetchJsonIfAvailable<HubCounts>('/api/hub/counts'),
  ]);
  rememberSlackAskCount(hubCounts);
  applyLiveData({
    notifications: notifications === undefined ? undefined : { notifications },
    counts: todayCounts === undefined ? undefined : { openGates: todayCounts.openGates, newAsks: hubCounts?.newAsks },
  }, false);
  await resumePendingChatsQuietly();
}

listenForUnreadCounts(unread => {
  latestUnread = unread;
  updateBadges();
});

const badgeLoop = createPollLoop(runBadgeTask, badgeIntervalMilliseconds, []);
const hiddenLoop = createPollLoop(runHiddenTask, hiddenIntervalMilliseconds, []);

export function runBadgePollNow(): Promise<void> {
  return badgeLoop.runNow();
}

export function startBadgePoll(): void {
  function applyVisibility(): void {
    if (document.hidden) {
      badgeLoop.stop();
      suspendActiveView();
      hiddenLoop.start();
      return;
    }

    hiddenLoop.stop();
    resumeActiveView();
    badgeLoop.start();
  }

  function refreshBadgesWithoutFetch(): void {
    if (isStreamUp && !document.hidden) {
      updateBadges();
      showToasts();
    }
  }

  document.addEventListener('visibilitychange', applyVisibility);
  window.addEventListener('focus', refreshBadgesWithoutFetch);
  window.addEventListener('hashchange', refreshBadgesWithoutFetch);
  setInterval(refreshBadgesWithoutFetch, badgeIntervalMilliseconds);
  if (document.hidden) {
    suspendActiveView();
    hiddenLoop.start();
  } else {
    badgeLoop.start();
  }

  startLiveStream();
}
