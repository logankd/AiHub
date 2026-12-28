import type { Express, Request, Response, Router } from 'express';
import { clearRepeating, log, summaryWindowMilliseconds, warn, warnRepeating } from './diagnostics.ts';

type TopicReader = () => Promise<unknown>;
type ClientKind = 'desktop' | 'phone';

const topicNames = ['stories', 'notifications', 'sessions', 'chats', 'focus', 'counts', 'hub', 'needs', 'factory'] as const;
type TopicName = (typeof topicNames)[number];

const clientIdPattern = /^[A-Za-z0-9-]{8,64}$/;
const maximumPresenceEntries = 16;
const presencePruneMilliseconds = 10 * 60 * 1000;
const retryMilliseconds = 3000;
const notStartedError = 'Live events are not started.';
const desktopKind: ClientKind = 'desktop';
const phoneKind: ClientKind = 'phone';
const kindIgnoredEvent = 'live_presence_kind_ignored';

interface LiveEventsOptions {
  readTopics: Partial<Record<TopicName, TopicReader>>;
  startedAt: string;
  tickMilliseconds?: number;
  hiddenTickMilliseconds?: number;
  heartbeatMilliseconds?: number;
  maximumDesktopClients?: number;
  maximumPhoneClients?: number;
  slowClientBytes?: number;
  now?: () => Date;
}

interface ResolvedOptions {
  readTopics: Partial<Record<TopicName, TopicReader>>;
  startedAt: string;
  tickMilliseconds: number;
  hiddenTickMilliseconds: number;
  heartbeatMilliseconds: number;
  maximumDesktopClients: number;
  maximumPhoneClients: number;
  slowClientBytes: number;
  now: () => Date;
}

interface StreamState {
  response: Response;
  connectedAt: number;
  messagesSent: number;
  bytesSent: number;
  hasSnapshot: boolean;
  heartbeatTimer: NodeJS.Timeout;
}

interface ClientEntry {
  clientId: string;
  kind: ClientKind;
  isVisible: boolean;
  hasFocus: boolean;
  lastFocusedAt: number | undefined;
  lastSeenAt: number;
  stream: StreamState | undefined;
}

interface TopicValue {
  json: string;
  value: unknown;
}

interface SummaryWindow {
  ticks: number;
  totalTickMilliseconds: number;
  maximumTickMilliseconds: number;
  heartbeats: number;
  messagesByTopic: Record<string, number>;
  bytesByTopic: Record<string, number>;
}

interface LiveState {
  options: ResolvedOptions;
  clients: Map<string, ClientEntry>;
  cache: Map<string, TopicValue>;
  cachedAt: number;
  tickTimer: NodeJS.Timeout | undefined;
  summaryTimer: NodeJS.Timeout;
  currentTick: Promise<void> | undefined;
  isTickerRunning: boolean;
  isStopped: boolean;
  window: SummaryWindow;
}

let liveState: LiveState | undefined;

function createWindow(): SummaryWindow {
  return { ticks: 0, totalTickMilliseconds: 0, maximumTickMilliseconds: 0, heartbeats: 0, messagesByTopic: {}, bytesByTopic: {} };
}

function connectedStreams(state: LiveState): ClientEntry[] {
  return [...state.clients.values()].filter(entry => entry.stream !== undefined);
}

export function startLiveEvents(options: LiveEventsOptions): { stop(): void } {
  if (liveState !== undefined) {
    stopState(liveState);
  }

  const resolved: ResolvedOptions = {
    readTopics: options.readTopics,
    startedAt: options.startedAt,
    tickMilliseconds: options.tickMilliseconds ?? 3000,
    hiddenTickMilliseconds: options.hiddenTickMilliseconds ?? 15000,
    heartbeatMilliseconds: options.heartbeatMilliseconds ?? 25000,
    maximumDesktopClients: options.maximumDesktopClients ?? 3,
    maximumPhoneClients: options.maximumPhoneClients ?? 2,
    slowClientBytes: options.slowClientBytes ?? 1024 * 1024,
    now: options.now ?? (() => new Date()),
  };
  const state: LiveState = {
    options: resolved,
    clients: new Map(),
    cache: new Map(),
    cachedAt: 0,
    tickTimer: undefined,
    summaryTimer: setInterval(() => logSummary(state), summaryWindowMilliseconds()),
    currentTick: undefined,
    isTickerRunning: false,
    isStopped: false,
    window: createWindow(),
  };
  state.summaryTimer.unref();
  liveState = state;
  log('live_events_started', {
    topics: Object.keys(resolved.readTopics),
    startedAt: resolved.startedAt,
    tickMilliseconds: resolved.tickMilliseconds,
    hiddenTickMilliseconds: resolved.hiddenTickMilliseconds,
    heartbeatMilliseconds: resolved.heartbeatMilliseconds,
    maximumDesktopClients: resolved.maximumDesktopClients,
    maximumPhoneClients: resolved.maximumPhoneClients,
    slowClientBytes: resolved.slowClientBytes,
    meaning: 'GET /api/events now streams snapshots and topic changes to the web client',
  });
  if (resolved.readTopics.needs === undefined) {
    log('live_events_needs_unwired', { meaning: 'the needs topic is not sent because no needs reader was given', action: 'wire the needs reader in main.ts once the attention story exports it' });
  }

  return { stop: () => stopState(state) };
}

