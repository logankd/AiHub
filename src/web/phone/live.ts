import { fetchJsonIfAvailable } from '../shared/api.ts';
import { applyFactoryOverview, factoryOverviewPath } from '../shared/factoryState.ts';
import { applyNeeds, refreshNeeds, startNeedsPoll, stopNeedsPoll } from '../shell/needsBadge.ts';
import type { Need } from '../../server/needs.ts';
import { isRemoteMode } from './remoteMode.ts';

const clientStorageKey = 'aihub-phone-client';
const phoneKind = 'phone';
const snapshotWaitMilliseconds = 10000;
const snapshotPollMilliseconds = 15000;
const streamRetryMilliseconds = 5 * 60 * 1000;
const feedTopicNames = ['stories', 'chats'] as const;
const liveEventName = 'aihub-phone-live';

interface SnapshotPayload {
  startedAt: string;
  topics: { needs?: { needs?: Need[] } } & Record<string, unknown>;
}

interface PolledSnapshot {
  generatedAt: string;
  stories: unknown;
  chats: unknown;
  factory?: unknown;
}

let clientId: string | undefined;
let source: EventSource | undefined;
let snapshotWatchdog: number | undefined;
let pollTimer: number | undefined;
let retryTimer: number | undefined;
let firstStartedAt: string | undefined;
let loggedMode: string | undefined;
let isStreamOpen = false;

function readClientId(): string {
  if (clientId !== undefined) {
    return clientId;
  }

  const stored = localStorage.getItem(clientStorageKey);
  if (stored !== null && /^phone-[A-Za-z0-9-]{3,59}$/.test(stored)) {
    clientId = stored;
    return stored;
  }

  const created = `phone-${crypto.randomUUID()}`;
  localStorage.setItem(clientStorageKey, created);
  clientId = created;
  return created;
}

function logMode(mode: string, reason: string): void {
  if (loggedMode === mode) {
    return;
  }

  loggedMode = mode;
  console.info(`AiHub phone live: mode is ${mode}`, { reason, meaning: mode === 'stream' ? 'the server pushes changes' : 'the phone asks the server for a snapshot every 15 seconds while visible' });
}

function publishTopic(topic: string, payload: unknown): void {
  window.dispatchEvent(new CustomEvent(liveEventName, { detail: { topic, payload } }));
}

export function onPhoneTopic(topic: string, handler: (payload: unknown) => void): void {
  window.addEventListener(liveEventName, event => {
    const detail = (event as CustomEvent<{ topic: string; payload: unknown }>).detail;
    if (detail.topic === topic) {
      handler(detail.payload);
    }
  });
}

export function readLiveMode(): string {
  return loggedMode ?? 'starting';
}

export async function loadFeeds(): Promise<void> {
  try {
    if (isRemoteMode()) {
      const response = await fetch('/api/events/snapshot');
      if (!response.ok) {
        console.info(`AiHub phone live: the feed load was answered with HTTP ${response.status}. The views keep their last data.`);
        return;
      }

      const body = await response.json() as PolledSnapshot;
      publishTopic('stories', body.stories);
      publishTopic('chats', { chats: body.chats });
      if (body.factory !== undefined) {
        publishTopic('factory', body.factory);
        applyFactoryOverview(body.factory);
      }

      return;
    }

    const [storiesResponse, chatsResponse, factoryPayload] = await Promise.all([
      fetch('/api/stories'),
      fetch('/api/hosted-chats'),
      fetchJsonIfAvailable<unknown>(factoryOverviewPath),
    ]);
    if (storiesResponse.ok) {
      publishTopic('stories', await storiesResponse.json());
    }

    if (chatsResponse.ok) {
      publishTopic('chats', await chatsResponse.json());
    }

    if (factoryPayload !== undefined) {
      publishTopic('factory', factoryPayload);
      applyFactoryOverview(factoryPayload);
    }
  } catch (error) {
    console.info(`AiHub phone live: the feed load failed: ${String(error)}. The views keep their last data.`);
  }
}

function applyNeedsPayload(payload: unknown, origin: string): void {
  const needs = (payload as { needs?: Need[] } | undefined)?.needs;
  if (!Array.isArray(needs)) {
    console.warn(`AiHub phone live: the needs topic from the ${origin} had no needs list. The badge keeps its last value.`);
    return;
  }

  applyNeeds(needs);
}

