import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import { dayLogPath } from '../src/server/diagnostics.ts';
import { createNeedsStore } from '../src/server/needsStore.ts';
import { createPhoneApi } from '../src/server/phoneApi.ts';
import type { DeviceStore, PublicDevice } from '../src/server/deviceStore.ts';
import type { Pairing } from '../src/server/pairing.ts';
import { registerUiRoutes } from '../src/server/uiRoutes.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const device: PublicDevice = { id: 'device-1', label: 'Test phone', createdAt: '2026-12-21T00:00:00.000Z', expiresAt: '2027-01-20T00:00:00.000Z', lastSeenAt: '2026-12-21T00:00:00.000Z' };
const jsonHeaders = { 'content-type': 'application/json' };

let tempLogFolder: TempLogFolder;
let savedDiagnostics: string | undefined;
let folderCount = 0;
const openServers: Server[] = [];

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-ui-theme-test-');
  savedDiagnostics = process.env.AIHUB_DIAGNOSTICS;
  process.env.AIHUB_DIAGNOSTICS = '1';
});

after(async () => {
  for (const server of openServers) {
    server.closeAllConnections();
    server.close();
  }

  if (savedDiagnostics === undefined) {
    delete process.env.AIHUB_DIAGNOSTICS;
  } else {
    process.env.AIHUB_DIAGNOSTICS = savedDiagnostics;
  }

  await tempLogFolder.restore();
});

function nextFolder(): string {
  folderCount += 1;
  return join(tempLogFolder.path, `theme-${folderCount}`);
}

async function listen(app: express.Express): Promise<string> {
  const server = app.listen(0, '127.0.0.1');
  openServers.push(server);
  await new Promise(resolve => server.once('listening', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function startDesk(dataFolder: string, port: number) {
  const needsStore = createNeedsStore({ dataFolder, port });
  const app = express();
  app.use(express.json());
  registerUiRoutes(app, {
    needsStore,
    readOpenGateCount: async () => 0,
    listStories: async () => [],
    readSessions: async () => ({ sessions: [], runs: [] }),
    readLedger: async () => ({ items: [], files: [] }),
    readHubSources: async () => ({ hub: undefined, inboxSource: undefined, slackSource: undefined }),
    now: () => new Date('2026-12-21T08:00:00.000Z'),
  });
  const baseUrl = await listen(app);
  return { needsStore, baseUrl };
}

async function startPhone(readTheme: () => string): Promise<string> {
  const data = {
    buildNeedsResponse: async () => ({ capabilities: {} }),
    registerEventRoutes: () => undefined,
    isUnlocked: () => false,
    readTheme,
  };
  const deviceStore = { list: () => [device] } as unknown as DeviceStore;
  const app = express();
  app.use((_request, response, next) => {
    response.locals.remoteDevice = device;
    next();
  });
  app.use(express.json());
  app.use(createPhoneApi({ readNow: () => Date.now(), pairing: {} as Pairing, deviceStore, data: data as never }));
  return await listen(app);
}

function putTheme(baseUrl: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/api/ui/theme`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify(body) });
}

async function waitForLogText(pattern: RegExp): Promise<boolean> {
  const logPath = dayLogPath(tempLogFolder.path, new Date());
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (existsSync(logPath) && pattern.test(readFileSync(logPath, 'utf8'))) {
      return true;
    }

    await new Promise(resolve => setTimeout(resolve, 50));
  }

  return false;
}

test('setTheme_Dark_IsReadBackAfterReload', async () => {
  const dataFolder = nextFolder();
  const store = createNeedsStore({ dataFolder, port: 1 });
  await store.setTheme('dark');

  const reopened = createNeedsStore({ dataFolder, port: 1 });

  assert.equal(reopened.readTheme(), 'dark');
});

test('getTheme_NothingStored_AnswersSystem', async () => {
  const { baseUrl } = await startDesk(nextFolder(), 2);

  const response = await fetch(`${baseUrl}/api/ui/theme`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { theme: 'system' });
});

test('readTheme_StoredPurple_ReadsSystemAndLogs', async () => {
  const dataFolder = nextFolder();
  await mkdir(dataFolder, { recursive: true });
  await writeFile(join(dataFolder, 'needs-3.json'), JSON.stringify({ firstSeenAt: {}, seen: {}, theme: 'purple' }));

  const store = createNeedsStore({ dataFolder, port: 3 });

  assert.equal(store.readTheme(), 'system');
  assert.equal(await waitForLogText(/"event":"needs_store_field_ignored"[^\n]*"field":"theme"/), true);
});

test('putTheme_Light_DeskRouteServesLight', async () => {
  const { baseUrl } = await startDesk(nextFolder(), 4);

  const putResponse = await putTheme(baseUrl, { theme: 'light' });
  const getResponse = await fetch(`${baseUrl}/api/ui/theme`);

  assert.equal(putResponse.status, 200);
  assert.deepEqual(await getResponse.json(), { theme: 'light' });
});

test('putTheme_UnknownValue_Answers400', async () => {
  const { baseUrl, needsStore } = await startDesk(nextFolder(), 5);
  await putTheme(baseUrl, { theme: 'light' });

  const response = await putTheme(baseUrl, { theme: 'purple' });

  assert.equal(response.status, 400);
  assert.equal(needsStore.readTheme(), 'light');
});

test('phoneGetTheme_AfterDeskPut_ServesTheSameValue', async () => {
  const { baseUrl, needsStore } = await startDesk(nextFolder(), 6);
  const phoneUrl = await startPhone(() => needsStore.readTheme());
  await putTheme(baseUrl, { theme: 'dark' });

  const response = await fetch(`${phoneUrl}/api/ui/theme`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { theme: 'dark' });
});
