import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createDeviceStore } from '../src/server/deviceStore.ts';
import { buildDeviceCookie, createPairing } from '../src/server/pairing.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

let tempLogFolder: TempLogFolder;
let workFolder: string;
let fileCounter = 0;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-pairing-test-');
  workFolder = mkdtempSync(join(tmpdir(), 'aihub-pairing-'));
});

after(async () => {
  rmSync(workFolder, { recursive: true, force: true });
  await tempLogFolder.restore();
});

function buildPairing(readNow: () => number = () => Date.now()): { pairing: ReturnType<typeof createPairing>; filePath: string } {
  fileCounter += 1;
  const filePath = join(workFolder, `devices-${fileCounter}.json`);
  const deviceStore = createDeviceStore(filePath, { readNow });
  return { pairing: createPairing({ deviceStore, readNow }), filePath };
}

test('startPairing_Called_Returns24CharacterCodeAndFiveMinuteExpiry', () => {
  const now = Date.parse('2026-12-21T10:00:00Z');
  const { pairing } = buildPairing(() => now);

  const started = pairing.startPairing();

  assert.match(started.code, /^[A-Za-z0-9_-]{24}$/);
  assert.equal(Date.parse(started.expiresAt), now + 5 * 60 * 1000);
});

test('redeemPairing_RightCode_ReturnsTokenAndStoresOnlyHash', async () => {
  const { pairing, filePath } = buildPairing();
  const { code } = pairing.startPairing();

  const result = await pairing.redeemPairing(code, 'Pixel');

  assert.ok('token' in result);
  assert.match(result.token, /^[A-Za-z0-9_-]{43}$/);
  const fileText = readFileSync(filePath, 'utf8');
  assert.equal(fileText.includes(result.token), false);
  assert.equal(fileText.includes(code), false);
});

test('redeemPairing_SameCodeTwice_SecondRefused', async () => {
  const { pairing } = buildPairing();
  const { code } = pairing.startPairing();

  await pairing.redeemPairing(code, 'Pixel');
  const second = await pairing.redeemPairing(code, 'Pixel');

  assert.deepEqual(second, { refusal: 'no_pending_code' });
});

test('redeemPairing_AfterFiveMinutes_RefusedExpired', async () => {
  let now = Date.parse('2026-12-21T10:00:00Z');
  const { pairing } = buildPairing(() => now);
  const { code } = pairing.startPairing();

  now += 5 * 60 * 1000 + 1;
  const result = await pairing.redeemPairing(code, 'Pixel');

  assert.deepEqual(result, { refusal: 'expired' });
});

test('redeemPairing_SixthAttemptInMinute_RefusedRateLimited', async () => {
  const { pairing } = buildPairing();
  const { code } = pairing.startPairing();

  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.deepEqual(await pairing.redeemPairing('wrong-code', 'Pixel'), { refusal: 'wrong_code' });
  }

  assert.deepEqual(await pairing.redeemPairing(code, 'Pixel'), { refusal: 'rate_limited' });
});

test('buildDeviceCookie_Token_HasHostPrefixHttpOnlySecureStrictThirtyDays', () => {
  const cookie = buildDeviceCookie('abc');

  assert.equal(cookie, '__Host-aihub_dev=abc; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000');
});
