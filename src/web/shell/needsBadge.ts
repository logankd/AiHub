import type { Need } from '../../server/needs.ts';
import { fetchJsonIfAvailable, postJson } from '../shared/api.ts';
import { createPollLoop } from './poller.ts';
import { setBadge } from './rail.ts';

export interface NeedsCapabilities {
  answerScope: boolean;
  answerOption: boolean;
  questionReply: boolean;
}

interface NeedsPayload {
  needs: Need[];
  capabilities?: Partial<NeedsCapabilities>;
}

type NeedsListener = () => void;

const visibleIntervalMilliseconds = 3000;
const hiddenIntervalMilliseconds = 15000;
const noCapabilities: NeedsCapabilities = { answerScope: false, answerOption: false, questionReply: false };
const listeners: NeedsListener[] = [];
let needs: Need[] = [];
let capabilities: NeedsCapabilities = noCapabilities;
let isAvailable = false;
let hasAnswered = false;
let hasLoggedBadgeFailure = false;
let isPollStarted = false;
let pollLoop = createPollLoop(refreshNeeds, visibleIntervalMilliseconds);
let isLoopHidden = false;

export function getNeeds(): Need[] {
  return needs;
}

export function getCapabilities(): NeedsCapabilities {
  return capabilities;
}

export function isNeedsAvailable(): boolean {
  return isAvailable;
}

export function hasNeedsAnswered(): boolean {
  return hasAnswered;
}

export function onNeedsChange(listener: NeedsListener): void {
  listeners.push(listener);
}

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.warn(`AiHub needs listener failed: ${String(error)}`);
    }
  }
}

function applyAppBadge(count: number): void {
  const badgeNavigator = navigator as Navigator & { setAppBadge?: (count: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
  const pending = count > 0 ? badgeNavigator.setAppBadge?.(count) : badgeNavigator.clearAppBadge?.();
  pending?.catch((error: unknown) => {
    if (!hasLoggedBadgeFailure) {
      hasLoggedBadgeFailure = true;
      console.warn(`AiHub could not set the app badge: ${String(error)}. The rail badge and the title still show the count.`);
    }
  });
}

export function applyNeeds(nextNeeds: Need[]): void {
  needs = nextNeeds;
  isAvailable = true;
  const count = nextNeeds.length;
  setBadge('needs', count);
  document.title = count > 0 ? `(${count}) AiHub` : 'AiHub';
  applyAppBadge(count);
  notifyListeners();
}

function applyUnavailable(): void {
  isAvailable = false;
  needs = [];
  setBadge('needs', 0);
  document.title = 'AiHub';
  applyAppBadge(0);
  notifyListeners();
}

export async function refreshNeeds(): Promise<void> {
  const payload = await fetchJsonIfAvailable<NeedsPayload>('/api/needs');
  hasAnswered = true;
  if (payload === undefined || !Array.isArray(payload.needs)) {
    applyUnavailable();
    return;
  }

  capabilities = { ...noCapabilities, ...payload.capabilities };
  applyNeeds(payload.needs);
}

export async function markNeedSeen(id: string): Promise<void> {
  try {
    const response = await postJson('/api/needs/seen', { id });
    if (!response.ok) {
      console.warn(`AiHub could not mark need ${id} as seen: the server answered ${response.status}. The need stays listed.`);
    }
  } catch (error) {
    console.warn(`AiHub could not mark need ${id} as seen: ${String(error)}. The need stays listed.`);
  }

  await refreshNeeds();
}

async function markInboxOpened(): Promise<void> {
  try {
    await postJson('/api/needs/seen', { inboxOpened: true });
  } catch (error) {
    console.warn(`AiHub could not post that the inbox was opened: ${String(error)}. New mail needs may show late.`);
  }
}

function switchLoopInterval(): void {
  const shouldBeHidden = document.visibilityState === 'hidden';
  if (shouldBeHidden === isLoopHidden) {
    return;
  }

  isLoopHidden = shouldBeHidden;
  pollLoop.stop();
  pollLoop = createPollLoop(refreshNeeds, shouldBeHidden ? hiddenIntervalMilliseconds : visibleIntervalMilliseconds);
  if (isPollStarted) {
    pollLoop.start();
  }
}

export function startNeedsPoll(): void {
  isPollStarted = true;
  pollLoop.start();
}

export function stopNeedsPoll(): void {
  isPollStarted = false;
  pollLoop.stop();
}

function markInboxOpenedWhenOnInboxRoute(): void {
  if (location.hash.replace(/^#\/?/, '').split('?')[0] === 'inbox') {
    void markInboxOpened();
  }
}

document.addEventListener('visibilitychange', switchLoopInterval);
window.addEventListener('hashchange', markInboxOpenedWhenOnInboxRoute);
markInboxOpenedWhenOnInboxRoute();
