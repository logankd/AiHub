import type { RemoteSettings } from './config.ts';
import type { NotificationStore } from './notificationStore.ts';
import type { OpenEvent } from './notifier.ts';
import { buildPushPayload } from './pushSender.ts';
import type { PushPayload } from './pushSender.ts';

export type NotifyChannel = 'push' | 'slack';

export interface ChannelInput {
  remote: RemoteSettings | undefined;
  subscriptionCount: number;
}

export interface ChannelReading {
  channel: NotifyChannel;
  subscriptions: number;
  reason: string;
}

export interface PushPlanState {
  isDeskPresent: boolean;
  count: number;
}

export interface PlannedPush {
  event: OpenEvent;
  payload: PushPayload;
}

export interface PushPlan {
  pushes: PlannedPush[];
  held: OpenEvent[];
  capped: OpenEvent[];
  isStoreChanged: boolean;
}

export type PushPlanStore = Pick<NotificationStore, 'get' | 'readFile' | 'markSlackAttempted' | 'setSlackSendTimes'>;

export const pushSendsPerHour = 20;
export const pushAttemptedReason = 'push';
const hourMilliseconds = 3600 * 1000;
const capReason = 'hourly_cap';

export function readChannel(input: ChannelInput): ChannelReading {
  if (input.remote === undefined) {
    return { channel: 'slack', subscriptions: input.subscriptionCount, reason: 'no_remote_config' };
  }

  if (input.remote.push?.isEnabled === false) {
    return { channel: 'slack', subscriptions: input.subscriptionCount, reason: 'push_disabled_in_config' };
  }

  if (input.subscriptionCount === 0) {
    return { channel: 'slack', subscriptions: 0, reason: 'no_phone_subscribed' };
  }

  return { channel: 'push', subscriptions: input.subscriptionCount, reason: 'phone_subscribed' };
}

export function planPush(openEvents: OpenEvent[], sessionLostEvents: OpenEvent[], store: PushPlanStore, state: PushPlanState, now: number): PushPlan {
  const nowIso = new Date(now).toISOString();
  const file = store.readFile();
  let isStoreChanged = false;

  const recentSendTimes = file.slackSendTimes.filter(sendTime => now - Date.parse(sendTime) < hourMilliseconds);
  if (recentSendTimes.length !== file.slackSendTimes.length) {
    store.setSlackSendTimes(recentSendTimes);
    isStoreChanged = true;
  }

  const dueEvents: OpenEvent[] = [];
  for (const event of [...openEvents, ...sessionLostEvents]) {
    const stored = store.get(event.key);
    if (stored === undefined || stored.isBaseline || stored.slackAttemptedAt !== undefined) {
      continue;
    }

    dueEvents.push(event);
  }

  if (dueEvents.length === 0) {
    return { pushes: [], held: [], capped: [], isStoreChanged };
  }

  if (state.isDeskPresent) {
    return { pushes: [], held: dueEvents, capped: [], isStoreChanged };
  }

  const pushes: PlannedPush[] = [];
  const capped: OpenEvent[] = [];
  const sendTimes = [...recentSendTimes];
  for (const event of dueEvents) {
    if (sendTimes.length >= pushSendsPerHour) {
      store.markSlackAttempted(event.key, nowIso, capReason);
      capped.push(event);
      continue;
    }

    store.markSlackAttempted(event.key, nowIso, pushAttemptedReason);
    sendTimes.push(nowIso);
    pushes.push({ event, payload: buildPushPayload({ kind: event.kind, id: event.key, count: state.count }) });
  }

  store.setSlackSendTimes(sendTimes);
  return { pushes, held: [], capped, isStoreChanged: true };
}
