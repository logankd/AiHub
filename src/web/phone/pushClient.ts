import { postJson } from '../shared/api.ts';
import { isRemoteMode } from './remoteMode.ts';

export interface PushStatus {
  isAvailable: boolean;
  isOn: boolean;
  reason: string;
}

function describeWhyUnavailable(): string | undefined {
  if (!isRemoteMode()) {
    return 'Notifications work on the installed phone app only; this is not the phone page.';
  }

  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return 'This browser has no push support. On an iPhone, add AiHub to the Home Screen first and open it from there.';
  }

  if (Notification.permission === 'denied') {
    return 'Notifications are blocked for AiHub in the phone settings. Allow them there, then come back.';
  }

  return undefined;
}

function decodeKey(text: string): Uint8Array {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=');
  const raw = atob(padded);
  return Uint8Array.from(raw, character => character.charCodeAt(0));
}

async function readSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration('/');
  if (registration === undefined) {
    return null;
  }

  return await registration.pushManager.getSubscription();
}

export async function readPushStatus(): Promise<PushStatus> {
  const reason = describeWhyUnavailable();
  if (reason !== undefined) {
    return { isAvailable: false, isOn: false, reason };
  }

  try {
    const subscription = await readSubscription();
    return { isAvailable: true, isOn: subscription !== null && Notification.permission === 'granted', reason: '' };
  } catch (error) {
    console.warn('AiHub phone push: the subscription could not be read.', { reason: String(error) });
    return { isAvailable: true, isOn: false, reason: '' };
  }
}

export async function enablePush(): Promise<string> {
  const reason = describeWhyUnavailable();
  if (reason !== undefined) {
    return reason;
  }

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    return 'Permission was not given, so notifications stay off.';
  }

  try {
    const keyResponse = await fetch('/api/push/key');
    if (!keyResponse.ok) {
      return `The server has no push key (HTTP ${keyResponse.status}).`;
    }

    const { publicKey } = await keyResponse.json() as { publicKey: string };
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: decodeKey(publicKey) as BufferSource });
    const json = subscription.toJSON();
    const response = await postJson('/api/push/subscribe', { endpoint: json.endpoint, keys: json.keys });
    if (response.status !== 204) {
      await subscription.unsubscribe();
      return `The server refused the subscription (HTTP ${response.status}).`;
    }

    return 'Notifications are on.';
  } catch (error) {
    console.warn('AiHub phone push: switching on failed.', { reason: String(error) });
    return `Notifications could not be switched on: ${String(error)}`;
  }
}

export async function disablePush(): Promise<string> {
  try {
    await postJson('/api/push/unsubscribe', {});
    const subscription = await readSubscription();
    await subscription?.unsubscribe();
    return 'Notifications are off.';
  } catch (error) {
    console.warn('AiHub phone push: switching off failed.', { reason: String(error) });
    return `Notifications could not be switched off: ${String(error)}`;
  }
}

export function listenForNeedOpens(): void {
  if (!('serviceWorker' in navigator)) {
    return;
  }

  navigator.serviceWorker.addEventListener('message', event => {
    const message = event.data as { type?: unknown } | null;
    if (message?.type === 'open-need') {
      window.location.hash = '#/needs';
    }
  });
}
