import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

interface FakeRequest {
  method: string;
  url: string;
  mode: string;
}

interface WorkerHarness {
  cacheStore: Map<string, Map<string, string>>;
  fetchedUrls: string[];
  isOffline: boolean;
  isClaimed: boolean;
  handlers: Record<string, (event: Record<string, unknown>) => void>;
  shownNotifications: { title: string; options: Record<string, unknown> }[];
  badgeCounts: number[];
  openWindows: { focusCount: number; messages: unknown[] }[];
  openedUrls: string[];
}

const origin = 'https://aihub.example.ts.net';
const assetList = ['/', '/assets/app-abc.js', '/fonts/inter.woff2'];
const workerSource = readFileSync(join(import.meta.dirname, '..', 'src', 'web', 'public', 'sw.js'), 'utf8');

function pathOf(input: string | FakeRequest): string {
  return typeof input === 'string' ? input : new URL(input.url).pathname;
}

function loadWorker(version: string, existingCaches: string[] = []): WorkerHarness {
  const harness: WorkerHarness = { cacheStore: new Map(), fetchedUrls: [], isOffline: false, isClaimed: false, handlers: {}, shownNotifications: [], badgeCounts: [], openWindows: [], openedUrls: [] };
  for (const name of existingCaches) {
    harness.cacheStore.set(name, new Map([['/', 'old shell']]));
  }

  const fakeCaches = {
    open: async (name: string) => {
      const store = harness.cacheStore.get(name) ?? new Map<string, string>();
      harness.cacheStore.set(name, store);
      return {
        addAll: async (paths: string[]) => {
          for (const path of paths) {
            store.set(path, `cached ${path}`);
          }
        },
        put: async (request: FakeRequest, response: { body: string }) => {
          store.set(pathOf(request), response.body);
        },
      };
    },
    match: async (input: string | FakeRequest) => {
      for (const store of harness.cacheStore.values()) {
        const body = store.get(pathOf(input));
        if (body !== undefined) {
          return { ok: true, body, clone: () => ({ body }) };
        }
      }

      return undefined;
    },
    keys: async () => [...harness.cacheStore.keys()],
    delete: async (name: string) => harness.cacheStore.delete(name),
  };
  const fakeFetch = async (request: FakeRequest) => {
    harness.fetchedUrls.push(request.url);
    if (harness.isOffline) {
      throw new Error('offline');
    }

    return { ok: true, body: `network ${pathOf(request)}`, clone: () => ({ body: `network ${pathOf(request)}` }) };
  };
  const fakeSelf: Record<string, unknown> = {
    location: { origin },
    clients: {
      claim: async () => { harness.isClaimed = true; },
      matchAll: async () => harness.openWindows.map(openWindow => ({
        focus: async () => { openWindow.focusCount += 1; },
        postMessage: (message: unknown) => { openWindow.messages.push(message); },
      })),
      openWindow: async (url: string) => { harness.openedUrls.push(url); },
    },
    registration: {
      showNotification: async (title: string, options: Record<string, unknown>) => { harness.shownNotifications.push({ title, options }); },
    },
    navigator: {
      setAppBadge: async (count: number) => { harness.badgeCounts.push(count); },
    },
    addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
      harness.handlers[type] = handler;
    },
  };
  const context = createContext({
    self: fakeSelf,
    caches: fakeCaches,
    fetch: fakeFetch,
    URL,
    importScripts: () => {
      fakeSelf.__assets = { version, files: assetList };
    },
  });
  runInContext(workerSource, context);
  return harness;
}

async function runLifecycle(harness: WorkerHarness, type: 'install' | 'activate'): Promise<void> {
  const waits: Promise<unknown>[] = [];
  harness.handlers[type]({ waitUntil: (promise: Promise<unknown>) => waits.push(promise) });
  await Promise.all(waits);
}

function runFetch(harness: WorkerHarness, request: FakeRequest): { responded: Promise<{ body: string }> | undefined } {
  const result: { responded: Promise<{ body: string }> | undefined } = { responded: undefined };
  harness.handlers.fetch({ request, respondWith: (promise: Promise<{ body: string }>) => { result.responded = promise; } });
  return result;
}

function buildRequest(path: string, mode = 'cors'): FakeRequest {
  return { method: 'GET', url: `${origin}${path}`, mode };
}

