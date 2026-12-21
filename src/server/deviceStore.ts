import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import * as diagnostics from './diagnostics.ts';
import { closeDeviceSockets } from './remoteSockets.ts';

export interface StoredPasskey {
  id: string;
  publicKey: string;
  counter: number;
  transports?: string[];
}

interface StoredDevice {
  id: string;
  tokenHash: string;
  label: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
  passkey?: StoredPasskey;
}

export type PublicDevice = Omit<StoredDevice, 'tokenHash' | 'passkey'>;

type AddDeviceResult = { device: PublicDevice } | { refusal: 'device_limit' };

export interface DeviceStore {
  add: (input: { tokenHash: string; label: string; lifetimeMilliseconds: number }) => Promise<AddDeviceResult>;
  findByToken: (token: string) => PublicDevice | undefined;
  touch: (deviceId: string) => Promise<void>;
  list: () => PublicDevice[];
  revoke: (deviceId: string) => Promise<boolean>;
  findPasskey: (deviceId: string) => StoredPasskey | undefined;
  savePasskey: (deviceId: string, passkey: StoredPasskey) => Promise<boolean>;
  updatePasskeyCounter: (deviceId: string, counter: number) => Promise<void>;
}

interface DeviceStoreOptions {
  readNow?: () => number;
  removePush?: (deviceId: string, reason: string) => Promise<unknown>;
}

const maximumDevices = 5;
const touchIntervalMilliseconds = 10 * 60 * 1000;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function toPublicDevice(device: StoredDevice): PublicDevice {
  const { tokenHash: _tokenHash, passkey: _passkey, ...publicDevice } = device;
  return publicDevice;
}

function isStoredDevice(value: unknown): value is StoredDevice {
  const device = value as Partial<StoredDevice> | null;
  return typeof device === 'object' && device !== null
    && typeof device.id === 'string' && typeof device.tokenHash === 'string' && /^[0-9a-f]{64}$/.test(device.tokenHash)
    && typeof device.label === 'string' && Number.isFinite(Date.parse(String(device.createdAt)))
    && Number.isFinite(Date.parse(String(device.expiresAt))) && Number.isFinite(Date.parse(String(device.lastSeenAt)));
}

function loadDevices(filePath: string): StoredDevice[] {
  if (!existsSync(filePath)) {
    diagnostics.log('remote_devices_loaded', { filePath, deviceCount: 0, meaning: 'no device file yet, so no phone is paired' });
    return [];
  }

  const text = readFileSync(filePath, 'utf8');
  let problem = '';
  try {
    const parsed = JSON.parse(text) as { devices?: unknown };
    if (Array.isArray(parsed.devices) && parsed.devices.every(isStoredDevice)) {
      diagnostics.log('remote_devices_loaded', { filePath, deviceCount: parsed.devices.length, meaning: 'the paired phones were read from the device file' });
      return parsed.devices;
    }

    problem = 'the file has no devices list of valid entries';
  } catch (error) {
    problem = `invalid JSON: ${String(error)}`;
  }

  const badPath = `${filePath}.bad-${Date.now()}`;
  renameSync(filePath, badPath);
  diagnostics.warn('remote_devices_invalid', { filePath, keptAsidePath: badPath, bytes: text.length, problem, action: 'started with no paired phones; the bad file was renamed so the next save does not overwrite it; pair the phone again' });
  return [];
}

