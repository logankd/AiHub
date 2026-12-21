import { join } from 'node:path';
import { isWaitingForPanel, sha256Hex } from './agentComms.ts';
import type { AgentCommsStore, RequestView } from './agentComms.ts';
import * as config from './config.ts';
import * as diagnostics from './diagnostics.ts';
import { listChats } from './hostedChats.ts';
import type { HostedChatRow } from './hostedChats.ts';
import { createNotificationStore, defaultPort } from './notificationStore.ts';
import type { NotificationStore } from './notificationStore.ts';
import type { ChannelReading, PlannedPush, planPush } from './pushQueue.ts';
import type { PushPayload, SendOutcome } from './pushSender.ts';
import { redactSecrets } from './redact.ts';
import { logEvidence, logRunEvent, readRunId } from './runLog.ts';
import { buildSlackLine, planSlack, slackOverflowLine } from './slackQueue.ts';
import type { SlackPlan } from './slackQueue.ts';
import * as slackSender from './slackSender.ts';
import type { SlackSendResult } from './slackSender.ts';
import { listSessionsShared } from './sources/claudeSource.ts';
import * as stories from './stories.ts';
import { noGateValues } from './storyAlerts.ts';

export type NotificationKind = 'gate' | 'request' | 'session_lost';

export interface OpenEvent {
  key: string;
  kind: NotificationKind;
  story?: string;
  sessionId: string;
  text: string;
}

export interface NotificationView extends OpenEvent {
  notifiedAt: string;
}

export interface GateInput {
  story: string;
  runId: string;
  gate: string;
  sessionId: string;
}

export interface RequestInput {
  story: string;
  sessionId: string;
  agentLabel: string;
  request: RequestView;
}

export interface SessionLostInput {
  story: string;
  sessionId: string;
}

export interface OpenSnapshot {
  gates: GateInput[];
  chatRows: HostedChatRow[];
  requests: RequestInput[];
}

export interface PushDelivery {
  deviceId: string;
  endpointHost: string;
  outcome: SendOutcome;
}

export interface PresenceReading {
  isDeskPresent: boolean;
  anyClientLastSeenAt: string | undefined;
}

export interface PushChannelHooks {
  readChannel: () => ChannelReading;
  planPush: typeof planPush;
  sendPush: (payload: PushPayload) => Promise<PushDelivery[]>;
  readPresence?: () => PresenceReading;
}

interface CollectedState {
  openEvents: OpenEvent[];
  sessionLostEvents: SessionLostInput[];
  storyById: Map<string, stories.StoryState>;
}

interface NotifierOverrides {
  store?: NotificationStore;
  collect?: (commsStore: AgentCommsStore, sessionLostInputs: SessionLostInput[]) => Promise<CollectedState>;
  sendSlack?: typeof slackSender.send;
}

const pushTimerMilliseconds = 30000;
let pushChannel: PushChannelHooks | undefined;
let lastLoggedChannel: ChannelReading | undefined;
let hasLoggedMissingPresence = false;
const heldLoggedKeys = new Set<string>();
const hashCharacters = 16;
const staleGapMilliseconds = 5000;
const sessionLostByStory = new Map<string, SessionLostInput>();
let notificationStore: NotificationStore | undefined;
let passChain: Promise<unknown> = Promise.resolve();
let lastPassEndedAt = 0;
let isSlackSending = false;
let openViews: NotificationView[] = [];
let latestOpenEvents: OpenEvent[] = [];

function hashText(text: string): string {
  return sha256Hex(text).slice(0, hashCharacters);
}

export function listOpenEvents(snapshot: OpenSnapshot): OpenEvent[] {
  const events: OpenEvent[] = [];
  const gateStories = new Set<string>();

  for (const gateInput of snapshot.gates) {
    gateStories.add(gateInput.story);
    events.push({
      key: `gate:${gateInput.story}:${gateInput.runId}:${hashText(gateInput.gate)}`,
      kind: 'gate',
      story: gateInput.story,
      sessionId: gateInput.sessionId,
      text: redactSecrets(gateInput.gate),
    });
  }

  for (const row of snapshot.chatRows) {
    if (row.lastLine !== 'waiting' || row.sessionId === undefined || row.waitingText === undefined) {
      continue;
    }

    if (row.story !== undefined && gateStories.has(row.story.id)) {
      continue;
    }

    events.push({
      key: `gate:chat:${row.sessionId}:${hashText(row.waitingText)}`,
      kind: 'gate',
      story: row.story?.id,
      sessionId: row.sessionId,
      text: redactSecrets(row.waitingText),
    });
  }

  for (const requestInput of snapshot.requests) {
    if (!isWaitingForPanel(requestInput.request)) {
      continue;
    }

    const whatLine = requestInput.request.text.split('\n')[0].replace(/^what:\s*/, '');
    events.push({
      key: `request:${requestInput.request.requestId}`,
      kind: 'request',
      story: requestInput.story,
      sessionId: requestInput.sessionId,
      text: redactSecrets(`${requestInput.agentLabel} wants ${requestInput.request.requestKind}: ${whatLine}`),
    });
  }

  return events;
}

