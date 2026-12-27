import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import express from 'express';
import type { Request as ExpressRequest, Response as ExpressResponse, Router } from 'express';
import { readCallerKind } from '../src/server/callerKind.ts';
import { defaultHubSettings } from '../src/server/config.ts';
import type { DeviceStore, PublicDevice } from '../src/server/deviceStore.ts';
import { registerEventRoutes, startLiveEvents } from '../src/server/events.ts';
import type { NeedsDeps } from '../src/server/needs.ts';
import { registerNeedsRoutes } from '../src/server/needsRoutes.ts';
import type { QuestionReplyDeps } from '../src/server/needsRoutes.ts';
import type { Pairing } from '../src/server/pairing.ts';
import { createPhoneApi } from '../src/server/phoneApi.ts';
import type { PhoneDataDeps } from '../src/server/phoneApi.ts';
import { createPushStore } from '../src/server/pushStore.ts';
import type { PushStore } from '../src/server/pushStore.ts';
import type { Unlock } from '../src/server/unlock.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const device: PublicDevice = { id: 'device-1', label: 'Test phone', createdAt: '2026-12-21T00:00:00.000Z', expiresAt: '2027-01-20T00:00:00.000Z', lastSeenAt: '2026-12-21T00:00:00.000Z' };
const jsonHeaders = { 'Content-Type': 'application/json' };
const elevenMinutes = 11 * 60 * 1000;

interface Calls {
  seen: unknown[];
  reply: unknown[];
  answer: { body: unknown; callerKind: string }[];
}

interface Harness {
  baseUrl: string;
  calls: Calls;
  clock: { now: number };
}

let tempLogFolder: TempLogFolder;
let live: { stop(): void } | undefined;
const servers: Server[] = [];
const pushFolders: string[] = [];
const controllers: AbortController[] = [];

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-phone-api-test-');
});

afterEach(() => {
  for (const controller of controllers.splice(0)) {
    controller.abort();
  }

  live?.stop();
  live = undefined;
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

after(async () => {
  for (const folder of pushFolders) {
    rmSync(folder, { recursive: true, force: true });
  }

  await tempLogFolder.restore();
});

async function startHarness(overrides: Partial<PhoneDataDeps> = {}, isDeviceListed = true, unlock?: Unlock, push?: PushStore): Promise<Harness> {
  const calls: Calls = { seen: [], reply: [], answer: [] };
  const clock = { now: Date.parse('2026-12-21T10:00:00.000Z') };
  live = startLiveEvents({ readTopics: { needs: async () => ({ needs: [] }) }, startedAt: '2026-12-21T00:00:00.000Z', tickMilliseconds: 20, hiddenTickMilliseconds: 20, heartbeatMilliseconds: 50 });
  const data: PhoneDataDeps = {
    buildNeedsResponse: async () => ({ needs: [], capabilities: { answerScope: true, answerOption: true, questionReply: true } }) as { capabilities: object },
    answerHandler: async (request: ExpressRequest, response: ExpressResponse) => {
      calls.answer.push({ body: request.body, callerKind: readCallerKind(response) });
      response.json({ id: 'answer-1' });
    },
    needsHandlers: {
      handleSeen: async (request: ExpressRequest, response: ExpressResponse) => {
        calls.seen.push(request.body);
        response.json({ isKnown: true });
      },
      handleReply: async (request: ExpressRequest, response: ExpressResponse) => {
        calls.reply.push(request.body);
        response.json({ agentItemId: 'item-1' });
      },
    },
    listStories: async () => [{ id: 'story-one' }],
    listChats: async () => [{ sessionId: 'chat-one' }],
    searchHandler: async (_request: ExpressRequest, response: ExpressResponse) => {
      response.json({ query: 'test', groups: [{ group: 'Hub items', profile: null, results: [] }] });
    },
    registerEventRoutes: (mount: Router) => registerEventRoutes(mount),
    isUnlocked: () => false,
    ...overrides,
  };
  const deviceStore = { list: () => (isDeviceListed ? [device] : []) } as unknown as DeviceStore;
  const app = express();
  app.use((_request, response, next) => {
    response.locals.remoteDevice = device;
    next();
  });
  app.use(express.json());
  app.use(createPhoneApi({ readNow: () => clock.now, pairing: {} as Pairing, deviceStore, data, unlock, push }));
  app.use((_request, response) => {
    response.status(404).json({ error: 'No such route' });
  });
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise(resolve => server.once('listening', resolve));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls, clock };
}

function buildUnlockStub(): Unlock {
  return {
    status: () => ({ hasPassword: true, isUnlocked: false, unlockedUntil: null }),
    isUnlocked: () => false,
    setPassword: async () => ({ refusal: 'already_set' }),
    verifyPassword: async () => ({ refusal: 'wrong_password' }),
    changePassword: async () => ({ refusal: 'wrong_password' }),
    lock: () => false,
  };
}

async function postJson(baseUrl: string, path: string, body: unknown): Promise<Response> {
  return await fetch(`${baseUrl}${path}`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) });
}

