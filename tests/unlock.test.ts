import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createDeviceStore } from '../src/server/deviceStore.ts';
import type { PublicDevice } from '../src/server/deviceStore.ts';
import { createUnlock } from '../src/server/unlock.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const minute = 60 * 1000;
let tempLogFolder: TempLogFolder;
let workFolder: string;
let folderCounter = 0;

async function setUp() {
  const clock = { now: Date.parse('2026-12-21T10:00:00.000Z') };
  folderCounter += 1;
  const deviceStore = createDeviceStore(join(workFolder, `devices-${folderCounter}.json`), { readNow: () => clock.now });
  const added = await deviceStore.add({ tokenHash: 'a'.repeat(64), label: 'Test phone', lifetimeMilliseconds: 24 * 60 * minute });
  assert.ok('device' in added);
  const device: PublicDevice = added.device;
  const unlock = createUnlock({ deviceStore, now: () => clock.now });
  return { clock, deviceStore, device, unlock };
}

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-unlock-test-');
  workFolder = mkdtempSync(join(tmpdir(), 'aihub-unlock-work-'));
});

after(async () => {
  rmSync(workFolder, { recursive: true, force: true });
  await tempLogFolder.restore();
});

test('setPassword_ValidPassword_SavesAndOpensFifteenMinuteWindow', async () => {
  const { clock, device, unlock } = await setUp();
  assert.deepEqual(unlock.status(device.id), { hasPassword: false, isUnlocked: false, unlockedUntil: null });

  const result = await unlock.setPassword(device.id, 'secret123');

  assert.deepEqual(result, { value: { unlockedUntil: new Date(clock.now + 15 * minute).toISOString() } });
  assert.equal(unlock.isUnlocked(device.id), true);
  assert.equal(unlock.status(device.id).hasPassword, true);
});

test('setPassword_TooShortOrAlreadySet_Refused', async () => {
  const { device, unlock } = await setUp();

  assert.deepEqual(await unlock.setPassword(device.id, '123'), { refusal: 'password_too_short' });
  assert.ok('value' in await unlock.setPassword(device.id, 'secret123'));
  assert.deepEqual(await unlock.setPassword(device.id, 'other456'), { refusal: 'already_set' });
});

test('verifyPassword_GoodPassword_OpensFifteenMinuteWindow', async () => {
  const { clock, device, unlock } = await setUp();
  await unlock.setPassword(device.id, 'secret123');
  unlock.lock(device.id);
  assert.equal(unlock.isUnlocked(device.id), false);

  const result = await unlock.verifyPassword(device.id, 'secret123');

  assert.deepEqual(result, { value: { unlockedUntil: new Date(clock.now + 15 * minute).toISOString() } });
  assert.equal(unlock.isUnlocked(device.id), true);
  assert.equal(unlock.status(device.id).isUnlocked, true);
});

test('isUnlocked_AfterFifteenMinutes_False', async () => {
  const { clock, device, unlock } = await setUp();
  await unlock.setPassword(device.id, 'secret123');

  clock.now += 15 * minute - 1;
  assert.equal(unlock.isUnlocked(device.id), true);
  clock.now += 1;

  assert.equal(unlock.isUnlocked(device.id), false);
});

test('verifyPassword_WrongPassword_StaysLocked', async () => {
  const { device, unlock } = await setUp();
  await unlock.setPassword(device.id, 'secret123');
  unlock.lock(device.id);

  const result = await unlock.verifyPassword(device.id, 'wrong-one');

  assert.deepEqual(result, { refusal: 'wrong_password' });
  assert.equal(unlock.isUnlocked(device.id), false);
});

test('changePassword_ValidCurrentPassword_UpdatesStoredPassword', async () => {
  const { device, unlock } = await setUp();
  await unlock.setPassword(device.id, 'secret123');

  assert.deepEqual(await unlock.changePassword(device.id, 'wrong-one', 'newpass99'), { refusal: 'wrong_password' });
  assert.deepEqual(await unlock.changePassword(device.id, 'secret123', 'newpass99'), { value: null });

  unlock.lock(device.id);
  assert.deepEqual(await unlock.verifyPassword(device.id, 'secret123'), { refusal: 'wrong_password' });
  assert.ok('value' in await unlock.verifyPassword(device.id, 'newpass99'));
});

test('revokeDevice_Unlocked_WindowClosed', async () => {
  const { deviceStore, device, unlock } = await setUp();
  await unlock.setPassword(device.id, 'secret123');
  assert.equal(unlock.isUnlocked(device.id), true);

  await deviceStore.revoke(device.id);

  assert.equal(unlock.isUnlocked(device.id), false);
});