export function buildSessionLostEvent(sessionLostInput: SessionLostInput): OpenEvent {
  return { key: `session_lost:${sessionLostInput.sessionId}`, kind: 'session_lost', story: sessionLostInput.story, sessionId: sessionLostInput.sessionId, text: '' };
}

export function findNewEvents(openEvents: OpenEvent[], sessionLostInputs: SessionLostInput[], store: Pick<NotificationStore, 'has'>): OpenEvent[] {
  const sessionLostEvents = sessionLostInputs.map(buildSessionLostEvent);
  const seenKeys = new Set<string>();
  const newEvents: OpenEvent[] = [];
  for (const event of [...openEvents, ...sessionLostEvents]) {
    if (store.has(event.key) || seenKeys.has(event.key)) {
      continue;
    }

    seenKeys.add(event.key);
    newEvents.push(event);
  }

  return newEvents;
}

async function sendSlackMessage(slackPlan: SlackPlan, target: string, storyById: Map<string, stories.StoryState>, overrides: NotifierOverrides | undefined): Promise<void> {
  const text = slackPlan.isOverflow ? slackOverflowLine : buildSlackLine(slackPlan.eventsToSend);
  const eventKeys = slackPlan.eventsToSend.map(event => event.key);
  const storyIds = [...new Set(slackPlan.eventsToSend.flatMap(event => (event.story === undefined ? [] : [event.story])))];
  let result: SlackSendResult;
  try {
    result = await (overrides?.sendSlack ?? slackSender.send)({ target, text, caller: 'notifier' });
  } catch (error) {
    result = { isSuccess: false, reasons: [`the sender could not run: ${String(error)}`] };
  }

  const details = { keys: eventKeys, isOverflow: slackPlan.isOverflow, text, costUsd: result.costUsd, durationMs: result.durationMs };
  if (!result.isSuccess) {
    diagnostics.warn('slack_send_failed', { ...details, reasons: result.reasons, action: 'no retry; the events were marked attempted before the send' });
  }

  for (const storyId of storyIds) {
    const story = storyById.get(storyId);
    if (story === undefined) {
      continue;
    }

    const storyFolder = join(story.root, story.id);
    if (result.isSuccess) {
      await logEvidence(storyFolder, story.id, 'notification_slack', details, { ...details, story: story.id, reason: 'one Slack direct message was sent for the events listed in keys' });
    } else {
      try {
        await logRunEvent(storyFolder, story.id, 'aihub', 'error', { text: 'the Slack notification could not be sent', reasons: result.reasons, keys: eventKeys });
      } catch (error) {
        diagnostics.warn('slack_send_failed_log_failed', { storyFolder, story: story.id, reason: String(error), action: 'the failure is in the server log only' });
      }
    }
  }
}

function logChannelIfChanged(reading: ChannelReading): void {
  if (lastLoggedChannel?.channel === reading.channel && lastLoggedChannel.subscriptions === reading.subscriptions) {
    return;
  }

  lastLoggedChannel = reading;
  diagnostics.log('notify_channel', { channel: reading.channel, subscriptions: reading.subscriptions, reason: reading.reason, meaning: reading.channel === 'push' ? 'new gates, requests and lost sessions go to the paired phones as push; no Slack direct message is sent for them' : 'new gates, requests and lost sessions go to Slack direct messages as before' });
}

function readPresenceNow(hooks: PushChannelHooks): PresenceReading {
  if (hooks.readPresence === undefined) {
    if (!hasLoggedMissingPresence) {
      hasLoggedMissingPresence = true;
      diagnostics.warn('push_presence_reader_missing', { meaning: 'no desk presence reader is wired, so the desk counts as not present', action: 'push is sent without the one-minute desk hold' });
    }

    return { isDeskPresent: false, anyClientLastSeenAt: undefined };
  }

  return hooks.readPresence();
}

function logPushDeliveries(event: OpenEvent, deliveries: PushDelivery[]): void {
  for (const delivery of deliveries) {
    const details = { kind: event.kind, key: event.key, deviceId: delivery.deviceId, endpointHost: delivery.endpointHost, status: delivery.outcome };
    if (delivery.outcome === 'sent') {
      diagnostics.log('push_sent', { ...details, meaning: 'one push for this event left for the phone with ids only' });
    } else if (delivery.outcome === 'failed') {
      diagnostics.warn('push_failed', { ...details, action: 'not retried; the need stays on the Needs list' });
    } else {
      diagnostics.log('push_not_delivered', { ...details, meaning: 'the subscription was removed, replaced or refused before or during the send', action: 'not retried; with no subscription left the next pass falls back to Slack' });
    }
  }
}