async function openStream(baseUrl: string, query: string): Promise<Response> {
  const controller = new AbortController();
  controllers.push(controller);
  return await fetch(`${baseUrl}/api/events?${query}`, { signal: controller.signal });
}

function presenceBody(clientId: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { clientId, isVisible: true, hasFocus: false, kind: 'phone', ...extra };
}

test('phoneApi_GetNeedsPaired_ReturnsNeedsBodyWithAnswerScopeOff', async () => {
  const { baseUrl } = await startHarness();

  const response = await fetch(`${baseUrl}/api/needs`);
  const body = await response.json() as { capabilities: Record<string, boolean> };

  assert.equal(response.status, 200);
  assert.equal(body.capabilities.answerScope, false);
  assert.equal(body.capabilities.answerOption, true);
});

test('phoneApi_NeedsSeenId_CallsSeenHandler', async () => {
  const { baseUrl, calls } = await startHarness();

  const response = await postJson(baseUrl, '/api/needs/seen', { id: 'question:1' });

  assert.equal(response.status, 200);
  assert.deepEqual(calls.seen, [{ id: 'question:1' }]);
});

test('phoneApi_NeedsSeenInboxOpened_Returns400', async () => {
  const { baseUrl, calls } = await startHarness();

  const response = await postJson(baseUrl, '/api/needs/seen', { inboxOpened: true });

  assert.equal(response.status, 400);
  assert.deepEqual(calls.seen, []);
});

test('phoneApi_AnswerScopeOnce_CallsAnswerHandlerWithPhoneCaller', async () => {
  const { baseUrl, calls } = await startHarness();

  const response = await postJson(baseUrl, '/api/stories/story-one/requests/request-1/answer', { decision: 'approve' });

  assert.equal(response.status, 200);
  assert.deepEqual(calls.answer, [{ body: { decision: 'approve', scope: 'once' }, callerKind: 'phone' }]);
});

test('phoneApi_AnswerScopeStory_Returns400AndHandlerNotCalled', async () => {
  const { baseUrl, calls } = await startHarness();

  const response = await postJson(baseUrl, '/api/stories/story-one/requests/request-1/answer', { decision: 'approve', scope: 'story' });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'remote_answer_scope_refused' });
  assert.deepEqual(calls.answer, []);
});

test('phoneApi_AnswerWithReasonLocked_Returns403', async () => {
  const { baseUrl, calls } = await startHarness();

  const response = await postJson(baseUrl, '/api/stories/story-one/requests/request-1/answer', { decision: 'approve', scope: 'once', reason: 'go ahead' });

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'remote_answer_text_needs_unlock' });
  assert.deepEqual(calls.answer, []);
});

