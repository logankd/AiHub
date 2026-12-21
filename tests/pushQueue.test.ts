import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createNotificationStore } from '../src/server/notificationStore.ts';
import type { OpenEvent } from '../src/server/notifier.ts';
import { planPush, readChannel } from '../src/server/pushQueue.ts';

const dataFolder = mkdtempSync(join(tmpdir(), 'aihub-push-queue-'));
const nowMilliseconds = Date.parse('2026-12-21T10:00:00.000Z');
const remote = { host: 'desk.sample.ts.net', login: 'sample@example.com', port: 4318 };

after(() => {
  rmSync(dataFolder, { recursive: true, force: true });
});

function buildEvent(key: string): OpenEvent {
  return { key, kind: 'gate', story: 'sample-story', sessionId: 'sample-session', text: 'sample gate text that must not leave in a push' };
}

function buildStoreWithEvent(event: OpenEvent) {
  const store = createNotificationStore({ dataFolder, port: 1 });
  store.add(event.key, new Date(nowMilliseconds - 1000).toISOString(), false);
  return store;
}

test('planPush_NewGateDeskAway_OnePushWithIdsOnly', () => {
  const event = buildEvent('gate:sample-story:run:abc');
  const store = buildStoreWithEvent(event);

  const plan = planPush([event], [], store, { isDeskPresent: false, count: 1 }, nowMilliseconds);

  assert.equal(plan.pushes.length, 1);
  assert.deepEqual(plan.pushes[0].payload, { kind: 'gate', id: 'gate:sample-story:run:abc', count: 1 });
  assert.equal(store.get(event.key)?.slackAttemptedAt !== undefined, true);
  assert.equal(store.get(event.key)?.slackSkipReason, 'push');
});

test('planPush_DeskFocusedWithinMinute_HeldNotMarked', () => {
  const event = buildEvent('gate:sample-story:run:held');
  const store = buildStoreWithEvent(event);

  const plan = planPush([event], [], store, { isDeskPresent: true, count: 1 }, nowMilliseconds);

  assert.equal(plan.pushes.length, 0);
  assert.equal(plan.held.length, 1);
  assert.equal(store.get(event.key)?.slackAttemptedAt, undefined);
});

test('planPush_HeldThenDeskAway_Sent', () => {
  const event = buildEvent('gate:sample-story:run:later');
  const store = buildStoreWithEvent(event);

  planPush([event], [], store, { isDeskPresent: true, count: 1 }, nowMilliseconds);
  const plan = planPush([event], [], store, { isDeskPresent: false, count: 1 }, nowMilliseconds + 61000);

  assert.equal(plan.pushes.length, 1);
  assert.equal(plan.pushes[0].event.key, event.key);
});

test('readChannel_RemoteSetWithSubscription_Push', () => {
  const reading = readChannel({ remote, subscriptionCount: 2 });

  assert.equal(reading.channel, 'push');
  assert.equal(reading.subscriptions, 2);
});

test('readChannel_NoSubscription_Slack', () => {
  const reading = readChannel({ remote, subscriptionCount: 0 });

  assert.equal(reading.channel, 'slack');
  assert.equal(reading.reason, 'no_phone_subscribed');
});

test('readChannel_PushDisabled_Slack', () => {
  const reading = readChannel({ remote: { ...remote, push: { isEnabled: false } }, subscriptionCount: 1 });

  assert.equal(reading.channel, 'slack');
  assert.equal(reading.reason, 'push_disabled_in_config');
});
