import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createDeviceStore } from '../src/server/deviceStore.ts';
import type { PublicDevice } from '../src/server/deviceStore.ts';
import { createUnlock } from '../src/server/unlock.ts';
import type { UnlockVerifier } from '../src/server/unlock.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const minute = 60 * 1000;
const goodResponse = { isGood: true };
const badResponse = { isGood: false };
let tempLogFolder: TempLogFolder;
let workFolder: string;
let folderCounter = 0;

function buildFakeVerifier(): UnlockVerifier {
  let challengeCounter = 0;
  const issued = new Set<string>();
  return {
    registrationOptions: async () => {
      challengeCounter += 1;
      issued.add(`challenge-${challengeCounter}`);
      return { challenge: `challenge-${challengeCounter}` };
    },
    verifyRegistration: async ({ response, challenge }) => {
      return (response as { isGood: boolean }).isGood && issued.has(challenge) ? { id: 'credential-1', publicKey: 'cHVibGlj', counter: 0 } : undefined;
    },
    authenticationOptions: async () => {
      challengeCounter += 1;
      issued.add(`challenge-${challengeCounter}`);
      return { challenge: `challenge-${challengeCounter}` };
    },
    verifyAuthentication: async ({ response, challenge, passkey }) => {
      return (response as { isGood: boolean }).isGood && issued.has(challenge) ? { newCounter: passkey.counter + 1 } : undefined;
    },
  };
}

async function setUp() {
  const clock = { now: Date.parse('2026-12-21T10:00:00.000Z') };
  folderCounter += 1;
  const deviceStore = createDeviceStore(join(workFolder, `devices-${folderCounter}.json`), { readNow: () => clock.now });
  const added = await deviceStore.add({ tokenHash: 'a'.repeat(64), label: 'Test phone', lifetimeMilliseconds: 24 * 60 * minute });
  assert.ok('device' in added);
  const device: PublicDevice = added.device;
  const unlock = createUnlock({ deviceStore, verifier: buildFakeVerifier(), now: () => clock.now, host: 'aihub.example.ts.net' });
  return { clock, deviceStore, device, unlock };
}

async function registerPasskey(unlock: ReturnType<typeof createUnlock>, deviceId: string): Promise<void> {
  const options = await unlock.registrationOptions(deviceId);
  assert.ok('value' in options);
  const result = await unlock.verifyRegistration(deviceId, goodResponse);
  assert.ok('value' in result);
}

async function openWindow(unlock: ReturnType<typeof createUnlock>, deviceId: string) {
  await unlock.authenticationOptions(deviceId);
  return await unlock.verifyAuthentication(deviceId, goodResponse);
}

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-unlock-test-');
  workFolder = mkdtempSync(join(tmpdir(), 'aihub-unlock-work-'));
});

after(async () => {
  rmSync(workFolder, { recursive: true, force: true });
  await tempLogFolder.restore();
});

test('verifyUnlock_GoodAssertion_OpensFifteenMinuteWindow', async () => {
  const { clock, device, unlock } = await setUp();
  await registerPasskey(unlock, device.id);
  assert.equal(unlock.isUnlocked(device.id), false);

  const result = await openWindow(unlock, device.id);

  assert.deepEqual(result, { value: { unlockedUntil: new Date(clock.now + 15 * minute).toISOString() } });
  assert.equal(unlock.isUnlocked(device.id), true);
  assert.equal(unlock.status(device.id).isUnlocked, true);
});

test('isUnlocked_AfterFifteenMinutes_False', async () => {
  const { clock, device, unlock } = await setUp();
  await registerPasskey(unlock, device.id);
  await openWindow(unlock, device.id);

  clock.now += 15 * minute - 1;
  assert.equal(unlock.isUnlocked(device.id), true);
  clock.now += 1;

  assert.equal(unlock.isUnlocked(device.id), false);
});

test('verifyUnlock_BadAssertion_StaysLocked', async () => {
  const { device, unlock } = await setUp();
  await registerPasskey(unlock, device.id);
  await unlock.authenticationOptions(device.id);

  const result = await unlock.verifyAuthentication(device.id, badResponse);

  assert.deepEqual(result, { refusal: 'bad_response' });
  assert.equal(unlock.isUnlocked(device.id), false);
});

test('verifyUnlock_ChallengeReused_Refused', async () => {
  const { device, unlock } = await setUp();
  await registerPasskey(unlock, device.id);
  await unlock.authenticationOptions(device.id);
  const first = await unlock.verifyAuthentication(device.id, goodResponse);
  unlock.lock(device.id);

  const second = await unlock.verifyAuthentication(device.id, goodResponse);

  assert.ok('value' in first);
  assert.deepEqual(second, { refusal: 'no_challenge' });
  assert.equal(unlock.isUnlocked(device.id), false);
});

test('registerPasskey_ElevenMinutesAfterPairing_Refused', async () => {
  const { clock, device, unlock } = await setUp();
  clock.now += 11 * minute;

  const options = await unlock.registrationOptions(device.id);

  assert.deepEqual(options, { refusal: 'enrol_window_closed' });
  assert.equal(unlock.status(device.id).canEnrol, false);
});

test('revokeDevice_Unlocked_WindowClosed', async () => {
  const { deviceStore, device, unlock } = await setUp();
  await registerPasskey(unlock, device.id);
  await openWindow(unlock, device.id);
  assert.equal(unlock.isUnlocked(device.id), true);

  await deviceStore.revoke(device.id);

  assert.equal(unlock.isUnlocked(device.id), false);
});
