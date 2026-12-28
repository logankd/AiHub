import { applyLiveData, reloadRunningLoops, setStreamUp } from './poller.ts';
import type { LiveData } from './poller.ts';
import { setServerReachable } from './appBar.ts';
import { applyFactoryOverview } from '../shared/factoryState.ts';
import { applyNeeds, startNeedsPoll, stopNeedsPoll } from './needsBadge.ts';
import type { Need } from '../../server/needs.ts';

const topicNames = ['stories', 'notifications', 'sessions', 'chats', 'focus', 'counts', 'hub'] as const;
const closedRetryMilliseconds = 60000;
const desktopKind = 'desktop';

interface SnapshotPayload {
  startedAt: string;
  topics: LiveData;
}

const clientId = crypto.randomUUID();
let source: EventSource | undefined;
let firstStartedAt: string | undefined;
let hasOpenedBefore = false;

interface NeedsPayload {
  needs?: Need[];
}

function applyNeedsTopic(payload: unknown, origin: string): void {
  const needs = (payload as NeedsPayload | undefined)?.needs;
  if (!Array.isArray(needs)) {
    console.warn(`AiHub live stream: the needs topic from the ${origin} had no needs list. The badge keeps its last value.`);
    return;
  }

  console.info(`AiHub live stream: applying ${needs.length} needs from the ${origin}`, { meaning: 'the needs badge is fed by the stream, not by polling' });
  applyNeeds(needs);
}

export function reloadFromStream(): Promise<void> {
  console.info('AiHub live stream: reloading the running views from the store', { at: new Date().toISOString() });
  return reloadRunningLoops();
}

function postPresence(): void {
  const body = JSON.stringify({ clientId, isVisible: !document.hidden, hasFocus: document.hasFocus() && !document.hidden, kind: desktopKind });
  fetch('/api/events/presence', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).then(response => {
    if (!response.ok) {
      console.info(`AiHub live stream: the presence post was answered with HTTP ${response.status}. Presence is not shared with the server.`);
    }
  }).catch(error => {
    console.info(`AiHub live stream: the presence post failed: ${String(error)}. Presence is not shared with the server.`);
  });
}

function handleSnapshot(payload: SnapshotPayload): void {
  if (firstStartedAt === undefined) {
    firstStartedAt = payload.startedAt;
  } else if (payload.startedAt !== firstStartedAt && import.meta.env.PROD) {
    location.reload();
    return;
  }

  applyLiveData(payload.topics, false);
  const snapshotTopics = payload.topics as LiveData & { needs?: unknown; factory?: unknown };
  if (snapshotTopics.needs !== undefined) {
    applyNeedsTopic(snapshotTopics.needs, 'snapshot');
  }

  if (snapshotTopics.factory !== undefined) {
    applyFactoryOverview(snapshotTopics.factory);
  }
}

function handleTopic(topic: (typeof topicNames)[number], payload: unknown): void {
  applyLiveData({ [topic]: payload } as LiveData);
}

function parseEvent<TPayload>(event: Event): TPayload {
  return JSON.parse((event as MessageEvent<string>).data) as TPayload;
}

function connect(): void {
  const query = new URLSearchParams({ client: clientId, visible: document.hidden ? '0' : '1', kind: desktopKind });
  const stream = new EventSource(`/api/events?${query.toString()}`);
  source = stream;
  stream.addEventListener('open', () => {
    setStreamUp(true);
    console.info('AiHub live stream: the stream opened, so the needs poll is stopped', { meaning: 'the needs topic now feeds the badge' });
    stopNeedsPoll();
    setServerReachable(true, 'live stream open');
    postPresence();
    if (hasOpenedBefore) {
      void reloadFromStream();
    }

    hasOpenedBefore = true;
  });
  stream.addEventListener('snapshot', event => {
    handleSnapshot(parseEvent<SnapshotPayload>(event));
  });
  for (const topic of topicNames) {
    stream.addEventListener(topic, event => {
      handleTopic(topic, parseEvent<unknown>(event));
    });
  }

  stream.addEventListener('needs', event => {
    applyNeedsTopic(parseEvent<unknown>(event), 'needs event');
  });
  stream.addEventListener('factory', event => {
    applyFactoryOverview(parseEvent<unknown>(event));
  });
  stream.addEventListener('error', () => {
    setStreamUp(false);
    console.info('AiHub live stream: the stream errored, so the needs poll is started', { meaning: 'the badge falls back to polling until the stream is open again' });
    startNeedsPoll();
    if (stream.readyState === EventSource.CONNECTING) {
      setServerReachable(false, 'live stream reconnecting');
      return;
    }

    console.info(`AiHub live stream: the server refused the stream (an old server, a full desk or a block). The views poll as before and the stream is tried again in ${closedRetryMilliseconds / 1000} s.`);
    stream.close();
    if (source === stream) {
      source = undefined;
    }

    setTimeout(connect, closedRetryMilliseconds);
  });
}

export function startLiveStream(): void {
  if (source !== undefined || typeof EventSource === 'undefined') {
    return;
  }

  document.addEventListener('visibilitychange', postPresence);
  window.addEventListener('focus', postPresence);
  window.addEventListener('blur', postPresence);
  connect();
}