test('phoneApi_AnswerBareApproveLocked_Allowed', async () => {
  const { baseUrl, calls } = await startHarness();

  const response = await postJson(baseUrl, '/api/stories/story-one/requests/request-1/answer', { decision: 'refuse', scope: 'once' });

  assert.equal(response.status, 200);
  assert.equal(calls.answer.length, 1);
});

test('phoneApi_AnswerWithReasonUnlocked_Allowed', async () => {
  const { baseUrl, calls } = await startHarness({ isUnlocked: () => true });

  const response = await postJson(baseUrl, '/api/stories/story-one/requests/request-1/answer', { decision: 'approve', scope: 'once', reason: 'go ahead' });

  assert.equal(response.status, 200);
  assert.equal(calls.answer.length, 1);
});

test('phoneApi_UnlockStatusPaired_ReturnsLockedState', async () => {
  const { baseUrl } = await startHarness({}, true, buildUnlockStub());

  const response = await fetch(`${baseUrl}/api/unlock`);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { hasPassword: true, isUnlocked: false, unlockedUntil: null });
});

test('phoneApi_UnlockVerifyWrongPassword_Returns403', async () => {
  const { baseUrl } = await startHarness({}, true, buildUnlockStub());

  const response = await postJson(baseUrl, '/api/unlock/verify', { password: 'wrong' });

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'wrong_password' });
});

test('phoneApi_UnlockVerifySixWrongPasswords_SixthReturns429', async () => {
  const { baseUrl } = await startHarness({}, true, buildUnlockStub());
  const statuses: number[] = [];

  for (let attempt = 0; attempt < 6; attempt += 1) {
    statuses.push((await postJson(baseUrl, '/api/unlock/verify', { password: 'wrong' })).status);
  }

  assert.deepEqual(statuses, [403, 403, 403, 403, 403, 429]);
});

test('phoneApi_ReplyTextLocked_Returns403', async () => {
  const { baseUrl, calls } = await startHarness();

  const response = await postJson(baseUrl, '/api/stories/story-one/messages/message-1/reply', { text: 'do it' });

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'remote_reply_needs_unlock' });
  assert.deepEqual(calls.reply, []);
});

test('phoneApi_ReplyTextNotString_LockedReturns403', async () => {
  const { baseUrl, calls } = await startHarness();

  const response = await postJson(baseUrl, '/api/stories/story-one/messages/message-1/reply', { text: 5 });

  assert.equal(response.status, 403);
  assert.deepEqual(calls.reply, []);
});

test('phoneApi_ReplyOptionOnlyLocked_Allowed', async () => {
  const { baseUrl, calls } = await startHarness();

  const response = await postJson(baseUrl, '/api/stories/story-one/messages/message-1/reply', { option: 2 });

  assert.equal(response.status, 200);
  assert.deepEqual(calls.reply, [{ option: 2 }]);
});

test('phoneApi_SeenAnswerReplyWithoutBody_Returns400', async () => {
  const { baseUrl, calls } = await startHarness();

  for (const path of ['/api/needs/seen', '/api/stories/story-one/requests/request-1/answer', '/api/stories/story-one/messages/message-1/reply']) {
    const response = await fetch(`${baseUrl}${path}`, { method: 'POST' });

    assert.equal(response.status, 400, path);
  }

  assert.deepEqual([calls.seen, calls.answer, calls.reply], [[], [], []]);
});

test('phoneApi_GetStories_ReturnsList', async () => {
  const { baseUrl } = await startHarness();

  const response = await fetch(`${baseUrl}/api/stories`);

  assert.deepEqual(await response.json(), [{ id: 'story-one' }]);
});

test('phoneApi_Search_ReturnsHits', async () => {
  const { baseUrl } = await startHarness();

  const response = await fetch(`${baseUrl}/api/hub/search?q=test`);
  const body = await response.json() as { groups: unknown[] };

  assert.equal(response.status, 200);
  assert.equal(body.groups.length, 1);
});

