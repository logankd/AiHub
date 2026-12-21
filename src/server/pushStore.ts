import { createECDH, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import * as diagnostics from './diagnostics.ts';

export interface PushKeys {
  p256dh: string;
  auth: string;
}

export interface PushSubscriptionRecord {
  deviceId: string;
  endpoint: string;
  keys: PushKeys;
  createdAt: string;
  lastSentAt: string | null;
  failures: number;
}

export interface VapidDetails {
  subject: string;
  publicKey: string;
  privateKey: string;
}

export type SubscribeRefusal = 'endpoint_not_allowed' | 'body_invalid' | 'subscription_limit';

export type SubscribeResult = { subscription: PushSubscriptionRecord } | { refusal: SubscribeRefusal; endpointHost: string };

export interface PushStore {
  readPublicKey: () => string;
  readVapidDetails: () => VapidDetails;
  subscribe: (deviceId: string, input: { endpoint: unknown; keys: unknown }) => Promise<SubscribeResult>;
  find: (deviceId: string) => PushSubscriptionRecord | undefined;
  list: () => PushSubscriptionRecord[];
  remove: (deviceId: string, reason: string) => Promise<boolean>;
  recordSent: (deviceId: string, endpoint: string, at: number) => Promise<void>;
  recordFailure: (deviceId: string, endpoint: string) => Promise<number>;
}

interface PushStoreOptions {
  keysPath: string;
  subscriptionsPath: string;
  host: string;
  readNow?: () => number;
}

interface StoredKeys {
  publicKey: string;
  privateKey: string;
}

const maximumSubscriptions = 5;
const maximumEndpointLength = 2048;
const keyTextPattern = /^[A-Za-z0-9_-]{16,200}$/;
const appleSuffix = '.push.apple.com';
const allowedExactHosts = new Set(['fcm.googleapis.com', 'updates.push.services.mozilla.com']);

export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }

  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || (url.port !== '' && url.port !== '443')) {
    return false;
  }

  const host = url.hostname.toLowerCase();
  if (host.startsWith('[') || /^[0-9.]+$/.test(host)) {
    return false;
  }

  return allowedExactHosts.has(host) || (host.endsWith(appleSuffix) && host.length > appleSuffix.length);
}

function readEndpointHost(endpoint: unknown): string {
  if (typeof endpoint !== 'string') {
    return '';
  }

  try {
    return new URL(endpoint).host;
  } catch {
    return '';
  }
}

function generateKeys(): StoredKeys {
  const curve = createECDH('prime256v1');
  curve.generateKeys();
  return { publicKey: curve.getPublicKey().toString('base64url'), privateKey: curve.getPrivateKey().toString('base64url') };
}

function isStoredKeys(value: unknown): value is StoredKeys {
  const keys = value as Partial<StoredKeys> | null;
  return typeof keys === 'object' && keys !== null && typeof keys.publicKey === 'string' && /^[A-Za-z0-9_-]{80,100}$/.test(keys.publicKey) && typeof keys.privateKey === 'string' && /^[A-Za-z0-9_-]{40,50}$/.test(keys.privateKey);
}

function isSubscriptionRecord(value: unknown): value is PushSubscriptionRecord {
  const record = value as Partial<PushSubscriptionRecord> | null;
  return typeof record === 'object' && record !== null && typeof record.deviceId === 'string' && typeof record.endpoint === 'string'
    && typeof record.keys?.p256dh === 'string' && typeof record.keys?.auth === 'string' && typeof record.failures === 'number';
}

async function writeJsonAtomic(filePath: string, value: unknown, mode: number): Promise<void> {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  mkdirSync(dirname(filePath), { recursive: true });
  await writeFile(temporaryPath, JSON.stringify(value, null, 2), { mode });
  await rename(temporaryPath, filePath);
}

function setAsideBadFile(filePath: string, event: string, problem: string): void {
  const badPath = `${filePath}.bad-${Date.now()}`;
  renameSync(filePath, badPath);
  diagnostics.warn(event, { filePath, keptAsidePath: badPath, problem, action: 'started as if the file did not exist; the bad file was renamed so the next save does not overwrite it' });
}

function loadOrCreateKeys(keysPath: string): StoredKeys {
  if (existsSync(keysPath)) {
    try {
      const parsed = JSON.parse(readFileSync(keysPath, 'utf8')) as unknown;
      if (isStoredKeys(parsed)) {
        diagnostics.log('push_keys_loaded', { keysPath, publicKey: parsed.publicKey, meaning: 'the VAPID keys were read from the key file; only the public key is logged, the private key never is' });
        return parsed;
      }

      setAsideBadFile(keysPath, 'push_keys_invalid', 'the file has no valid publicKey and privateKey');
    } catch (error) {
      setAsideBadFile(keysPath, 'push_keys_invalid', `invalid JSON: ${String(error)}`);
    }
  }

  const keys = generateKeys();
  mkdirSync(dirname(keysPath), { recursive: true });
  void writeJsonAtomic(keysPath, keys, 0o600).then(
    () => diagnostics.log('push_keys_created', { keysPath, publicKey: keys.publicKey, meaning: 'new VAPID keys were made once; every phone must subscribe again to use them, and the private key stays in this file only' }),
    error => diagnostics.warn('push_keys_write_failed', { keysPath, reason: String(error), action: 'the keys work until restart; free disk space or fix permissions on the data folder, or subscriptions are lost at restart' }),
  );
  return keys;
}