async function sendPlannedPushes(hooks: PushChannelHooks, pushes: PlannedPush[]): Promise<void> {
  for (const { event, payload } of pushes) {
    try {
      logPushDeliveries(event, await hooks.sendPush(payload));
    } catch (error) {
      diagnostics.warn('push_failed', { kind: event.kind, key: event.key, reason: String(error), action: 'not retried; the need stays on the Needs list' });
    }
  }
}

async function runPushStep(hooks: PushChannelHooks, store: NotificationStore, openEvents: OpenEvent[], sessionLostEvents: OpenEvent[]): Promise<void> {
  const presence = readPresenceNow(hooks);
  const pushPlan = hooks.planPush(openEvents, sessionLostEvents, store, { isDeskPresent: presence.isDeskPresent, count: openEvents.length }, Date.now());
  for (const event of pushPlan.held) {
    if (!heldLoggedKeys.has(event.key)) {
      heldLoggedKeys.add(event.key);
      diagnostics.log('push_held', { kind: event.kind, key: event.key, reason: 'desk_present', isClientPresent: presence.isDeskPresent, anyClientLastSeenAt: presence.anyClientLastSeenAt ?? null, meaning: 'the desk had focus within the last minute, so this event waits unmarked and is sent once the desk has been away for a minute and the event is still open' });
    }
  }

  for (const event of pushPlan.capped) {
    diagnostics.warn('push_failed', { kind: event.kind, key: event.key, reason: 'hourly_cap', action: 'not retried; the need stays on the Needs list' });
  }

  if (pushPlan.isStoreChanged) {
    await store.save();
  }

  if (pushPlan.pushes.length > 0) {
    void sendPlannedPushes(hooks, pushPlan.pushes);
  }
}

async function collectOpenState(commsStore: AgentCommsStore, sessionLostInputs: SessionLostInput[]): Promise<CollectedState> {
  for (const sessionLostInput of sessionLostInputs) {
    sessionLostByStory.set(sessionLostInput.story, sessionLostInput);
  }

  const [storyList, sessions, chatRows] = await Promise.all([stories.listStories(), listSessionsShared(), listChats()]);
  const liveSessionIds = new Set(sessions.map(session => session.sessionId));
  const storyById = new Map(storyList.map(story => [story.id, story]));

  for (const [storyId, sessionLostInput] of [...sessionLostByStory]) {
    if (liveSessionIds.has(sessionLostInput.sessionId) || storyById.get(storyId)?.session !== sessionLostInput.sessionId) {
      sessionLostByStory.delete(storyId);
    }
  }

  const gates: GateInput[] = [];
  const requests: RequestInput[] = [];
  for (const story of storyList.filter(candidate => !candidate.isDone)) {
    const storyFolder = join(story.root, story.id);
    if (!noGateValues.has(story.gate)) {
      try {
        gates.push({ story: story.id, runId: await readRunId(storyFolder), gate: story.gate, sessionId: story.session });
      } catch (error) {
        diagnostics.detail('notifier_gate_skipped', { story: story.id, storyFolder, reason: String(error), action: 'a gate without a readable Run: line cannot be logged, so it is not notified' });
      }
    }

    const waitingRequests = (await commsStore.listRequests({ story: story.id, folder: storyFolder })).filter(isWaitingForPanel);
    if (waitingRequests.length > 0) {
      const agentById = new Map((await commsStore.listAgents(story.id)).map(agent => [agent.agentId, agent]));
      for (const request of waitingRequests) {
        const agent = agentById.get(request.from);
        requests.push({ story: story.id, sessionId: story.session, agentLabel: agent?.label || agent?.role || request.from, request });
      }
    }
  }

  const openEvents = listOpenEvents({ gates, chatRows, requests });
  return { openEvents, sessionLostEvents: [...sessionLostByStory.values()], storyById };
}

