import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { AiHubConfig } from '../src/server/config.ts';
import { createDeviceStore } from '../src/server/deviceStore.ts';
import type { DeviceStore } from '../src/server/deviceStore.ts';
import { createPairing } from '../src/server/pairing.ts';
import type { Pairing } from '../src/server/pairing.ts';
import { markPhoneCaller, startRemoteListener } from '../src/server/remoteApp.ts';
import { readCallerKind } from '../src/server/callerKind.ts';
import { sendRemoteRequest, testRemoteHost, testRemoteLogin } from './helpers/remoteRequest.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const indexHtml = '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Fake</title><script type="module" src="/assets/app-abc123.js"></script></head><body></body></html>';
let tempLogFolder: TempLogFolder;
let workFolder: string;
let distFolder: string;
let remotePort: number;
let listener: ReturnType<typeof startRemoteListener>;
let deviceStore: DeviceStore;
let pairing: Pairing;
let deviceCookie: string;

async function findFreePort(): Promise<number> {
  return await new Promise(resolve => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function buildConfig(port: number): AiHubConfig {
  return { storyRoots: [], prices: {}, remote: { host: testRemoteHost, login: testRemoteLogin, port } };
}

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-remote-app-test-');
  workFolder = mkdtempSync(join(tmpdir(), 'aihub-remote-app-dist-'));
  distFolder = join(workFolder, 'dist');
  mkdirSync(join(distFolder, 'assets'), { recursive: true });
  writeFileSync(join(distFolder, 'index.html'), indexHtml);
  writeFileSync(join(distFolder, 'assets', 'app-abc123.js'), 'console.log("fake");');
  mkdirSync(join(distFolder, 'fonts'), { recursive: true });
  writeFileSync(join(distFolder, 'sw.js'), 'importScripts("/sw-assets.js");');
  writeFileSync(join(distFolder, 'fonts', 'fake.woff2'), 'font');
  remotePort = await findFreePort();
  deviceStore = createDeviceStore(join(workFolder, 'devices.json'));
  pairing = createPairing({ deviceStore });
  listener = startRemoteListener({ config: buildConfig(remotePort), webMode: 'dist', distFolder, deskPort: 4317, deviceStore, pairing });
  assert.equal(await listener?.ready, true);
  const paired = await sendRemoteRequest(remotePort, 'POST', '/api/pair', { 'content-type': 'application/json' }, JSON.stringify({ code: pairing.startPairing().code, label: 'Test phone' }));
  assert.equal(paired.status, 204);
  deviceCookie = String(paired.headers['set-cookie']).split(';')[0];
});

after(async () => {
  await listener?.close();
  rmSync(workFolder, { recursive: true, force: true });
  await tempLogFolder.restore();
});

test('remoteApp_UnlistedPaths_Return404', async () => {
  const getPaths = ['/mcp', '/pty', '/api/config', '/API/config', '/api/diagnostics/profile', '/api/Needs', '/api/csp/'];
  for (const path of getPaths) {
    const response = await sendRemoteRequest(remotePort, 'GET', path, { cookie: deviceCookie });
    assert.equal(response.status, 404, `GET ${path}`);
    assert.doesNotMatch(response.body, /<html/);
  }

  const shutdown = await sendRemoteRequest(remotePort, 'POST', '/api/shutdown', { cookie: deviceCookie });
  assert.equal(shutdown.status, 404);
});

test('remoteApp_Index_HasRemoteMarkerViewportFitAndReportOnlyCsp', async () => {
  const response = await sendRemoteRequest(remotePort, 'GET', '/');

  assert.equal(response.status, 200);
  assert.match(response.body, /<html data-remote="1" lang="en">/);
  assert.match(response.body, /content="width=device-width, initial-scale=1, viewport-fit=cover"/);
  assert.match(String(response.headers['content-security-policy-report-only']), /report-uri \/api\/csp/);
});

test('remoteApp_SwAssets_ListsOnlyBuiltFiles', async () => {
  const response = await sendRemoteRequest(remotePort, 'GET', '/sw-assets.js');

  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-cache');
  assert.match(response.body, /^self\.__assets = /);
  const assets = JSON.parse(response.body.replace(/^self\.__assets = /, '').replace(/;\s*$/, ''));
  assert.deepEqual(assets.files, ['/', '/assets/app-abc123.js', '/fonts/fake.woff2']);
  assert.match(assets.version, /^[0-9a-f]{16}$/);
  assert.equal(readdirSync(distFolder).includes('sw-assets.js'), false);
  const worker = await sendRemoteRequest(remotePort, 'GET', '/sw.js');
  assert.equal(worker.status, 200);
  assert.equal(worker.headers['service-worker-allowed'], '/');
  assert.equal(worker.headers['cache-control'], 'no-cache');
});

test('markPhoneCaller_AnyRequest_SetsCallerKindPhone', async () => {
  const response = { locals: {} as Record<string, unknown> };
  let isNextCalled = false;

  markPhoneCaller({} as never, response as never, () => {
    isNextCalled = true;
  });

  assert.equal(readCallerKind(response), 'phone');
  assert.equal(isNextCalled, true);
  assert.equal((await sendRemoteRequest(remotePort, 'GET', '/assets/app-abc123.js')).status, 200);
});

test('startRemoteListener_DevWebMode_NotStarted', () => {
  assert.equal(startRemoteListener({ config: buildConfig(4436), webMode: 'dev', distFolder, deskPort: 4317, deviceStore, pairing }), undefined);
});

test('startRemoteListener_NoRemoteConfig_NotStarted', () => {
  assert.equal(startRemoteListener({ config: { storyRoots: [], prices: {} }, webMode: 'dist', distFolder, deskPort: 4317, deviceStore, pairing }), undefined);
});

test('remoteApp_ApiWithoutDeviceCookie_Returns401', async () => {
  const response = await sendRemoteRequest(remotePort, 'GET', '/api/pair');

  assert.equal(response.status, 401);
  assert.deepEqual(JSON.parse(response.body), { error: 'not_paired' });
});

test('remoteApp_PairStartOnRemote_Returns404', async () => {
  const response = await sendRemoteRequest(remotePort, 'POST', '/api/pair/start', { cookie: deviceCookie });

  assert.equal(response.status, 404);
});

test('remoteApp_PairedDeviceCookie_GetPairReturnsDevice', async () => {
  const response = await sendRemoteRequest(remotePort, 'GET', '/api/pair', { cookie: deviceCookie });

  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).device.label, 'Test phone');
});

test('remoteApp_UpperCaseApiOrPtyWithoutCookie_Returns401', async () => {
  for (const path of ['/API/x', '/pty', '/Mcp', '/PTY/x']) {
    const response = await sendRemoteRequest(remotePort, 'GET', path);

    assert.equal(response.status, 401, path);
    assert.deepEqual(JSON.parse(response.body), { error: 'not_paired' });
  }
});

test('remoteApp_MalformedJsonBodyToPair_LogsNoPartOfBody', async () => {
  const secretText = 'secret-pairing-code-xyz';

  const response = await sendRemoteRequest(remotePort, 'POST', '/api/pair', { 'content-type': 'application/json' }, `{"code": "${secretText}`);

  assert.equal(response.status, 400);
  const logText = readdirSync(tempLogFolder.path).map(fileName => readFileSync(join(tempLogFolder.path, fileName), 'utf8')).join('\n');
  assert.match(logText, /remote_request_failed/);
  assert.doesNotMatch(logText, /secret-pairing-code-xyz/);
});
