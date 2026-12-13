import { fetchNotifications, renderToasts } from '../notifications.ts';
import { fetchJsonIfAvailable } from '../shared/api.ts';
import { appState, updateAppState } from '../shared/appState.ts';
import { slackSourcePrefix } from '../shared/slackSource.ts';
import type { FocusRequest, HostedChatRow, SessionsResponse, StoryState } from '../shared/types.ts';
import { processPendingResumes } from '../views/agents/actions.ts';
import { processFocusRequest } from '../views/agents/focus.ts';
import { agentsState } from '../views/agents/state.ts';
import { setBadge } from './rail.ts';
import { resumeActiveView, suspendActiveView } from './router.ts';

const badgeIntervalMilliseconds = 3000;
const hiddenIntervalMilliseconds = 15000;

interface PollLoop {
  start(): void;
  stop(): void;
  runNow(): Promise<void>;
}

let firstStartedAt: string | undefined;
let latestTodayCounts: { openGates: number } | undefined;
let latestSlackAskCount = 0;

interface HubCounts {
  newAsks: { source: string; count: number }[];
}

export function createPollLoop(task: () => Promise<void>, intervalMilliseconds: number): PollLoop {
  let isStopped = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;

  async function tick(): Promise<void> {
    timer = undefined;
    try {
      await task();
    } catch (error) {
      console.warn(`AiHub poll task failed: ${String(error)}. It runs again at the next tick.`);
    }

    inFlight = undefined;
    if (!isStopped) {
      timer = setTimeout(() => void runNow(), intervalMilliseconds);
    }
  }

  function runNow(): Promise<void> {
    if (inFlight !== undefined) {
      return inFlight;
    }

    clearTimeout(timer);
    inFlight = tick();
    return inFlight;
  }

  return {
    start() {
      if (!isStopped) {
        return;
      }

      isStopped = false;
      void runNow();
    },
    stop() {
      isStopped = true;
      clearTimeout(timer);
      timer = undefined;
    },
    runNow,
  };
}

async function reloadWhenServerRestarted(): Promise<void> {
  if (!import.meta.env.PROD) {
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

function updateBadges(): void {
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

function rememberSlackAskCount(hubCounts: HubCounts | undefined): void {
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

async function runBadgeTask(): Promise<void> {
  await reloadWhenServerRestarted();
  const [stories, notifications, sessionsSummary, hostedChats, focusRequest, todayCounts, hubCounts] = await Promise.all([
    fetchJsonIfAvailable<StoryState[]>('/api/stories'),
    fetchNotifications(),
    fetchJsonIfAvailable<SessionsResponse>('/api/sessions'),
    fetchJsonIfAvailable<{ chats: HostedChatRow[] }>('/api/hosted-chats'),
    fetchJsonIfAvailable<FocusRequest>('/api/focus'),
    fetchJsonIfAvailable<{ openGates: number }>('/api/today/counts'),
    fetchJsonIfAvailable<HubCounts>('/api/hub/counts'),
  ]);
  latestTodayCounts = todayCounts;
  rememberSlackAskCount(hubCounts);
  updateAppState({
    stories: stories ?? appState.stories,
    notifications: notifications ?? appState.notifications,
    sessionsSummary: sessionsSummary ?? appState.sessionsSummary,
    hostedChats: hostedChats?.chats ?? appState.hostedChats,
  });
  if (focusRequest !== undefined) {
    processFocusRequest(focusRequest);
  }

  await resumePendingChatsQuietly();
  updateBadges();
  showToasts();
}

async function runHiddenTask(): Promise<void> {
  await reloadWhenServerRestarted();
  const [notifications, todayCounts, hubCounts] = await Promise.all([
    fetchNotifications(),
    fetchJsonIfAvailable<{ openGates: number }>('/api/today/counts'),
    fetchJsonIfAvailable<HubCounts>('/api/hub/counts'),
  ]);
  latestTodayCounts = todayCounts;
  rememberSlackAskCount(hubCounts);
  if (notifications !== undefined) {
    updateAppState({ notifications });
  }

  await resumePendingChatsQuietly();
  updateBadges();
  showToasts();
}

const badgeLoop = createPollLoop(runBadgeTask, badgeIntervalMilliseconds);
const hiddenLoop = createPollLoop(runHiddenTask, hiddenIntervalMilliseconds);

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

  document.addEventListener('visibilitychange', applyVisibility);
  if (document.hidden) {
    suspendActiveView();
    hiddenLoop.start();
  } else {
    badgeLoop.start();
  }
}