test('phoneApi_EventsSnapshot_ReturnsStoriesAndChats', async () => {
  const { baseUrl } = await startHarness();

  const response = await fetch(`${baseUrl}/api/events/snapshot`);
  const body = await response.json() as { generatedAt: string; stories: unknown; chats: unknown };

  assert.equal(body.generatedAt, '2026-12-21T10:00:00.000Z');
  assert.deepEqual(body.stories, [{ id: 'story-one' }]);
  assert.deepEqual(body.chats, [{ sessionId: 'chat-one' }]);
});

test('phoneApi_EventsPhoneClient_StreamsSnapshotWithNeedsTopic', async () => {
  const { baseUrl } = await startHarness();

  const response = await openStream(baseUrl, 'client=phone-check-0001&visible=1&kind=phone');
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  let text = '';
  while (!text.includes('event: snapshot')) {
    text += new TextDecoder().decode((await reader.read()).value);
  }

  assert.equal(response.status, 200);
  assert.match(text, /"needs":\{"needs":\[\]\}/);
});

test('phoneApi_EventsWithoutPhoneKind_Returns400', async () => {
  const { baseUrl } = await startHarness();

  const response = await openStream(baseUrl, 'client=phone-check-0001&visible=1');

  assert.equal(response.status, 400);
});

test('phoneApi_EventsClientWithoutPhonePrefix_Returns400', async () => {
  const { baseUrl } = await startHarness();

  const response = await openStream(baseUrl, 'client=check-0001&visible=1&kind=phone');

  assert.equal(response.status, 400);
});

test('phoneApi_EventsKindArray_Returns400', async () => {
  const { baseUrl } = await startHarness();

  const response = await openStream(baseUrl, 'client=phone-check-0001&visible=1&kind=phone&kind=desktop');

  assert.equal(response.status, 400);
});

test('phoneApi_EventsClientArray_Returns400', async () => {
  const { baseUrl } = await startHarness();

  const response = await openStream(baseUrl, 'client=phone-check-0001&client=phone-check-0002&visible=1&kind=phone');

  assert.equal(response.status, 400);
});

test('phoneApi_EventsDeviceRevokedBeforeTrack_ResponseClosed', async () => {
  const { baseUrl } = await startHarness({}, false);

  const response = await openStream(baseUrl, 'client=phone-check-0001&visible=1&kind=phone');

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'not_paired' });
});

test('phoneApi_EventsThirdClientIdWithinTenMinutes_Returns400', async () => {
  const { baseUrl } = await startHarness();
  await postJson(baseUrl, '/api/events/presence', presenceBody('phone-check-0001'));
  await postJson(baseUrl, '/api/events/presence', presenceBody('phone-check-0002'));

  const response = await openStream(baseUrl, 'client=phone-check-0003&visible=1&kind=phone');

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'client_limit' });
});

test('phoneApi_EventsOpenStreamIdsCountTowardLimit_ThirdIdReturns400', async () => {
  const { baseUrl, clock } = await startHarness();
  assert.equal((await openStream(baseUrl, 'client=phone-check-0001&visible=1&kind=phone')).status, 200);
  assert.equal((await openStream(baseUrl, 'client=phone-check-0002&visible=1&kind=phone')).status, 200);
  clock.now += elevenMinutes;

  const response = await openStream(baseUrl, 'client=phone-check-0003&visible=1&kind=phone');

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'client_limit' });
});

test('phoneApi_PresencePost_KindForcedToPhone', async () => {
  const postedBodies: unknown[] = [];
  const { baseUrl } = await startHarness({
    registerEventRoutes: mount => {
      mount.post('/api/events/presence', (request, response) => {
        postedBodies.push(request.body);
        response.json({ ok: true });
      });
    },
  });

  const response = await postJson(baseUrl, '/api/events/presence', presenceBody('phone-check-0001', { kind: 'desktop' }));

  assert.equal(response.status, 200);
  assert.equal((postedBodies[0] as { kind: string }).kind, 'phone');
});

