import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { buildPushPayload, sendPush } from '../src/server/pushSender.ts';
import { createPushStore, isAllowedPushEndpoint } from '../src/server/pushStore.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const validKeys = { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' };

let tempLogFolder: TempLogFolder;
const folders: string[] = [];

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-push-store-test-');
});

after(async () => {
  for (const folder of folders) {
    rmSync(folder, { recursive: true, force: true });
  }

  await tempLogFolder.restore();
});

function createStore() {
  const folder = mkdtempSync(join(tmpdir(), 'aihub-push-'));
  folders.push(folder);
  return { folder, store: createPushStore({ keysPath: join(folder, 'keys.json'), subscriptionsPath: join(folder, 'subscriptions.json'), host: 'aihub.example.ts.net' }) };
}

test('isAllowedPushEndpoint_AppleGoogleMozillaHttps_True', () => {
  assert.equal(isAllowedPushEndpoint('https://web.push.apple.com/abc'), true);
  assert.equal(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc'), true);
  assert.equal(isAllowedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc'), true);
});

test('isAllowedPushEndpoint_OtherHost_False', () => {
  assert.equal(isAllowedPushEndpoint('https://example.com/push'), false);
});

test('isAllowedPushEndpoint_Http_False', () => {
  assert.equal(isAllowedPushEndpoint('http://fcm.googleapis.com/x'), false);
});

test('isAllowedPushEndpoint_IpLiteral_False', () => {
  assert.equal(isAllowedPushEndpoint('https://127.0.0.1/x'), false);
  assert.equal(isAllowedPushEndpoint('https://[::1]/x'), false);
});

test('isAllowedPushEndpoint_LookalikeSuffix_False', () => {
  assert.equal(isAllowedPushEndpoint('https://push.apple.com.evil.example/x'), false);
  assert.equal(isAllowedPushEndpoint('https://evilpush.apple.com.example/x'), false);
});

test('isAllowedPushEndpoint_WithPort_False', () => {
  assert.equal(isAllowedPushEndpoint('https://fcm.googleapis.com:4435/x'), false);
});

test('isAllowedPushEndpoint_WithCredentials_False', () => {
  assert.equal(isAllowedPushEndpoint('https://user:pass@fcm.googleapis.com/x'), false);
});

test('buildPushPayload_Event_HasOnlyKindIdCount', () => {
  const payload = buildPushPayload({ kind: 'gate', id: 'need-1', count: 2, storyText: 'secret' } as { kind: 'gate'; id: string; count: number });

  assert.deepEqual(Object.keys(payload).sort(), ['count', 'id', 'kind']);
});

test('createPushStore_Keys_PersistAcrossReopenAndPublicKeyIsBase64Url', async () => {
  const { folder, store } = createStore();
  const publicKey = store.readPublicKey();
  await new Promise(resolve => setTimeout(resolve, 100));

  const reopened = createPushStore({ keysPath: join(folder, 'keys.json'), subscriptionsPath: join(folder, 'subscriptions.json'), host: 'aihub.example.ts.net' });

  assert.match(publicKey, /^[A-Za-z0-9_-]{87}$/);
  assert.equal(reopened.readPublicKey(), publicKey);
  assert.equal(reopened.readVapidDetails().subject, 'https://aihub.example.ts.net');
});

test('subscribe_LocalhostEndpoint_RefusedAndNothingStored', async () => {
  const { store } = createStore();

  const result = await store.subscribe('device-1', { endpoint: 'https://127.0.0.1:4435/api/shutdown', keys: validKeys });

  assert.deepEqual(result, { refusal: 'endpoint_not_allowed', endpointHost: '127.0.0.1:4435' });
  assert.equal(store.list().length, 0);
});

test('subscribe_SecondCallSameDevice_ReplacesTheFirst', async () => {
  const { folder, store } = createStore();

  await store.subscribe('device-1', { endpoint: 'https://fcm.googleapis.com/fcm/send/one', keys: validKeys });
  await store.subscribe('device-1', { endpoint: 'https://fcm.googleapis.com/fcm/send/two', keys: validKeys });

  assert.equal(store.list().length, 1);
  assert.equal(store.find('device-1')?.endpoint, 'https://fcm.googleapis.com/fcm/send/two');
  assert.equal((JSON.parse(readFileSync(join(folder, 'subscriptions.json'), 'utf8')) as { subscriptions: unknown[] }).subscriptions.length, 1);
});

test('sendPush_Gone410_RemovesSubscription', async () => {
  const { store } = createStore();
  await store.subscribe('device-1', { endpoint: 'https://fcm.googleapis.com/fcm/send/one', keys: validKeys });
  const subscription = store.find('device-1')!;

  const outcome = await sendPush(store, subscription, { kind: 'gate', id: 'need-1', count: 1 }, async () => {
    throw Object.assign(new Error('gone'), { statusCode: 410 });
  });

  assert.equal(outcome, 'removed');
  assert.equal(store.find('device-1'), undefined);
});

test('sendPush_SubscriptionAlreadyRemoved_SkipsTheSend', async () => {
  const { store } = createStore();
  await store.subscribe('device-1', { endpoint: 'https://fcm.googleapis.com/fcm/send/one', keys: validKeys });
  const subscription = store.find('device-1')!;
  await store.remove('device-1', 'test');
  let sendCount = 0;

  const outcome = await sendPush(store, subscription, { kind: 'gate', id: 'need-1', count: 1 }, async () => {
    sendCount += 1;
  });

  assert.equal(outcome, 'skipped');
  assert.equal(sendCount, 0);
});