function stopState(state: LiveState): void {
  if (state.isStopped) {
    return;
  }

  state.isStopped = true;
  state.isTickerRunning = false;
  clearTimeout(state.tickTimer);
  clearInterval(state.summaryTimer);
  for (const entry of state.clients.values()) {
    if (entry.stream !== undefined) {
      clearInterval(entry.stream.heartbeatTimer);
      entry.stream.response.end();
      entry.stream = undefined;
    }
  }

  state.clients.clear();
  if (liveState === state) {
    liveState = undefined;
  }

  log('live_events_stopped', { meaning: 'every stream was ended and the timers were cleared' });
}

function logSummary(state: LiveState): void {
  const window = state.window;
  if (window.ticks === 0 && state.clients.size === 0) {
    return;
  }

  log('live_events_summary', {
    clients: connectedStreams(state).length,
    ticks: window.ticks,
    averageTickMilliseconds: window.ticks === 0 ? 0 : Math.round(window.totalTickMilliseconds / window.ticks),
    maximumTickMilliseconds: Math.round(window.maximumTickMilliseconds),
    messagesByTopic: window.messagesByTopic,
    bytesByTopic: window.bytesByTopic,
    heartbeats: window.heartbeats,
    windowMilliseconds: summaryWindowMilliseconds(),
    meaning: 'one line per summary window: stream clients, tick cost and what was sent',
  });
  state.window = createWindow();
}

function writeToStream(state: LiveState, entry: ClientEntry, text: string, topic: string): void {
  const stream = entry.stream;
  if (stream === undefined) {
    return;
  }

  const bytes = Buffer.byteLength(text);
  stream.response.write(text);
  stream.messagesSent += 1;
  stream.bytesSent += bytes;
  state.window.messagesByTopic[topic] = (state.window.messagesByTopic[topic] ?? 0) + 1;
  state.window.bytesByTopic[topic] = (state.window.bytesByTopic[topic] ?? 0) + bytes;
}

