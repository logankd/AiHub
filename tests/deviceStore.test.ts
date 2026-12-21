import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createDeviceStore, hashToken } from '../src/server/deviceStore.ts';
import { closeDeviceSockets, trackSocket } from '../src/server/remoteSockets.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

let tempLogFolder: TempLogFolder;
let workFolder: string;
const thirtyDays = 30 * 24 * 60 * 60 * 1000;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-device-store-test-');
  workFolder = mkdtempSync(join(tmpdir(), 'aihub-device-store-'));
});

after(async () => {
  rmSync(workFolder, { recursive: true, force: true });
  await tempLogFolder.restore();
});

function buildToken(seed: string): string {
  return seed.repeat(43).slice(0, 43);
}

test('findByToken_KnownToken_ReturnsDevice', async () => {
  const filePath = join(workFolder, 'known.json');
  const store = createDeviceStore(filePath);
  const token = buildToken('a');
  await store.add({ tokenHash: hashToken(token), label: 'Pixel', lifetimeMilliseconds: thirtyDays });

  const device = store.findByToken(token);

  assert.equal(device?.label, 'Pixel');
  assert.equal('tokenHash' in (device ?? {}), false);
  assert.equal(readFileSync(filePath, 'utf8').includes(token), false);
});

test('findByToken_Revoked_ReturnsUndefined', async () => {
  const store = createDeviceStore(join(workFolder, 'revoked.json'));
  const token = buildToken('b');
  const added = await store.add({ tokenHash: hashToken(token), label: 'Pixel', lifetimeMilliseconds: thirtyDays });

  assert.equal(await store.revoke((added as { device: { id: string } }).device.id), true);

  assert.equal(store.findByToken(token), undefined);
});

test('findByToken_Expired_ReturnsUndefined', async () => {
  let now = Date.parse('2026-12-21T10:00:00Z');
  const store = createDeviceStore(join(workFolder, 'expired.json'), { readNow: () => now });
  const token = buildToken('c');
  await store.add({ tokenHash: hashToken(token), label: 'Pixel', lifetimeMilliseconds: thirtyDays });

  now += thirtyDays + 1000;

  assert.equal(store.findByToken(token), undefined);
  assert.equal(store.list().length, 0);
});

test('add_SixthDevice_RefusedDeviceLimit', async () => {
  const store = createDeviceStore(join(workFolder, 'limit.json'));
  for (const seed of ['d', 'e', 'f', 'g', 'h']) {
    await store.add({ tokenHash: hashToken(buildToken(seed)), label: seed, lifetimeMilliseconds: thirtyDays });
  }

  const sixth = await store.add({ tokenHash: hashToken(buildToken('i')), label: 'i', lifetimeMilliseconds: thirtyDays });

  assert.deepEqual(sixth, { refusal: 'device_limit' });
});

test('revokeDevice_OpenSocket_SocketClosed', () => {
  let isClosed = false;
  trackSocket('device-with-socket', () => {
    isClosed = true;
  });

  const closedCount = closeDeviceSockets('device-with-socket', 'test');

  assert.equal(closedCount, 1);
  assert.equal(isClosed, true);
});

test('findByToken_ExpiredDeviceWithSocketAndPush_ClosesSocketAndRemovesPush', async () => {
  let now = Date.parse('2026-12-21T10:00:00Z');
  const removedPushes: string[] = [];
  const store = createDeviceStore(join(workFolder, 'expired-cleanup.json'), { readNow: () => now, removePush: async deviceId => { removedPushes.push(deviceId); return true; } });
  const token = buildToken('j');
  const added = await store.add({ tokenHash: hashToken(token), label: 'Pixel', lifetimeMilliseconds: thirtyDays });
  const deviceId = 'device' in added ? added.device.id : '';
  let isClosed = false;
  trackSocket(deviceId, () => {
    isClosed = true;
  });

  now += thirtyDays + 1000;
  store.findByToken(token);

  assert.equal(isClosed, true);
  assert.deepEqual(removedPushes, [deviceId]);
});