export function createDeviceStore(filePath: string, options: DeviceStoreOptions = {}): DeviceStore {
  const readNow = options.readNow ?? (() => Date.now());
  let devices = loadDevices(filePath);
  let writeChain: Promise<void> = Promise.resolve();
  const lastTouchWrittenAt = new Map<string, number>();

  function writeDevices(reason: string): Promise<void> {
    const write = writeChain.then(async () => {
      const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
      mkdirSync(dirname(filePath), { recursive: true });
      await writeFile(temporaryPath, JSON.stringify({ devices }, null, 2));
      await rename(temporaryPath, filePath);
      diagnostics.detail('remote_devices_written', { filePath, deviceCount: devices.length, deviceIds: devices.map(device => device.id), reason });
    });
    writeChain = write.catch(error => {
      diagnostics.warn('remote_devices_write_failed', { filePath, reason, deviceCount: devices.length, error: String(error), meaning: 'the paired phone list could not be saved; it holds in memory until the next save, and later saves still run', action: 'check that the AiHub data folder is writable and has free space' });
    });
    return write;
  }

  function pruneExpired(): void {
    const now = readNow();
    const expired = devices.filter(device => Date.parse(device.expiresAt) <= now);
    if (expired.length === 0) {
      return;
    }

    devices = devices.filter(device => !expired.includes(device));
    diagnostics.log('remote_devices_pruned', { deviceIds: expired.map(device => device.id), meaning: 'paired phones past their 30 day cookie life were removed; they must pair again' });
    for (const device of expired) {
      lastTouchWrittenAt.delete(device.id);
      closeDeviceSockets(device.id, 'device_expired');
      options.removePush?.(device.id, 'device_expired').catch((error: unknown) => {
        diagnostics.warn('remote_devices_prune_push_failed', { deviceId: device.id, error: String(error), meaning: 'the push subscription of an expired phone could not be removed', action: 'the next push to it fails and removes it' });
      });
    }

    writeDevices('prune_expired').catch(() => undefined);
  }

  return {
    async add({ tokenHash, label, lifetimeMilliseconds }) {
      pruneExpired();
      if (devices.length >= maximumDevices) {
        return { refusal: 'device_limit' };
      }

      const now = readNow();
      const device: StoredDevice = { id: randomUUID(), tokenHash, label, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + lifetimeMilliseconds).toISOString(), lastSeenAt: new Date(now).toISOString() };
      devices = [...devices, device];
      await writeDevices('add');
      return { device: toPublicDevice(device) };
    },
    findByToken(token) {
      if (!tokenPattern.test(token)) {
        return undefined;
      }

      pruneExpired();
      const candidate = Buffer.from(hashToken(token), 'hex');
      const match = devices.find(device => timingSafeEqual(candidate, Buffer.from(device.tokenHash, 'hex')));
      return match === undefined ? undefined : toPublicDevice(match);
    },
    async touch(deviceId) {
      const now = readNow();
      const lastWrittenAt = lastTouchWrittenAt.get(deviceId) ?? 0;
      if (now - lastWrittenAt < touchIntervalMilliseconds) {
        return;
      }

      const device = devices.find(candidate => candidate.id === deviceId);
      if (device === undefined) {
        return;
      }

      lastTouchWrittenAt.set(deviceId, now);
      device.lastSeenAt = new Date(now).toISOString();
      await writeDevices('touch');
    },
    list() {
      pruneExpired();
      return devices.map(toPublicDevice);
    },
    findPasskey(deviceId) {
      return devices.find(device => device.id === deviceId)?.passkey;
    },
    async savePasskey(deviceId, passkey) {
      const device = devices.find(candidate => candidate.id === deviceId);
      if (device === undefined) {
        return false;
      }

      device.passkey = passkey;
      await writeDevices('save_passkey');
      return true;
    },
    async updatePasskeyCounter(deviceId, counter) {
      const device = devices.find(candidate => candidate.id === deviceId);
      if (device?.passkey === undefined) {
        return;
      }

      device.passkey = { ...device.passkey, counter };
      await writeDevices('update_passkey_counter');
    },
    async revoke(deviceId) {
      const remaining = devices.filter(device => device.id !== deviceId);
      if (remaining.length === devices.length) {
        return false;
      }

      devices = remaining;
      lastTouchWrittenAt.delete(deviceId);
      await writeDevices('revoke');
      return true;
    },
  };
}
