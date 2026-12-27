import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import * as diagnostics from './diagnostics.ts';
import type { DeviceStore, StoredPassword } from './deviceStore.ts';

interface UnlockDeps {
  deviceStore: DeviceStore;
  now?: () => number;
}

type UnlockRefusalReason =
  | 'device_gone'
  | 'already_set'
  | 'no_password'
  | 'password_too_short'
  | 'password_too_long'
  | 'wrong_password';

export type UnlockResult<Value> = { refusal: UnlockRefusalReason } | { value: Value };

export interface UnlockStatus {
  hasPassword: boolean;
  isUnlocked: boolean;
  unlockedUntil: string | null;
}

export interface Unlock {
  status: (deviceId: string) => UnlockStatus;
  isUnlocked: (deviceId: string) => boolean;
  setPassword: (deviceId: string, password: string) => Promise<UnlockResult<{ unlockedUntil: string }>>;
  verifyPassword: (deviceId: string, password: string) => Promise<UnlockResult<{ unlockedUntil: string }>>;
  changePassword: (deviceId: string, currentPassword: string, nextPassword: string) => Promise<UnlockResult<null>>;
  lock: (deviceId: string) => boolean;
}

const unlockWindowMilliseconds = 15 * 60 * 1000;
const minimumPasswordLength = 4;
const maximumPasswordLength = 128;
const saltBytes = 16;
const derivedKeyBytes = 64;

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, derivedKeyBytes, (error, derivedKey) => {
      if (error !== null) {
        reject(error);
        return;
      }

      resolve(derivedKey);
    });
  });
}

async function hashPassword(password: string): Promise<StoredPassword> {
  const salt = randomBytes(saltBytes);
  const derived = await deriveKey(password, salt);
  return { salt: salt.toString('hex'), hash: derived.toString('hex') };
}

async function matchesPassword(password: string, stored: StoredPassword): Promise<boolean> {
  const salt = Buffer.from(stored.salt, 'hex');
  const expected = Buffer.from(stored.hash, 'hex');
  if (expected.length !== derivedKeyBytes) {
    return false;
  }

  const candidate = await deriveKey(password, salt);
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function validatePasswordLength(password: string): UnlockRefusalReason | undefined {
  if (password.length < minimumPasswordLength) {
    return 'password_too_short';
  }

  if (password.length > maximumPasswordLength) {
    return 'password_too_long';
  }

  return undefined;
}

export function createUnlock(deps: UnlockDeps): Unlock {
  const readNow = deps.now ?? (() => Date.now());
  const unlockedUntilByDevice = new Map<string, number>();

  function refuse(deviceId: string, reason: UnlockRefusalReason): { refusal: UnlockRefusalReason } {
    diagnostics.warn('unlock_refused', { deviceId, reason, meaning: 'a password setup or unlock request from a phone was refused; the password is never logged', action: reason === 'no_password' ? 'set an unlock password in More first' : 'none needed unless it is your own phone; try again' });
    return { refusal: reason };
  }

  function readDevice(deviceId: string) {
    return deps.deviceStore.list().find(candidate => candidate.id === deviceId);
  }

  function closeWindow(deviceId: string, reason: 'expired' | 'locked' | 'revoked'): void {
    unlockedUntilByDevice.delete(deviceId);
    diagnostics.log('unlock_closed', { deviceId, reason, meaning: 'the typing window of this phone ended; it can no longer type into terminals or send free text until it unlocks again' });
  }

  function openWindow(deviceId: string): string {
    const unlockedUntil = readNow() + unlockWindowMilliseconds;
    unlockedUntilByDevice.set(deviceId, unlockedUntil);
    return new Date(unlockedUntil).toISOString();
  }

  function isUnlocked(deviceId: string): boolean {
    const unlockedUntil = unlockedUntilByDevice.get(deviceId);
    if (unlockedUntil === undefined) {
      return false;
    }

    if (readDevice(deviceId) === undefined) {
      closeWindow(deviceId, 'revoked');
      return false;
    }

    if (readNow() >= unlockedUntil) {
      closeWindow(deviceId, 'expired');
      return false;
    }

    return true;
  }

  return {
    status(deviceId) {
      const unlockedUntil = isUnlocked(deviceId) ? unlockedUntilByDevice.get(deviceId) : undefined;
      return {
        hasPassword: deps.deviceStore.findPassword(deviceId) !== undefined,
        isUnlocked: unlockedUntil !== undefined,
        unlockedUntil: unlockedUntil === undefined ? null : new Date(unlockedUntil).toISOString(),
      };
    },
    isUnlocked,
    async setPassword(deviceId, password) {
      if (readDevice(deviceId) === undefined) {
        return refuse(deviceId, 'device_gone');
      }

      if (deps.deviceStore.findPassword(deviceId) !== undefined) {
        return refuse(deviceId, 'already_set');
      }

      const lengthError = validatePasswordLength(password);
      if (lengthError !== undefined) {
        return refuse(deviceId, lengthError);
      }

      const stored = await hashPassword(password);
      if (!await deps.deviceStore.savePassword(deviceId, stored)) {
        return refuse(deviceId, 'device_gone');
      }

      const untilIso = openWindow(deviceId);
      diagnostics.log('unlock_password_set', { deviceId, untilIso, meaning: 'an unlock password was set for this phone and the typing window opened; the password is never logged' });
      return { value: { unlockedUntil: untilIso } };
    },
    async verifyPassword(deviceId, password) {
      if (readDevice(deviceId) === undefined) {
        return refuse(deviceId, 'device_gone');
      }

      const stored = deps.deviceStore.findPassword(deviceId);
      if (stored === undefined) {
        return refuse(deviceId, 'no_password');
      }

      if (!await matchesPassword(password, stored)) {
        return refuse(deviceId, 'wrong_password');
      }

      const untilIso = openWindow(deviceId);
      diagnostics.log('unlock_opened', { deviceId, untilIso, meaning: 'the unlock password was verified; this phone may type into chats and send free text until the time shown' });
      return { value: { unlockedUntil: untilIso } };
    },
    async changePassword(deviceId, currentPassword, nextPassword) {
      if (readDevice(deviceId) === undefined) {
        return refuse(deviceId, 'device_gone');
      }

      const stored = deps.deviceStore.findPassword(deviceId);
      if (stored === undefined) {
        return refuse(deviceId, 'no_password');
      }

      if (!await matchesPassword(currentPassword, stored)) {
        return refuse(deviceId, 'wrong_password');
      }

      const lengthError = validatePasswordLength(nextPassword);
      if (lengthError !== undefined) {
        return refuse(deviceId, lengthError);
      }

      const nextStored = await hashPassword(nextPassword);
      if (!await deps.deviceStore.savePassword(deviceId, nextStored)) {
        return refuse(deviceId, 'device_gone');
      }

      diagnostics.log('unlock_password_changed', { deviceId, meaning: 'the unlock password for this phone was changed; the password is never logged' });
      return { value: null };
    },
    lock(deviceId) {
      if (!unlockedUntilByDevice.has(deviceId)) {
        return false;
      }

      closeWindow(deviceId, 'locked');
      return true;
    },
  };
}