async function runPassNow(commsStore: AgentCommsStore, sessionLostInputs: SessionLostInput[], overrides: NotifierOverrides | undefined): Promise<void> {
  const dataFolder = join(import.meta.dirname, '..', '..', 'data');
  const store = overrides?.store ?? (notificationStore ??= createNotificationStore({ dataFolder, port: Number(process.env.AIHUB_PORT ?? defaultPort) }));
  const { openEvents, sessionLostEvents, storyById } = await (overrides?.collect ?? collectOpenState)(commsStore, sessionLostInputs);
  latestOpenEvents = openEvents;
  const nowIso = new Date().toISOString();

  if (store.isFresh) {
    for (const event of findNewEvents(openEvents, sessionLostEvents, store)) {
      store.add(event.key, nowIso, true);
    }

    await store.save();
    diagnostics.log('notifier_baseline', { storedCount: Object.keys(store.readFile().events).length, reason: 'no notification file existed, so everything open now is stored as baseline and not notified' });
    openViews = [];
    return;
  }

  const openKeys = new Set([...openEvents, ...sessionLostEvents.map(buildSessionLostEvent)].map(event => event.key));
  const prunedCount = store.pruneClosed(openKeys, Date.now());
  const newEvents = findNewEvents(openEvents, sessionLostEvents, store);
  for (const event of newEvents) {
    const story = event.story === undefined ? undefined : storyById.get(event.story);
    const details = { notificationKind: event.kind, key: event.key, text: event.text };
    if (story === undefined) {
      diagnostics.log('notification', { ...details, sessionId: event.sessionId, reason: 'no story, so there is no run log; the server log and the API are the only record' });
    } else {
      await logEvidence(join(story.root, story.id), story.id, 'notification', details, { ...details, story: story.id, sessionId: event.sessionId, reason: 'a gate, panel request or lost session was found open that was not notified before' });
    }

    store.add(event.key, nowIso, false);
  }

  if (prunedCount > 0) {
    diagnostics.log('notifier_pruned', { prunedCount, reason: 'closed notification keys older than 30 days were dropped from the store' });
  }

  if (newEvents.length > 0 || prunedCount > 0) {
    await store.save();
  }

  const channelReading = pushChannel === undefined ? undefined : pushChannel.readChannel();
  if (channelReading !== undefined) {
    logChannelIfChanged(channelReading);
  }

  if (pushChannel !== undefined && channelReading?.channel === 'push') {
    await runPushStep(pushChannel, store, openEvents, sessionLostEvents.map(buildSessionLostEvent));
  } else if (!isSlackSending) {
    const slackSettings = config.readSlackSettings((await config.readConfig()).config);
    const slackPlan = planSlack(openEvents, sessionLostEvents.map(buildSessionLostEvent), store, slackSettings, Date.now());
    if (slackPlan.isStoreChanged) {
      await store.save();
    }

    if (slackPlan.eventsToSend.length > 0 || slackPlan.isOverflow) {
      isSlackSending = true;
      void sendSlackMessage(slackPlan, slackSettings.target, storyById, overrides).finally(() => {
        isSlackSending = false;
      });
    }
  }

  const stored = store.readFile().events;
  openViews = [...openEvents, ...sessionLostEvents.map(buildSessionLostEvent)]
    .filter(event => stored[event.key] !== undefined && !stored[event.key].isBaseline)
    .map(event => ({ ...event, notifiedAt: stored[event.key].notifiedAt }));
}

export function runPass(commsStore: AgentCommsStore, sessionLostInputs: SessionLostInput[] = [], overrides?: NotifierOverrides): Promise<void> {
  const pass = passChain.then(() => runPassNow(commsStore, sessionLostInputs, overrides));
  passChain = pass.then(
    () => {
      lastPassEndedAt = Date.now();
    },
    () => {
      lastPassEndedAt = Date.now();
    },
  );
  return pass;
}

export async function runPassIfStale(commsStore: AgentCommsStore): Promise<void> {
  if (Date.now() - lastPassEndedAt > staleGapMilliseconds) {
    await runPass(commsStore);
  }
}

export function setPushChannel(hooks: PushChannelHooks | undefined): void {
  pushChannel = hooks;
  lastLoggedChannel = undefined;
  heldLoggedKeys.clear();
}

export function startPushTimer(commsStore: AgentCommsStore, intervalMilliseconds: number = pushTimerMilliseconds): NodeJS.Timeout {
  diagnostics.log('notify_timer_started', { intervalMilliseconds, meaning: 'while the phone listener runs, a pass is started on this timer whenever the channel is push, so a push leaves even with no desk tab or phone stream open' });
  return setInterval(() => {
    const hooks = pushChannel;
    if (hooks === undefined) {
      return;
    }

    const reading = hooks.readChannel();
    logChannelIfChanged(reading);
    if (reading.channel !== 'push') {
      return;
    }

    runPassIfStale(commsStore).catch(error => {
      diagnostics.warn('notify_timer_pass_failed', { reason: String(error), action: 'the next tick tries again' });
    });
  }, intervalMilliseconds).unref();
}

export function listOpenEventsNow(): OpenEvent[] {
  return latestOpenEvents;
}

export function listNotifications(): NotificationView[] {
  return openViews;
}