function postPresence(): void {
  if (!isStreamOpen) {
    return;
  }

  const body = JSON.stringify({ clientId: readClientId(), isVisible: !document.hidden, hasFocus: document.hasFocus() && !document.hidden, kind: phoneKind });
  fetch('/api/events/presence', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).then(response => {
    if (!response.ok) {
      console.info(`AiHub phone live: the presence post was answered with HTTP ${response.status}. Presence is not shared with the server.`);
    }
  }).catch(error => {
    console.info(`AiHub phone live: the presence post failed: ${String(error)}. Presence is not shared with the server.`);
  });
}

function handleSnapshot(payload: SnapshotPayload): void {
  if (firstStartedAt === undefined) {
    firstStartedAt = payload.startedAt;
  } else if (payload.startedAt !== firstStartedAt && import.meta.env.PROD) {
    location.reload();
    return;
  }

  if (payload.topics.needs !== undefined) {
    applyNeedsPayload(payload.topics.needs, 'snapshot');
  }

  if (payload.topics.factory !== undefined) {
    publishTopic('factory', payload.topics.factory);
    applyFactoryOverview(payload.topics.factory);
  }

  for (const topic of feedTopicNames) {
    if (payload.topics[topic] !== undefined) {
      publishTopic(topic, payload.topics[topic]);
    }
  }
}

async function pollSnapshot(): Promise<void> {
  if (document.hidden) {
    return;
  }

  try {
    const response = await fetch('/api/events/snapshot');
    if (!response.ok) {
      console.info(`AiHub phone live: the snapshot poll was answered with HTTP ${response.status}. The views keep their last data.`);
      return;
    }

    const body = await response.json() as PolledSnapshot;
    publishTopic('stories', body.stories);
    publishTopic('chats', { chats: body.chats });
    if (body.factory !== undefined) {
      publishTopic('factory', body.factory);
      applyFactoryOverview(body.factory);
    }
  } catch (error) {
    console.info(`AiHub phone live: the snapshot poll failed: ${String(error)}. The views keep their last data.`);
  }
}

function clearWatchdog(): void {
  window.clearTimeout(snapshotWatchdog);
  snapshotWatchdog = undefined;
}

function closeStream(): void {
  clearWatchdog();
  isStreamOpen = false;
  source?.close();
  source = undefined;
}

function fallBackToPolling(reason: string): void {
  closeStream();
  startNeedsPoll();
  logMode('snapshot-poll', reason);
  if (pollTimer === undefined) {
    void pollSnapshot();
    pollTimer = window.setInterval(() => void pollSnapshot(), snapshotPollMilliseconds);
  }

  if (retryTimer === undefined) {
    retryTimer = window.setTimeout(() => {
      retryTimer = undefined;
      window.clearInterval(pollTimer);
      pollTimer = undefined;
      connect();
    }, streamRetryMilliseconds);
  }
}

function parseEvent<TPayload>(event: Event): TPayload {
  return JSON.parse((event as MessageEvent<string>).data) as TPayload;
}

function connect(): void {
  const query = new URLSearchParams({ client: readClientId(), visible: document.hidden ? '0' : '1', kind: phoneKind });
  const stream = new EventSource(`/api/events?${query.toString()}`);
  source = stream;
  snapshotWatchdog = window.setTimeout(() => fallBackToPolling(`no snapshot within ${snapshotWaitMilliseconds / 1000} seconds; a proxy may be holding the stream back`), snapshotWaitMilliseconds);
  stream.addEventListener('open', () => {
    isStreamOpen = true;
    stopNeedsPoll();
    postPresence();
  });
  stream.addEventListener('snapshot', event => {
    clearWatchdog();
    logMode('stream', 'the first snapshot arrived');
    handleSnapshot(parseEvent<SnapshotPayload>(event));
  });
  for (const topic of feedTopicNames) {
    stream.addEventListener(topic, event => {
      publishTopic(topic, parseEvent<unknown>(event));
    });
  }

  stream.addEventListener('needs', event => {
    applyNeedsPayload(parseEvent<unknown>(event), 'needs event');
  });
  stream.addEventListener('factory', event => {
    const factoryPayload = parseEvent<unknown>(event);
    publishTopic('factory', factoryPayload);
    applyFactoryOverview(factoryPayload);
  });
  stream.addEventListener('error', () => {
    isStreamOpen = false;
    startNeedsPoll();
    if (stream.readyState === EventSource.CONNECTING) {
      return;
    }

    fallBackToPolling('the server refused the stream (too many streams, a bad request or an old server)');
  });
}

export function startPhoneLive(): void {
  if (source !== undefined || typeof EventSource === 'undefined') {
    return;
  }

  void refreshNeeds();
  startNeedsPoll();
  document.addEventListener('visibilitychange', postPresence);
  connect();
}
