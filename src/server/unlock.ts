import * as diagnostics from './diagnostics.ts';
import type { DeviceStore, StoredPasskey } from './deviceStore.ts';

export interface UnlockVerifier {
  registrationOptions: (input: { rpId: string; userName: string; userId: Uint8Array; existingCredentialId?: string }) => Promise<{ challenge: string }>;
  verifyRegistration: (input: { response: unknown; challenge: string; origin: string; rpId: string }) => Promise<StoredPasskey | undefined>;
  authenticationOptions: (input: { rpId: string; passkey: StoredPasskey }) => Promise<{ challenge: string }>;
  verifyAuthentication: (input: { response: unknown; challenge: string; origin: string; rpId: string; passkey: StoredPasskey }) => Promise<{ newCounter: number } | undefined>;
}

interface UnlockDeps {
  deviceStore: DeviceStore;
  verifier?: UnlockVerifier;
  now?: () => number;
  host: string;
}

type ChallengeKind = 'register' | 'unlock';
type UnlockRefusalReason = 'device_gone' | 'enrol_window_closed' | 'already_registered' | 'no_passkey' | 'no_challenge' | 'challenge_expired' | 'bad_response';

export type UnlockResult<Value> = { refusal: UnlockRefusalReason } | { value: Value };

export interface UnlockStatus {
  hasPasskey: boolean;
  canEnrol: boolean;
  isUnlocked: boolean;
  unlockedUntil: string | null;
}

export interface Unlock {
  status: (deviceId: string) => UnlockStatus;
  isUnlocked: (deviceId: string) => boolean;
  registrationOptions: (deviceId: string) => Promise<UnlockResult<object>>;
  verifyRegistration: (deviceId: string, response: unknown) => Promise<UnlockResult<null>>;
  authenticationOptions: (deviceId: string) => Promise<UnlockResult<object>>;
  verifyAuthentication: (deviceId: string, response: unknown) => Promise<UnlockResult<{ unlockedUntil: string }>>;
  lock: (deviceId: string) => boolean;
}

const enrolWindowMilliseconds = 10 * 60 * 1000;
const unlockWindowMilliseconds = 15 * 60 * 1000;
const challengeLifeMilliseconds = 2 * 60 * 1000;

function createDefaultVerifier(): UnlockVerifier {
  const loadServer = () => import('@simplewebauthn/server');
  return {
    registrationOptions: async ({ rpId, userName, userId, existingCredentialId }) => {
      const server = await loadServer();
      return await server.generateRegistrationOptions({
        rpName: 'AiHub',
        rpID: rpId,
        userName,
        userID: userId as Uint8Array<ArrayBuffer>,
        attestationType: 'none',
        excludeCredentials: existingCredentialId === undefined ? [] : [{ id: existingCredentialId }],
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      });
    },
    verifyRegistration: async ({ response, challenge, origin, rpId }) => {
      const server = await loadServer();
      try {
        const result = await server.verifyRegistrationResponse({ response: response as Parameters<typeof server.verifyRegistrationResponse>[0]['response'], expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpId, requireUserVerification: true });
        if (!result.verified) {
          return undefined;
        }

        const { credential } = result.registrationInfo;
        return { id: credential.id, publicKey: Buffer.from(credential.publicKey).toString('base64url'), counter: credential.counter, transports: credential.transports };
      } catch {
        return undefined;
      }
    },
    authenticationOptions: async ({ rpId, passkey }) => {
      const server = await loadServer();
      return await server.generateAuthenticationOptions({ rpID: rpId, userVerification: 'required', allowCredentials: [{ id: passkey.id, transports: passkey.transports as never }] });
    },
    verifyAuthentication: async ({ response, challenge, origin, rpId, passkey }) => {
      const server = await loadServer();
      try {
        const result = await server.verifyAuthenticationResponse({
          response: response as Parameters<typeof server.verifyAuthenticationResponse>[0]['response'],
          expectedChallenge: challenge,
          expectedOrigin: origin,
          expectedRPID: rpId,
          requireUserVerification: true,
          credential: { id: passkey.id, publicKey: Buffer.from(passkey.publicKey, 'base64url'), counter: passkey.counter, transports: passkey.transports as never },
        });
        return result.verified ? { newCounter: result.authenticationInfo.newCounter } : undefined;
      } catch {
        return undefined;
      }
    },
  };
}