test('phoneApi_PresencePostDeskClientId_Returns400', async () => {
  const { baseUrl } = await startHarness();

  const response = await postJson(baseUrl, '/api/events/presence', presenceBody('desk-client-0001', { kind: 'desktop' }));

  assert.equal(response.status, 400);
});

test('phoneApi_PresenceGet_Returns404', async () => {
  const { baseUrl } = await startHarness();

  const response = await fetch(`${baseUrl}/api/events/presence`);

  assert.equal(response.status, 404);
});

test('phoneApi_PresenceBodyKindOrClientArray_Returns400', async () => {
  const { baseUrl } = await startHarness();

  const kindArray = await postJson(baseUrl, '/api/events/presence', presenceBody('phone-check-0001', { kind: ['desktop'] }));
  const clientArray = await postJson(baseUrl, '/api/events/presence', presenceBody(['phone-check-0001']));

  assert.equal(kindArray.status, 400);
  assert.equal(clientArray.status, 400);
});

test('phoneApi_UpperCaseOrTrailingSlashPath_Returns404', async () => {
  const { baseUrl } = await startHarness();

  for (const path of ['/api/Needs', '/api/needs/', '/API/needs', '/api/stories/']) {
    const response = await fetch(`${baseUrl}${path}`);

    assert.equal(response.status, 404, path);
  }
});

test('registerNeedsRoutes_Called_ReturnsReplyAndSeenHandlers', () => {
  const needsDeps: NeedsDeps = {
    listStories: async () => [],
    listRequests: async () => [],
    listAgents: async () => [],
    peekOrchestratorUnread: async () => [],
    readOpenEvents: async () => [],
    listNotifications: () => [],
    listChats: async () => [],
    listRecords: () => [],
    listLiveSessionIds: async () => new Set<string>(),
    readSettings: async () => defaultHubSettings,
    hubStore: () => undefined,
    needsStore: {} as NeedsDeps['needsStore'],
  };
  const replyDeps: QuestionReplyDeps = {
    readItems: async () => [],
    appendMessage: async () => {
      throw new Error('not used');
    },
    resolveAsker: async () => 'asker',
    logRunEvent: async () => {},
  };

  const handlers = registerNeedsRoutes(express(), needsDeps, replyDeps);

  assert.equal(typeof handlers.handleReply, 'function');
  assert.equal(typeof handlers.handleSeen, 'function');
});

function createTestPushStore(): { store: PushStore; folder: string } {
  const folder = mkdtempSync(join(tmpdir(), 'aihub-phone-push-'));
  pushFolders.push(folder);
  return { folder, store: createPushStore({ keysPath: join(folder, 'keys.json'), subscriptionsPath: join(folder, 'subscriptions.json'), host: 'aihub.example.ts.net' }) };
}