test('serviceWorker_Install_PrecachesAssetList', async () => {
  const harness = loadWorker('v1');

  await runLifecycle(harness, 'install');

  assert.deepEqual([...(harness.cacheStore.get('aihub-shell-v1') as Map<string, string>).keys()], assetList);
});

test('serviceWorker_ApiRequest_NotIntercepted', () => {
  const harness = loadWorker('v1');

  assert.equal(runFetch(harness, buildRequest('/api/needs')).responded, undefined);
});

test('serviceWorker_PtyRequest_NotIntercepted', () => {
  const harness = loadWorker('v1');

  assert.equal(runFetch(harness, buildRequest('/pty', 'websocket')).responded, undefined);
});

test('serviceWorker_AssetRequest_ServedFromCache', async () => {
  const harness = loadWorker('v1');
  await runLifecycle(harness, 'install');

  const result = runFetch(harness, buildRequest('/assets/app-abc.js'));

  assert.equal((await result.responded)?.body, 'cached /assets/app-abc.js');
  assert.deepEqual(harness.fetchedUrls, []);
});

test('serviceWorker_NavigationOffline_FallsBackToRoot', async () => {
  const harness = loadWorker('v1');
  await runLifecycle(harness, 'install');
  harness.isOffline = true;

  const result = runFetch(harness, buildRequest('/', 'navigate'));

  assert.equal((await result.responded)?.body, 'cached /');
});

test('serviceWorker_Activate_DeletesOlderVersionCaches', async () => {
  const harness = loadWorker('v2', ['aihub-shell-v1', 'unrelated-cache']);
  await runLifecycle(harness, 'install');

  await runLifecycle(harness, 'activate');

  assert.deepEqual([...harness.cacheStore.keys()].sort(), ['aihub-shell-v2', 'unrelated-cache']);
  assert.equal(harness.isClaimed, true);
});

test('serviceWorker_NonNavigationUnknownPath_NotIntercepted', () => {
  const harness = loadWorker('v1');

  assert.equal(runFetch(harness, buildRequest('/somewhere.json')).responded, undefined);
});

async function runPush(harness: WorkerHarness, event: Record<string, unknown>): Promise<void> {
  const waits: Promise<unknown>[] = [];
  harness.handlers.push({ ...event, waitUntil: (promise: Promise<unknown>) => waits.push(promise) });
  await Promise.all(waits);
}

async function runNotificationClick(harness: WorkerHarness, id: string): Promise<{ isClosed: boolean }> {
  const result = { isClosed: false };
  const waits: Promise<unknown>[] = [];
  harness.handlers.notificationclick({
    notification: { close: () => { result.isClosed = true; }, data: { id } },
    waitUntil: (promise: Promise<unknown>) => waits.push(promise),
  });
  await Promise.all(waits);
  return result;
}

test('serviceWorker_PushWithBadData_StillShowsNotification', async () => {
  const harness = loadWorker('v1');

  await runPush(harness, { data: { json: () => { throw new Error('not json'); } } });

  assert.equal(harness.shownNotifications.length, 1);
  assert.equal(harness.shownNotifications[0].title, 'AiHub needs you');
  assert.deepEqual(harness.badgeCounts, []);
});

test('serviceWorker_PushWithPayload_ShowsTaggedNotificationAndSetsBadge', async () => {
  const harness = loadWorker('v1');

  await runPush(harness, { data: { json: () => ({ kind: 'gate', id: 'need-7', count: 3 }) } });

  assert.equal(harness.shownNotifications[0].options.tag, 'need-7');
  assert.deepEqual(harness.badgeCounts, [3]);
});

test('serviceWorker_NotificationClickOpenWindow_FocusesIt', async () => {
  const harness = loadWorker('v1');
  harness.openWindows.push({ focusCount: 0, messages: [] });

  const result = await runNotificationClick(harness, 'need-7');

  assert.equal(result.isClosed, true);
  assert.equal(harness.openWindows[0].focusCount, 1);
  assert.equal(JSON.stringify(harness.openWindows[0].messages), JSON.stringify([{ type: 'open-need', id: 'need-7' }]));
  assert.deepEqual(harness.openedUrls, []);
});

test('serviceWorker_NotificationClickNoWindow_OpensNew', async () => {
  const harness = loadWorker('v1');

  await runNotificationClick(harness, 'need-7');

  assert.deepEqual(harness.openedUrls, ['/#/needs']);
});
