import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createNotificationStore } from '../src/server/notificationStore.ts';
import type { OpenEvent } from '../src/server/notifier.ts';
import { buildSlackLine, planSlack, slackLineMaximumCharacters, slackSendsPerHour } from '../src/server/slackQueue.ts';

const delaySeconds = 120;
const openedAt = Date.parse('2026-01-01T00:00:00.000Z');
const enabledSettings = { isEnabled: true, target: 'U0SAMPLE01', delaySeconds };

function gateEvent(key: string, text = '3 plan approval'): OpenEvent {
  return { key, kind: 'gate', story: 'sample-story', sessionId: 'sample-session', text };
}

function storeWithEvents(...events: OpenEvent[]) {
  const store = createNotificationStore({ dataFolder: join(tmpdir(), 'aihub-slack-queue-never-written'), port: 4998 });
  for (const event of events) {
    store.add(event.key, new Date(openedAt).toISOString(), false);
  }

  return store;
}

test('planSlack_GateOpenBeforeDelay_SendsNothing', () => {
  const event = gateEvent('gate:sample-story:sample-run:aaaa');
  const store = storeWithEvents(event);

  const plan = planSlack([event], [], store, enabledSettings, openedAt + (delaySeconds - 1) * 1000);

  assert.deepEqual(plan.eventsToSend, []);
});

test('planSlack_GateResolvedWithinDelay_SendsNothing', () => {
  const event = gateEvent('gate:sample-story:sample-run:aaaa');
  const store = storeWithEvents(event);

  const plan = planSlack([], [], store, enabledSettings, openedAt + (delaySeconds + 1) * 1000);

  assert.deepEqual(plan.eventsToSend, []);
  assert.equal(store.get(event.key)?.slackAttemptedAt, undefined);
});

test('planSlack_GateOpenPastDelay_SendsItOnce', () => {
  const event = gateEvent('gate:sample-story:sample-run:aaaa');
  const store = storeWithEvents(event);
  const dueAt = openedAt + delaySeconds * 1000;

  const firstPlan = planSlack([event], [], store, enabledSettings, dueAt);
  const secondPlan = planSlack([event], [], store, enabledSettings, dueAt + 5000);

  assert.deepEqual(firstPlan.eventsToSend, [event]);
  assert.equal(firstPlan.isOverflow, false);
  assert.deepEqual(secondPlan.eventsToSend, []);
});

test('planSlack_TwoEventsDueInOnePass_ReturnsOneMessage', () => {
  const firstEvent = gateEvent('gate:sample-story:sample-run:aaaa');
  const secondEvent = gateEvent('gate:other-story:sample-run:bbbb', '4 merge approval');
  const store = storeWithEvents(firstEvent, secondEvent);

  const plan = planSlack([firstEvent, secondEvent], [], store, enabledSettings, openedAt + delaySeconds * 1000);

  assert.deepEqual(plan.eventsToSend, [firstEvent, secondEvent]);
  assert.equal(store.readFile().slackSendTimes.length, 1);
});

test('planSlack_TwentySendsInTheHour_ReturnsOverflowOnceThenNothing', () => {
  const now = openedAt + delaySeconds * 1000;
  const firstEvent = gateEvent('gate:sample-story:sample-run:aaaa');
  const secondEvent = gateEvent('gate:sample-story:sample-run:bbbb', '4 merge approval');
  const store = storeWithEvents(firstEvent, secondEvent);
  store.setSlackSendTimes(Array.from({ length: slackSendsPerHour }, () => new Date(now - 60 * 1000).toISOString()));

  const overflowPlan = planSlack([firstEvent], [], store, enabledSettings, now);
  const laterPlan = planSlack([secondEvent], [], store, enabledSettings, now + 1000);

  assert.equal(overflowPlan.isOverflow, true);
  assert.deepEqual(overflowPlan.eventsToSend, []);
  assert.equal(laterPlan.isOverflow, false);
  assert.deepEqual(laterPlan.eventsToSend, []);
  assert.equal(store.readFile().slackSendTimes.length, slackSendsPerHour);
});

test('planSlack_SlackOff_SendsNothing', () => {
  const event = gateEvent('gate:sample-story:sample-run:aaaa');
  const store = storeWithEvents(event);

  const plan = planSlack([event], [], store, { ...enabledSettings, isEnabled: false }, openedAt + delaySeconds * 1000);

  assert.deepEqual(plan.eventsToSend, []);
  assert.equal(plan.isOverflow, false);
});

test('planSlack_SlackOffWhenDue_NeverSendsAfterTurnedOn', () => {
  const event = gateEvent('gate:sample-story:sample-run:aaaa');
  const store = storeWithEvents(event);
  const dueAt = openedAt + delaySeconds * 1000;

  planSlack([event], [], store, { ...enabledSettings, isEnabled: false }, dueAt);
  const planAfterTurnedOn = planSlack([event], [], store, enabledSettings, dueAt + 5000);

  assert.deepEqual(planAfterTurnedOn.eventsToSend, []);
  assert.equal(store.get(event.key)?.slackSkipReason, 'slack_off');
});

test('buildSlackLine_LongText_CutsAt200Characters', () => {
  const line = buildSlackLine([gateEvent('gate:sample-story:sample-run:aaaa', 'word '.repeat(100))]);

  assert.equal(line.length, slackLineMaximumCharacters);
  assert.equal(line.startsWith('AiHub · sample-story · gate: word word'), true);
});

test('buildSlackLine_TokenInGateText_IsRedacted', () => {
  const line = buildSlackLine([gateEvent('gate:sample-story:sample-run:aaaa', 'approve with sk-abcdefghijklmnop1234 now')]);

  assert.equal(line.includes('sk-abcdefghijklmnop1234'), false);
  assert.equal(line.includes('[redacted]'), true);
});