const pushKeys = { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' };

test('phoneApi_PushKey_ReturnsPublicKeyOnly', async () => {
  const { store } = createTestPushStore();
  const { baseUrl } = await startHarness({}, true, undefined, store);

  const response = await fetch(`${baseUrl}/api/push/key`);
  const text = await response.text();

  assert.equal(response.status, 200);
  assert.equal((JSON.parse(text) as { publicKey: string }).publicKey, store.readPublicKey());
  assert.equal(text.includes(store.readVapidDetails().privateKey), false);
});

test('phoneApi_SubscribeLocalhostEndpoint_Returns400', async () => {
  const { store } = createTestPushStore();
  const { baseUrl } = await startHarness({}, true, undefined, store);

  const response = await postJson(baseUrl, '/api/push/subscribe', { endpoint: 'https://127.0.0.1:4435/api/shutdown', keys: pushKeys });

  assert.equal(response.status, 400);
  assert.equal(store.list().length, 0);
});

test('phoneApi_SubscribeAllowedEndpoint_Returns204AndStores', async () => {
  const { store } = createTestPushStore();
  const { baseUrl } = await startHarness({}, true, undefined, store);

  const response = await postJson(baseUrl, '/api/push/subscribe', { endpoint: 'https://fcm.googleapis.com/fcm/send/placeholder', keys: pushKeys });

  assert.equal(response.status, 204);
  assert.equal(store.find(device.id)?.endpoint, 'https://fcm.googleapis.com/fcm/send/placeholder');
});

test('phoneApi_Unsubscribe_RemovesSubscription', async () => {
  const { store } = createTestPushStore();
  const { baseUrl } = await startHarness({}, true, undefined, store);
  await postJson(baseUrl, '/api/push/subscribe', { endpoint: 'https://fcm.googleapis.com/fcm/send/placeholder', keys: pushKeys });

  const response = await postJson(baseUrl, '/api/push/unsubscribe', {});

  assert.equal(response.status, 204);
  assert.equal(store.find(device.id), undefined);
});

test('phoneApi_GetTerminalDefaultsLocked_Returns403', async () => {
  const { baseUrl } = await startHarness({
    isUnlocked: () => false,
    readTerminalDefaults: async () => ({ defaultFolder: 'C:\\Repos\\AiHub', defaultChatTool: 'agy', folders: ['C:\\Repos\\AiHub'] }),
  });

  const response = await fetch(`${baseUrl}/api/terminals/defaults`);
  const body = await response.json() as { error: string };

  assert.equal(response.status, 403);
  assert.equal(body.error, 'remote_terminal_needs_unlock');
});

test('phoneApi_GetTerminalDefaultsUnlocked_ReturnsDefaults', async () => {
  const { baseUrl } = await startHarness({
    isUnlocked: () => true,
    readTerminalDefaults: async () => ({ defaultFolder: 'C:\\Repos\\AiHub', defaultChatTool: 'agy', folders: ['C:\\Repos\\AiHub'] }),
  });

  const response = await fetch(`${baseUrl}/api/terminals/defaults`);
  const body = await response.json() as { defaultFolder: string; defaultChatTool: string; folders: string[] };

  assert.equal(response.status, 200);
  assert.deepEqual(body, { defaultFolder: 'C:\\Repos\\AiHub', defaultChatTool: 'agy', folders: ['C:\\Repos\\AiHub'] });
});

test('phoneApi_PostTerminalsLocked_Returns403WithoutCreating', async () => {
  let createCalls = 0;
  const { baseUrl } = await startHarness({
    isUnlocked: () => false,
    createTerminal: async () => {
      createCalls += 1;
      return { pid: 1234, tool: 'claude', cwd: 'C:\\Repos\\AiHub' };
    },
  });

  const response = await postJson(baseUrl, '/api/terminals', { cwd: 'C:\\Repos\\AiHub', tool: 'claude' });
  const body = await response.json() as { error: string };

  assert.equal(response.status, 403);
  assert.equal(body.error, 'remote_terminal_needs_unlock');
  assert.equal(createCalls, 0);
});

test('phoneApi_PostTerminalsUnlocked_CreatesAndReturnsPid', async () => {
  const createdInputs: { cwd: string; tool: unknown; shouldCreate: boolean; hasCanProceed: boolean }[] = [];
  const { baseUrl } = await startHarness({
    isUnlocked: () => true,
    createTerminal: async input => {
      createdInputs.push({ cwd: input.cwd, tool: input.tool, shouldCreate: input.shouldCreate, hasCanProceed: typeof input.canProceed === 'function' && input.canProceed() });
      return { pid: 4321, tool: String(input.tool ?? 'claude'), cwd: input.cwd };
    },
  });

  const response = await postJson(baseUrl, '/api/terminals', { cwd: ' C:\\Repos\\AiHub ', tool: 'agy' });
  const body = await response.json() as { pid: number };

  assert.equal(response.status, 200);
  assert.deepEqual(body, { pid: 4321 });
  assert.deepEqual(createdInputs, [{ cwd: 'C:\\Repos\\AiHub', tool: 'agy', shouldCreate: false, hasCanProceed: true }]);
});

test('phoneApi_PostTerminalsRelativePath_Returns400', async () => {
  let createCalls = 0;
  const { baseUrl } = await startHarness({
    isUnlocked: () => true,
    createTerminal: async () => {
      createCalls += 1;
      return { pid: 1234, tool: 'claude', cwd: '' };
    },
  });

  const response = await postJson(baseUrl, '/api/terminals', { cwd: '..\\..\\Windows', tool: 'claude' });
  const body = await response.json() as { error: string };

  assert.equal(response.status, 400);
  assert.equal(body.error, 'cwd_not_absolute');
  assert.equal(createCalls, 0);
});

test('phoneApi_PostTerminalsUnsafePaths_Returns400', async () => {
  let createCalls = 0;
  const { baseUrl } = await startHarness({
    isUnlocked: () => true,
    createTerminal: async () => {
      createCalls += 1;
      return { pid: 1234, tool: 'claude', cwd: '' };
    },
  });

  const unsafePaths = [
    '\\\\server\\share\\folder',
    '\\/server/share',
    '/\\server/share',
    '\\Windows',
    '/Windows',
    'C:\\Repos\\..\\Windows',
    'C:\\Repos\\AiHub:stream',
  ];
  for (const unsafePath of unsafePaths) {
    const response = await postJson(baseUrl, '/api/terminals', { cwd: unsafePath, tool: 'claude' });
    const body = await response.json() as { error: string };
    assert.equal(response.status, 400, unsafePath);
    assert.equal(body.error, 'cwd_not_absolute', unsafePath);
  }

  assert.equal(createCalls, 0);
});

test('phoneApi_PostTerminalsRateLimit_EleventhInMinuteReturns429', async () => {
  let createCalls = 0;
  const { baseUrl } = await startHarness({
    isUnlocked: () => true,
    createTerminal: async input => {
      createCalls += 1;
      return { pid: 5000 + createCalls, tool: 'claude', cwd: input.cwd };
    },
  });

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const response = await postJson(baseUrl, '/api/terminals', { cwd: 'C:\\Repos\\AiHub', tool: 'claude' });
    assert.equal(response.status, 200);
  }

  const eleventh = await postJson(baseUrl, '/api/terminals', { cwd: 'C:\\Repos\\AiHub', tool: 'claude' });
  const body = await eleventh.json() as { error: string };

  assert.equal(eleventh.status, 429);
  assert.equal(body.error, 'rate_limited');
  assert.equal(createCalls, 10);
});

test('phoneApi_PostTerminalsMissingFolder_Forwards404', async () => {
  const { baseUrl } = await startHarness({
    isUnlocked: () => true,
    createTerminal: async () => ({ status: 404, error: 'folder does not exist' }),
  });

  const response = await postJson(baseUrl, '/api/terminals', { cwd: 'C:\\Repos\\Missing', tool: 'claude' });
  const body = await response.json() as { error: string };

  assert.equal(response.status, 404);
  assert.equal(body.error, 'folder does not exist');
});

test('phoneApi_PostTerminalsNonBooleanShouldCreate_Returns400', async () => {
  let createCalls = 0;
  const { baseUrl } = await startHarness({
    isUnlocked: () => true,
    createTerminal: async () => {
      createCalls += 1;
      return { pid: 1234, tool: 'claude', cwd: '' };
    },
  });

  const response = await postJson(baseUrl, '/api/terminals', { cwd: 'C:\\Repos\\AiHub', shouldCreate: 'yes' });
  const body = await response.json() as { error: string };

  assert.equal(response.status, 400);
  assert.equal(body.error, 'should_create_not_boolean');
  assert.equal(createCalls, 0);
});
