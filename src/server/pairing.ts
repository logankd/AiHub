import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hashToken } from './deviceStore.ts';
import type { DeviceStore, PublicDevice } from './deviceStore.ts';
import * as diagnostics from './diagnostics.ts';

type PairingRefusalReason = 'rate_limited' | 'no_pending_code' | 'expired' | 'wrong_code' | 'device_limit';

type RedeemResult = { token: string; device: PublicDevice } | { refusal: PairingRefusalReason };

export interface Pairing {
  startPairing: () => { code: string; expiresAt: string };
  redeemPairing: (code: string, label: string) => Promise<RedeemResult>;
}

interface PairingOptions {
  deviceStore: DeviceStore;
  readNow?: () => number;
}

export const deviceCookieName = '__Host-aihub_dev';
const deviceLifetimeSeconds = 2592000;
const codeLifetimeMilliseconds = 5 * 60 * 1000;
const attemptsPerWindow = 5;
const attemptWindowMilliseconds = 60 * 1000;

function hashCode(code: string): Buffer {
  return createHash('sha256').update(code).digest();
}

export function buildDeviceCookie(token: string): string {
  return `${deviceCookieName}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${deviceLifetimeSeconds}`;
}

export function buildClearedDeviceCookie(): string {
  return `${deviceCookieName}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

export function readDeviceCookie(cookieHeader: string | undefined): string | undefined {
  if (cookieHeader === undefined) {
    return undefined;
  }

  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${deviceCookieName}=`)) {
      return trimmed.slice(deviceCookieName.length + 1);
    }
  }

  return undefined;
}

export function createPairing(options: PairingOptions): Pairing {
  const readNow = options.readNow ?? (() => Date.now());
  let pending: { codeHash: Buffer; expiresAt: number } | undefined;
  let windowStartedAt = 0;
  let attemptsInWindow = 0;

  function refuse(refusal: PairingRefusalReason): { refusal: PairingRefusalReason } {
    diagnostics.warn('pairing_refused', { reason: refusal, attemptsInWindow, attemptsPerWindow, hasPendingCode: pending !== undefined, meaning: 'a phone tried to pair and was turned away; the code and token are never logged', action: 'none needed for a probe; for your own phone start pairing again in Settings, Devices' });
    return { refusal };
  }

  return {
    startPairing() {
      const code = randomBytes(18).toString('base64url');
      const expiresAt = readNow() + codeLifetimeMilliseconds;
      const hadPendingCode = pending !== undefined;
      pending = { codeHash: hashCode(code), expiresAt };
      const expiresAtText = new Date(expiresAt).toISOString();
      diagnostics.log('pairing_started', { expiresAt: expiresAtText, replacedPendingCode: hadPendingCode, meaning: 'a single-use pairing code was made on the desk; it is valid for 5 minutes and a new start replaces it' });
      return { code, expiresAt: expiresAtText };
    },
    async redeemPairing(code, label) {
      const now = readNow();
      if (now - windowStartedAt >= attemptWindowMilliseconds) {
        windowStartedAt = now;
        attemptsInWindow = 0;
      }

      attemptsInWindow += 1;
      if (attemptsInWindow > attemptsPerWindow) {
        return refuse('rate_limited');
      }

      if (pending === undefined) {
        return refuse('no_pending_code');
      }

      if (now >= pending.expiresAt) {
        pending = undefined;
        return refuse('expired');
      }

      const candidate = hashCode(code);
      if (!timingSafeEqual(candidate, pending.codeHash)) {
        return refuse('wrong_code');
      }

      pending = undefined;
      const token = randomBytes(32).toString('base64url');
      const added = await options.deviceStore.add({ tokenHash: hashToken(token), label, lifetimeMilliseconds: deviceLifetimeSeconds * 1000 });
      if ('refusal' in added) {
        return refuse(added.refusal);
      }

      diagnostics.log('pairing_redeemed', { deviceId: added.device.id, label: added.device.label, expiresAt: added.device.expiresAt, meaning: 'a phone paired; its cookie is valid until expiresAt and the code cannot be used again' });
      return { token, device: added.device };
    },
  };
}
