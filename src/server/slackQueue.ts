import type { SlackSettings } from './config.ts';
import type { NotificationStore } from './notificationStore.ts';
import type { OpenEvent } from './notifier.ts';
import { redactSecrets } from './redact.ts';

export interface SlackPlan {
  eventsToSend: OpenEvent[];
  isOverflow: boolean;
  isStoreChanged: boolean;
}

export type SlackPlanStore = Pick<NotificationStore, 'get' | 'readFile' | 'markSlackAttempted' | 'setSlackSendTimes' | 'setOverflowSent'>;

export const slackLinePrefix = 'AiHub · ';
export const slackOverflowLine = `${slackLinePrefix}more waiting, see AiHub`;
export const slackLineMaximumCharacters = 200;
export const slackSendsPerHour = 20;
const hourMilliseconds = 3600 * 1000;
const slackOffReason = 'slack_off';
const capReason = 'hourly_cap';
const noStoryLabel = 'chat';

export function planSlack(openEvents: OpenEvent[], sessionLostEvents: OpenEvent[], store: SlackPlanStore, settings: SlackSettings, now: number): SlackPlan {
  const nowIso = new Date(now).toISOString();
  const file = store.readFile();
  let isStoreChanged = false;

  const recentSendTimes = file.slackSendTimes.filter(sendTime => now - Date.parse(sendTime) < hourMilliseconds);
  if (recentSendTimes.length !== file.slackSendTimes.length) {
    store.setSlackSendTimes(recentSendTimes);
    isStoreChanged = true;
  }

  if (recentSendTimes.length < slackSendsPerHour && file.isOverflowSent) {
    store.setOverflowSent(false);
    isStoreChanged = true;
  }

  const dueEvents: OpenEvent[] = [];
  for (const event of [...openEvents, ...sessionLostEvents]) {
    const stored = store.get(event.key);
    if (stored === undefined || stored.isBaseline || stored.slackAttemptedAt !== undefined) {
      continue;
    }

    const delayMilliseconds = event.kind === 'session_lost' ? 0 : settings.delaySeconds * 1000;
    if (now - Date.parse(stored.notifiedAt) >= delayMilliseconds) {
      dueEvents.push(event);
    }
  }

  if (dueEvents.length === 0) {
    return { eventsToSend: [], isOverflow: false, isStoreChanged };
  }

  if (!settings.isEnabled) {
    for (const event of dueEvents) {
      store.markSlackAttempted(event.key, nowIso, slackOffReason);
    }

    return { eventsToSend: [], isOverflow: false, isStoreChanged: true };
  }

  if (recentSendTimes.length >= slackSendsPerHour) {
    for (const event of dueEvents) {
      store.markSlackAttempted(event.key, nowIso, capReason);
    }

    if (file.isOverflowSent) {
      return { eventsToSend: [], isOverflow: false, isStoreChanged: true };
    }

    store.setOverflowSent(true);
    return { eventsToSend: [], isOverflow: true, isStoreChanged: true };
  }

  for (const event of dueEvents) {
    store.markSlackAttempted(event.key, nowIso);
  }

  store.setSlackSendTimes([...recentSendTimes, nowIso]);
  return { eventsToSend: dueEvents, isOverflow: false, isStoreChanged: true };
}

export function buildSlackLine(events: OpenEvent[]): string {
  const parts = events.map(event => {
    const label = event.story ?? noStoryLabel;
    if (event.kind === 'session_lost') {
      return `${label} · session lost`;
    }

    return `${label} · ${event.kind}: ${event.text}`;
  });

  const oneLine = `${slackLinePrefix}${parts.join(' | ')}`.replace(/\s*[\r\n]+\s*/g, ' ');
  return redactSecrets(oneLine).slice(0, slackLineMaximumCharacters);
}