function loadSubscriptions(filePath: string): PushSubscriptionRecord[] {
  if (!existsSync(filePath)) {
    diagnostics.log('push_subscriptions_loaded', { filePath, count: 0, meaning: 'no subscription file yet, so no phone gets push' });
    return [];
  }

  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { subscriptions?: unknown };
    if (Array.isArray(parsed.subscriptions) && parsed.subscriptions.every(isSubscriptionRecord)) {
      diagnostics.log('push_subscriptions_loaded', { filePath, count: parsed.subscriptions.length, deviceIds: parsed.subscriptions.map(subscription => subscription.deviceId), meaning: 'the push subscriptions were read from the file' });
      return parsed.subscriptions;
    }

    setAsideBadFile(filePath, 'push_subscriptions_invalid', 'the file has no subscriptions list of valid entries');
  } catch (error) {
    setAsideBadFile(filePath, 'push_subscriptions_invalid', `invalid JSON: ${String(error)}`);
  }

  return [];
}

export function createPushStore(options: PushStoreOptions): PushStore {
  const readNow = options.readNow ?? (() => Date.now());
  let keys: StoredKeys | undefined;
  let subscriptions = loadSubscriptions(options.subscriptionsPath);
  let writeChain: Promise<void> = Promise.resolve();

  function readKeys(): StoredKeys {
    keys ??= loadOrCreateKeys(options.keysPath);
    return keys;
  }

  function writeSubscriptions(reason: string): Promise<void> {
    const write = writeChain.then(async () => {
      await writeJsonAtomic(options.subscriptionsPath, { subscriptions }, 0o600);
      diagnostics.detail('push_subscriptions_written', { filePath: options.subscriptionsPath, count: subscriptions.length, deviceIds: subscriptions.map(subscription => subscription.deviceId), reason });
    });
    writeChain = write.catch(error => {
      diagnostics.warn('push_subscriptions_write_failed', { filePath: options.subscriptionsPath, reason, count: subscriptions.length, error: String(error), meaning: 'the push subscription list could not be saved; it holds in memory until the next save, and later saves still run', action: 'check that the AiHub data folder is writable and has free space' });
    });
    return write;
  }

  return {
    readPublicKey() {
      return readKeys().publicKey;
    },
    readVapidDetails() {
      const stored = readKeys();
      return { subject: `https://${options.host}`, publicKey: stored.publicKey, privateKey: stored.privateKey };
    },
    async subscribe(deviceId, input) {
      const endpointHost = readEndpointHost(input.endpoint);
      const inputKeys = input.keys as Partial<PushKeys> | null | undefined;
      if (typeof input.endpoint !== 'string' || input.endpoint.length > maximumEndpointLength || typeof inputKeys !== 'object' || inputKeys === null || typeof inputKeys.p256dh !== 'string' || typeof inputKeys.auth !== 'string' || !keyTextPattern.test(inputKeys.p256dh) || !keyTextPattern.test(inputKeys.auth)) {
        return { refusal: 'body_invalid', endpointHost };
      }

      if (!isAllowedPushEndpoint(input.endpoint)) {
        return { refusal: 'endpoint_not_allowed', endpointHost };
      }

      const others = subscriptions.filter(subscription => subscription.deviceId !== deviceId);
      if (others.length >= maximumSubscriptions) {
        return { refusal: 'subscription_limit', endpointHost };
      }

      const subscription: PushSubscriptionRecord = { deviceId, endpoint: input.endpoint, keys: { p256dh: inputKeys.p256dh, auth: inputKeys.auth }, createdAt: new Date(readNow()).toISOString(), lastSentAt: null, failures: 0 };
      subscriptions = [...others, subscription];
      await writeSubscriptions('subscribe');
      return { subscription };
    },
    find(deviceId) {
      return subscriptions.find(subscription => subscription.deviceId === deviceId);
    },
    list() {
      return [...subscriptions];
    },
    async remove(deviceId, reason) {
      const remaining = subscriptions.filter(subscription => subscription.deviceId !== deviceId);
      if (remaining.length === subscriptions.length) {
        return false;
      }

      subscriptions = remaining;
      diagnostics.log('push_subscription_removed', { deviceId, reason, meaning: 'the device no longer gets push notifications until it subscribes again' });
      await writeSubscriptions(`remove_${reason}`);
      return true;
    },
    async recordSent(deviceId, endpoint, at) {
      const subscription = subscriptions.find(candidate => candidate.deviceId === deviceId && candidate.endpoint === endpoint);
      if (subscription === undefined) {
        return;
      }

      subscription.lastSentAt = new Date(at).toISOString();
      subscription.failures = 0;
      await writeSubscriptions('sent');
    },
    async recordFailure(deviceId, endpoint) {
      const subscription = subscriptions.find(candidate => candidate.deviceId === deviceId && candidate.endpoint === endpoint);
      if (subscription === undefined) {
        return 0;
      }

      subscription.failures += 1;
      await writeSubscriptions('failure');
      return subscription.failures;
    },
  };
}