export function createUnlock(deps: UnlockDeps): Unlock {
  const verifier = deps.verifier ?? createDefaultVerifier();
  const readNow = deps.now ?? (() => Date.now());
  const origin = `https://${deps.host}`;
  const challengesByDevice = new Map<string, { kind: ChallengeKind; challenge: string; expiresAt: number }>();
  const unlockedUntilByDevice = new Map<string, number>();

  function refuse(deviceId: string, reason: UnlockRefusalReason): { refusal: UnlockRefusalReason } {
    diagnostics.warn('unlock_refused', { deviceId, reason, meaning: 'a passkey registration or unlock request from a phone was refused; the phone stays locked', action: reason === 'enrol_window_closed' ? 'pair the phone again, then register its passkey within 10 minutes' : 'none needed unless it is your own phone; try unlocking again' });
    return { refusal: reason };
  }

  function readDevice(deviceId: string) {
    return deps.deviceStore.list().find(candidate => candidate.id === deviceId);
  }

  function canEnrol(deviceId: string): boolean {
    const device = readDevice(deviceId);
    return device !== undefined && deps.deviceStore.findPasskey(deviceId) === undefined && readNow() - Date.parse(device.createdAt) <= enrolWindowMilliseconds;
  }

  function closeWindow(deviceId: string, reason: 'expired' | 'locked' | 'revoked'): void {
    unlockedUntilByDevice.delete(deviceId);
    diagnostics.log('unlock_closed', { deviceId, reason, meaning: 'the typing window of this phone ended; it can no longer type into terminals or send free text until it unlocks again' });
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

  function takeChallenge(deviceId: string, kind: ChallengeKind): { challenge: string } | { refusal: UnlockRefusalReason } {
    const stored = challengesByDevice.get(deviceId);
    challengesByDevice.delete(deviceId);
    if (stored === undefined || stored.kind !== kind) {
      return { refusal: 'no_challenge' };
    }

    if (readNow() >= stored.expiresAt) {
      return { refusal: 'challenge_expired' };
    }

    return { challenge: stored.challenge };
  }

  function storeChallenge(deviceId: string, kind: ChallengeKind, challenge: string): void {
    challengesByDevice.set(deviceId, { kind, challenge, expiresAt: readNow() + challengeLifeMilliseconds });
  }

  return {
    status(deviceId) {
      const unlockedUntil = isUnlocked(deviceId) ? unlockedUntilByDevice.get(deviceId) : undefined;
      return { hasPasskey: deps.deviceStore.findPasskey(deviceId) !== undefined, canEnrol: canEnrol(deviceId), isUnlocked: unlockedUntil !== undefined, unlockedUntil: unlockedUntil === undefined ? null : new Date(unlockedUntil).toISOString() };
    },
    isUnlocked,
    async registrationOptions(deviceId) {
      const device = readDevice(deviceId);
      if (device === undefined) {
        return refuse(deviceId, 'device_gone');
      }

      if (deps.deviceStore.findPasskey(deviceId) !== undefined) {
        return refuse(deviceId, 'already_registered');
      }

      if (!canEnrol(deviceId)) {
        return refuse(deviceId, 'enrol_window_closed');
      }

      const options = await verifier.registrationOptions({ rpId: deps.host, userName: device.label, userId: Buffer.from(deviceId, 'utf8') });
      storeChallenge(deviceId, 'register', options.challenge);
      return { value: options };
    },
    async verifyRegistration(deviceId, response) {
      if (readDevice(deviceId) === undefined) {
        return refuse(deviceId, 'device_gone');
      }

      const taken = takeChallenge(deviceId, 'register');
      if ('refusal' in taken) {
        return refuse(deviceId, taken.refusal);
      }

      if (!canEnrol(deviceId)) {
        return refuse(deviceId, deps.deviceStore.findPasskey(deviceId) === undefined ? 'enrol_window_closed' : 'already_registered');
      }

      const passkey = await verifier.verifyRegistration({ response, challenge: taken.challenge, origin, rpId: deps.host });
      if (passkey === undefined) {
        return refuse(deviceId, 'bad_response');
      }

      if (!await deps.deviceStore.savePasskey(deviceId, passkey)) {
        return refuse(deviceId, 'device_gone');
      }

      diagnostics.log('unlock_registered', { deviceId, meaning: 'a passkey was registered for this phone; it can now unlock typing with Face ID or the screen lock' });
      return { value: null };
    },
    async authenticationOptions(deviceId) {
      if (readDevice(deviceId) === undefined) {
        return refuse(deviceId, 'device_gone');
      }

      const passkey = deps.deviceStore.findPasskey(deviceId);
      if (passkey === undefined) {
        return refuse(deviceId, 'no_passkey');
      }

      const options = await verifier.authenticationOptions({ rpId: deps.host, passkey });
      storeChallenge(deviceId, 'unlock', options.challenge);
      return { value: options };
    },
    async verifyAuthentication(deviceId, response) {
      if (readDevice(deviceId) === undefined) {
        return refuse(deviceId, 'device_gone');
      }

      const passkey = deps.deviceStore.findPasskey(deviceId);
      if (passkey === undefined) {
        return refuse(deviceId, 'no_passkey');
      }

      const taken = takeChallenge(deviceId, 'unlock');
      if ('refusal' in taken) {
        return refuse(deviceId, taken.refusal);
      }

      const verified = await verifier.verifyAuthentication({ response, challenge: taken.challenge, origin, rpId: deps.host, passkey });
      if (verified === undefined) {
        return refuse(deviceId, 'bad_response');
      }

      await deps.deviceStore.updatePasskeyCounter(deviceId, verified.newCounter);
      const unlockedUntil = readNow() + unlockWindowMilliseconds;
      unlockedUntilByDevice.set(deviceId, unlockedUntil);
      const untilIso = new Date(unlockedUntil).toISOString();
      diagnostics.log('unlock_opened', { deviceId, untilIso, meaning: 'the passkey was verified; this phone may type into Claude chats and send free text until the time shown' });
      return { value: { unlockedUntil: untilIso } };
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