function formatEvent(eventName: string, value: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(value)}\n\n`;
}

function broadcast(state: LiveState, topic: string, json: string): void {
  const text = `event: ${topic}\ndata: ${json}\n\n`;
  for (const entry of [...state.clients.values()]) {
    const stream = entry.stream;
    if (stream === undefined || !stream.hasSnapshot || stream.response.writableEnded || stream.response.destroyed) {
      continue;
    }

    if (stream.response.writableLength > state.options.slowClientBytes) {
      warn('live_events_client_dropped_slow', {
        clientId: entry.clientId,
        writableLength: stream.response.writableLength,
        slowClientBytes: state.options.slowClientBytes,
        meaning: 'the client does not read its stream fast enough',
        action: 'the stream is ended; the client reconnects and gets a fresh snapshot',
      });
      stream.response.destroy();
      continue;
    }

    writeToStream(state, entry, text, topic);
  }
}

async function performTick(state: LiveState): Promise<void> {
  const startedAt = performance.now();
  const readers = Object.entries(state.options.readTopics).filter((pair): pair is [string, TopicReader] => pair[1] !== undefined);
  const results = await Promise.allSettled(readers.map(async ([, reader]) => await reader()));
  if (!state.isStopped) {
    results.forEach((result, index) => {
      const topic = readers[index][0];
      if (result.status === 'rejected') {
        warnRepeating(`live-topic-${topic}`, 'live_events_topic_failed', {
          topic,
          errorName: result.reason instanceof Error ? result.reason.name : typeof result.reason,
          failure: String(result.reason),
          action: 'the last value stays; the other topics are still sent',
        });
        return;
      }

      clearRepeating(`live-topic-${topic}`);
      const json = JSON.stringify(result.value ?? null);
      if (state.cache.get(topic)?.json === json) {
        return;
      }

      state.cache.set(topic, { json, value: result.value ?? null });
      broadcast(state, topic, json);
    });
    state.cachedAt = state.options.now().getTime();
    pruneAbsentClients(state);
  }

  const milliseconds = performance.now() - startedAt;
  state.window.ticks += 1;
  state.window.totalTickMilliseconds += milliseconds;
  state.window.maximumTickMilliseconds = Math.max(state.window.maximumTickMilliseconds, milliseconds);
}

function runTick(state: LiveState): Promise<void> {
  if (state.currentTick === undefined) {
    state.currentTick = performTick(state).finally(() => {
      state.currentTick = undefined;
    });
  }

  return state.currentTick;
}

function nextTickMilliseconds(state: LiveState): number {
  const isAnyVisible = connectedStreams(state).some(entry => entry.isVisible);
  return isAnyVisible ? state.options.tickMilliseconds : state.options.hiddenTickMilliseconds;
}

function scheduleNextTick(state: LiveState): void {
  if (!state.isTickerRunning || state.isStopped) {
    return;
  }

  state.tickTimer = setTimeout(() => {
    void runTick(state).then(() => scheduleNextTick(state));
  }, nextTickMilliseconds(state));
  state.tickTimer.unref();
}

function startTicker(state: LiveState): void {
  if (state.isTickerRunning) {
    return;
  }

  state.isTickerRunning = true;
  log('live_events_ticker_started', { tickMilliseconds: state.options.tickMilliseconds, hiddenTickMilliseconds: state.options.hiddenTickMilliseconds, meaning: 'the first stream client connected, so the topic readers run on a timer' });
  scheduleNextTick(state);
}

function stopTickerWhenIdle(state: LiveState): void {
  if (connectedStreams(state).length > 0 || !state.isTickerRunning) {
    return;
  }

  state.isTickerRunning = false;
  clearTimeout(state.tickTimer);
  log('live_events_ticker_stopped', { meaning: 'the last stream client left, so no topic reader runs until a client connects' });
}

function pruneAbsentClients(state: LiveState): void {
  const nowMilliseconds = state.options.now().getTime();
  for (const [clientId, entry] of state.clients) {
    if (entry.stream === undefined && nowMilliseconds - entry.lastSeenAt > presencePruneMilliseconds) {
      state.clients.delete(clientId);
      log('live_presence_pruned', { clientId, kind: entry.kind, meaning: 'the client has no stream and was not seen for 10 minutes', action: 'its presence entry is dropped' });
    }
  }
}

function applyPresence(state: LiveState, entry: ClientEntry, change: { isVisible: boolean; hasFocus: boolean; kind: ClientKind }, isNewEntry = false): void {
  const nowMilliseconds = state.options.now().getTime();
  const isChanged = isNewEntry || entry.isVisible !== change.isVisible || entry.hasFocus !== change.hasFocus || entry.kind !== change.kind;
  const isBecomingVisible = entry.stream !== undefined && !entry.isVisible && change.isVisible && state.isTickerRunning && !state.isStopped;
  if (change.hasFocus || entry.hasFocus) {
    entry.lastFocusedAt = nowMilliseconds;
  }

  entry.isVisible = change.isVisible;
  entry.hasFocus = change.hasFocus;
  entry.kind = change.kind;
  entry.lastSeenAt = nowMilliseconds;
  if (isBecomingVisible && state.currentTick === undefined) {
    clearTimeout(state.tickTimer);
    void runTick(state).then(() => scheduleNextTick(state));
  }

  if (isChanged) {
    log('live_presence_changed', {
      clientId: entry.clientId,
      kind: entry.kind,
      isVisible: entry.isVisible,
      hasFocus: entry.hasFocus,
      connectedClients: connectedStreams(state).length,
      meaning: 'a web client changed whether it is visible or focused',
    });
  }
}

function createEntry(clientId: string, kind: ClientKind, nowMilliseconds: number): ClientEntry {
  return { clientId, kind, isVisible: true, hasFocus: false, lastFocusedAt: undefined, lastSeenAt: nowMilliseconds, stream: undefined };
}

function removeStream(state: LiveState, entry: ClientEntry, stream: StreamState): void {
  if (entry.stream !== stream) {
    return;
  }

  clearInterval(stream.heartbeatTimer);
  const nowMilliseconds = state.options.now().getTime();
  entry.stream = undefined;
  if (entry.hasFocus) {
    entry.lastFocusedAt = nowMilliseconds;
  }

  entry.lastSeenAt = nowMilliseconds;
  log('live_events_client_removed', {
    clientId: entry.clientId,
    kind: entry.kind,
    connectedSeconds: Math.round((performance.now() - stream.connectedAt) / 1000),
    messagesSent: stream.messagesSent,
    bytesSent: stream.bytesSent,
    meaning: 'the stream response closed',
  });
  applyPresence(state, entry, { isVisible: false, hasFocus: false, kind: entry.kind });
  stopTickerWhenIdle(state);
}

async function handleStream(request: Request, response: Response): Promise<void> {
  const state = liveState;
  if (state === undefined) {
    response.status(503).json({ error: notStartedError });
    return;
  }

  const clientId = request.query.client;
  if (typeof clientId !== 'string' || !clientIdPattern.test(clientId)) {
    response.status(400).json({ error: 'Query client must match ^[A-Za-z0-9-]{8,64}$' });
    return;
  }

  const queriedKind: ClientKind = request.query.kind === phoneKind ? phoneKind : desktopKind;
  const isVisible = request.query.visible !== '0';
  const existing = state.clients.get(clientId);
  const kind: ClientKind = existing?.kind ?? queriedKind;
  if (existing !== undefined && existing.kind !== queriedKind) {
    log(kindIgnoredEvent, { clientId, entryKind: existing.kind, postedKind: queriedKind, meaning: 'a stream connect named a different kind than the one fixed when the client entry was created', action: 'the kind stays as it was' });
  }

  if (existing?.stream !== undefined) {
    existing.stream.response.end();
    removeStream(state, existing, existing.stream);
  }

  const connectedDesktopClients = connectedStreams(state).filter(entry => entry.kind === desktopKind).length;
  const connectedPhoneClients = connectedStreams(state).filter(entry => entry.kind === phoneKind).length;
  const isOverLimit = kind === phoneKind ? connectedPhoneClients >= state.options.maximumPhoneClients : connectedDesktopClients >= state.options.maximumDesktopClients;
  if (isOverLimit) {
    warn('live_events_client_refused', {
      clientId,
      kind,
      connectedDesktopClients,
      connectedPhoneClients,
      maximumDesktopClients: state.options.maximumDesktopClients,
      maximumPhoneClients: state.options.maximumPhoneClients,
      meaning: 'too many streams of this kind are open',
      action: 'the request is refused with 429; the client retries later',
    });
    response.status(429).json({ error: 'Too many live streams are open.' });
    return;
  }

  const nowMilliseconds = state.options.now().getTime();
  const isNewEntry = !state.clients.has(clientId);
  const entry = state.clients.get(clientId) ?? createEntry(clientId, kind, nowMilliseconds);
  if (isNewEntry && state.clients.size >= maximumPresenceEntries) {
    pruneAbsentClients(state);
  }

  state.clients.set(clientId, entry);
  response.locals.longPollHeldSince = performance.now();
  response.status(200);
  response.setHeader('Content-Type', 'text/event-stream');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Connection', 'keep-alive');
  response.setHeader('X-Accel-Buffering', 'no');
  response.flushHeaders();
  response.write(`retry: ${retryMilliseconds}\n\n`);
  const stream: StreamState = {
    response,
    connectedAt: performance.now(),
    messagesSent: 0,
    bytesSent: 0,
    hasSnapshot: false,
    heartbeatTimer: setInterval(() => {
      if (stream.response.writableEnded) {
        return;
      }

      stream.response.write(': hb\n\n');
      stream.bytesSent += 6;
      state.window.heartbeats += 1;
    }, state.options.heartbeatMilliseconds),
  };
  stream.heartbeatTimer.unref();
  entry.stream = stream;
  response.on('close', () => removeStream(state, entry, stream));
  applyPresence(state, entry, { isVisible, hasFocus: entry.hasFocus, kind: entry.kind }, isNewEntry);
  log('live_events_client_added', { clientId, kind, isVisible, connectedClients: connectedStreams(state).length, meaning: 'a web client opened the live stream' });
  startTicker(state);

  const isCacheStale = state.cache.size === 0 || state.options.now().getTime() - state.cachedAt > state.options.tickMilliseconds;
  if (isCacheStale) {
    await runTick(state);
  }

  if (entry.stream !== stream || response.writableEnded || response.destroyed) {
    return;
  }

  const topics: Record<string, unknown> = {};
  for (const [topic, cached] of state.cache) {
    topics[topic] = cached.value;
  }

  writeToStream(state, entry, formatEvent('snapshot', { startedAt: state.options.startedAt, topics }), 'snapshot');
  stream.hasSnapshot = true;
}

function parsePresenceBody(body: unknown): { clientId: string; isVisible: boolean; hasFocus: boolean; kind: ClientKind | undefined } | undefined {
  if (typeof body !== 'object' || body === null) {
    return undefined;
  }

  const record = body as Record<string, unknown>;
  if (typeof record.clientId !== 'string' || !clientIdPattern.test(record.clientId) || typeof record.isVisible !== 'boolean' || typeof record.hasFocus !== 'boolean') {
    return undefined;
  }

  if (record.kind !== undefined && record.kind !== desktopKind && record.kind !== phoneKind) {
    return undefined;
  }

  return { clientId: record.clientId, isVisible: record.isVisible, hasFocus: record.hasFocus, kind: record.kind as ClientKind | undefined };
}

function handlePresencePost(request: Request, response: Response): void {
  const state = liveState;
  if (state === undefined) {
    response.status(503).json({ error: notStartedError });
    return;
  }

  const body = parsePresenceBody(request.body);
  if (body === undefined) {
    response.status(400).json({ error: 'Body must be { clientId: 8 to 64 letters, digits or hyphens, isVisible: boolean, hasFocus: boolean, kind?: desktop or phone }' });
    return;
  }

  pruneAbsentClients(state);
  let entry = state.clients.get(body.clientId);
  const isNewEntry = entry === undefined;
  if (entry === undefined) {
    if (state.clients.size >= maximumPresenceEntries) {
      response.status(429).json({ error: 'Too many presence entries.' });
      warn('live_presence_refused', { clientId: body.clientId, entries: state.clients.size, meaning: 'the presence map is full of clients that are connected or were seen recently', action: 'the report is refused with 429' });
      return;
    }

    entry = createEntry(body.clientId, body.kind ?? desktopKind, state.options.now().getTime());
    state.clients.set(body.clientId, entry);
  }

  if (!isNewEntry && body.kind !== undefined && body.kind !== entry.kind) {
    log(kindIgnoredEvent, { clientId: body.clientId, entryKind: entry.kind, postedKind: body.kind, meaning: 'a presence post named a different kind than the one fixed when the client entry was created', action: 'the kind stays as it was' });
  }

  applyPresence(state, entry, { isVisible: body.isVisible, hasFocus: body.hasFocus, kind: entry.kind }, isNewEntry);
  response.json({ ok: true });
}

export function readClientLastSeenAt(): Date | undefined {
  const state = liveState;
  if (state === undefined) {
    return undefined;
  }

  const entries = [...state.clients.values()];
  if (entries.some(entry => entry.stream !== undefined && entry.hasFocus)) {
    return state.options.now();
  }

  const timestamps = entries.map(entry => entry.lastFocusedAt).filter((timestamp): timestamp is number => timestamp !== undefined);
  return timestamps.length === 0 ? undefined : new Date(Math.max(...timestamps));
}

export function isClientPresent(withinMilliseconds: number): boolean {
  const state = liveState;
  if (state === undefined) {
    return false;
  }

  const nowMilliseconds = state.options.now().getTime();
  return [...state.clients.values()]
    .filter(entry => entry.kind === desktopKind)
    .some(entry => (entry.stream !== undefined && entry.hasFocus) || (entry.lastFocusedAt !== undefined && nowMilliseconds - entry.lastFocusedAt <= withinMilliseconds));
}

function handlePresenceGet(_request: Request, response: Response): void {
  const state = liveState;
  if (state === undefined) {
    response.status(503).json({ error: notStartedError });
    return;
  }

  response.json({
    isPresent: isClientPresent(60000),
    lastSeenAt: readClientLastSeenAt()?.toISOString() ?? null,
    clients: [...state.clients.values()].map(entry => ({
      clientId: entry.clientId,
      kind: entry.kind,
      isVisible: entry.isVisible,
      hasFocus: entry.hasFocus,
      isConnected: entry.stream !== undefined,
      lastFocusedAt: entry.lastFocusedAt === undefined ? null : new Date(entry.lastFocusedAt).toISOString(),
    })),
  });
}

export function registerEventRoutes(mount: Express | Router): void {
  const router = mount as Router;
  router.get('/api/events', (request, response) => {
    void handleStream(request, response);
  });
  router.post('/api/events/presence', handlePresencePost);
  router.get('/api/events/presence', handlePresenceGet);
}
