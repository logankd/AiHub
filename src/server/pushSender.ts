import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import * as diagnostics from './diagnostics.ts';
import { isAllowedPushEndpoint } from './pushStore.ts';
import type { PushStore, PushSubscriptionRecord } from './pushStore.ts';

export type PushKind = 'gate' | 'request' | 'session_lost';

export interface PushPayload {
  kind: PushKind;
  id: string;
  count: number;
}

export type PushTransport = (subscription: PushSubscriptionRecord, payloadText: string) => Promise<void>;

export type SendOutcome = 'sent' | 'removed' | 'failed' | 'skipped';

const timeToLiveSeconds = 10 * 60;
const sendTimeoutMilliseconds = 10000;
const failuresBeforeRemoval = 5;
let hasLoggedMode = false;

export function buildPushPayload(event: { kind: PushKind; id: string; count: number }): PushPayload {
  return { kind: event.kind, id: event.id, count: event.count };
}

export function announcePushSenderMode(): void {
  if (hasLoggedMode) {
    return;
  }

  hasLoggedMode = true;
  const fakeFile = process.env.AIHUB_PUSH_FAKE_SEND;
  diagnostics.log('push_sender_mode', { mode: fakeFile === undefined ? 'real' : 'fake', fakeFile: fakeFile ?? null, meaning: fakeFile === undefined ? 'a push goes to the phone vendor service (Apple, Google or Mozilla) for real' : 'a push is appended to the fake file and nothing leaves this machine' });
}

export function readEndpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return '';
  }
}

function sendToFakeFile(fakeFile: string, subscription: PushSubscriptionRecord, payloadText: string): void {
  mkdirSync(dirname(fakeFile), { recursive: true });
  appendFileSync(fakeFile, `${JSON.stringify({ at: new Date().toISOString(), endpointHost: readEndpointHost(subscription.endpoint), deviceId: subscription.deviceId, payload: JSON.parse(payloadText) as unknown })}\n`);
}

function createRealTransport(store: PushStore): PushTransport {
  return async (subscription, payloadText) => {
    const webPush = (await import('web-push')).default;
    const vapid = store.readVapidDetails();
    await webPush.sendNotification({ endpoint: subscription.endpoint, keys: subscription.keys }, payloadText, {
      TTL: timeToLiveSeconds,
      urgency: 'high',
      timeout: sendTimeoutMilliseconds,
      vapidDetails: { subject: vapid.subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
    });
  };
}

export async function sendPush(store: PushStore, subscription: PushSubscriptionRecord, payload: PushPayload, transport?: PushTransport): Promise<SendOutcome> {
  announcePushSenderMode();
  const endpointHost = readEndpointHost(subscription.endpoint);
  const current = store.find(subscription.deviceId);
  if (current === undefined || current.endpoint !== subscription.endpoint) {
    diagnostics.log('push_send_skipped', { deviceId: subscription.deviceId, endpointHost, kind: payload.kind, id: payload.id, reason: 'subscription_gone', meaning: 'the subscription was removed or replaced after the send was planned, so nothing was sent' });
    return 'skipped';
  }

  if (!isAllowedPushEndpoint(subscription.endpoint)) {
    diagnostics.warn('push_send_skipped', { deviceId: subscription.deviceId, endpointHost, kind: payload.kind, id: payload.id, reason: 'endpoint_not_allowed', meaning: 'a stored endpoint is not on the allowed push services, so no request was made', action: 'the subscription was removed; the file may have been edited by hand' });
    await store.remove(subscription.deviceId, 'endpoint_not_allowed');
    return 'removed';
  }

  const payloadText = JSON.stringify(buildPushPayload(payload));
  const fakeFile = process.env.AIHUB_PUSH_FAKE_SEND;
  try {
    if (transport !== undefined) {
      await transport(subscription, payloadText);
    } else if (fakeFile !== undefined) {
      sendToFakeFile(fakeFile, subscription, payloadText);
    } else {
      await createRealTransport(store)(subscription, payloadText);
    }
  } catch (error) {
    const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
    if (statusCode === 404 || statusCode === 410) {
      diagnostics.log('push_send_gone', { deviceId: subscription.deviceId, endpointHost, statusCode, kind: payload.kind, id: payload.id, meaning: 'the push service says the phone unsubscribed or the subscription expired, so it was removed' });
      await store.remove(subscription.deviceId, `gone_${String(statusCode)}`);
      return 'removed';
    }

    const failures = await store.recordFailure(subscription.deviceId, subscription.endpoint);
    diagnostics.warn('push_send_failed', { deviceId: subscription.deviceId, endpointHost, statusCode: typeof statusCode === 'number' ? statusCode : null, reason: String(error), failures, failuresBeforeRemoval, kind: payload.kind, id: payload.id, action: failures >= failuresBeforeRemoval ? 'the subscription is removed after this many failures in a row' : 'the next event tries again' });
    if (failures >= failuresBeforeRemoval) {
      await store.remove(subscription.deviceId, 'too_many_failures');
      return 'removed';
    }

    return 'failed';
  }

  await store.recordSent(subscription.deviceId, subscription.endpoint, Date.now());
  diagnostics.log('push_sent', { deviceId: subscription.deviceId, endpointHost, kind: payload.kind, id: payload.id, count: payload.count, mode: transport === undefined && fakeFile !== undefined ? 'fake' : 'real', meaning: 'one push left this process, or was appended to the fake file' });
  return 'sent';
}
