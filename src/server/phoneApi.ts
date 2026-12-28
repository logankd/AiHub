import { isAbsolute, posix } from 'node:path';
import express, { Router } from 'express';
import type { ErrorRequestHandler, Request, Response } from 'express';
import { setCallerKind } from './callerKind.ts';
import type { DeviceStore, PublicDevice } from './deviceStore.ts';
import * as diagnostics from './diagnostics.ts';
import type { NeedsHandlers } from './needsRoutes.ts';
import { buildClearedDeviceCookie, buildDeviceCookie } from './pairing.ts';
import type { Pairing } from './pairing.ts';
import type { PushStore } from './pushStore.ts';
import { closeDeviceSockets, trackSocket } from './remoteSockets.ts';
import type { Unlock } from './unlock.ts';

type AsyncHandler = (request: Request, response: Response) => Promise<void>;

export interface TerminalDefaults {
  defaultFolder: string;
  defaultChatTool: 'claude' | 'agy';
  folders: string[];
}

export type CreateTerminalResult =
  | { pid: number; tool: string; cwd: string }
  | { status: number; error: string };

export interface CreateTerminalInput {
  cwd: string;
  tool: unknown;
  shouldCreate: boolean;
  canProceed?: () => boolean;
}

export interface PhoneDataDeps {
  buildNeedsResponse: () => Promise<{ capabilities: object }>;
  answerHandler: AsyncHandler;
  needsHandlers: NeedsHandlers;
  listStories: () => Promise<unknown>;
  listChats: () => Promise<unknown>;
  searchHandler: AsyncHandler;
  registerEventRoutes: (mount: Router) => void;
  isUnlocked: (deviceId: string) => boolean;
  readTheme?: () => string;
  readTerminalDefaults?: () => Promise<TerminalDefaults>;
  createTerminal?: (input: CreateTerminalInput) => Promise<CreateTerminalResult>;
  readFactorySummary?: () => Promise<unknown>;
}

interface PhoneApiDeps {
  readNow: () => number;
  pairing: Pairing;
  deviceStore: DeviceStore;
  data?: PhoneDataDeps;
  unlock?: Unlock;
  push?: PushStore;
}

interface ClientRecord {
  lastUsedAt: number;
  openStreams: number;
}

const maximumLabelLength = 40;
const phoneClientPattern = /^phone-[A-Za-z0-9-]{3,59}$/;
const maximumLiveClientsPerDevice = 2;
const clientLiveMilliseconds = 10 * 60 * 1000;
const unlockFailuresPerWindow = 5;
const unlockFailureWindowMilliseconds = 5 * 60 * 1000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readDeviceFromResponse(response: Response): PublicDevice | undefined {
  return response.locals.remoteDevice as PublicDevice | undefined;
}

const cspBodyLimit = '8kb';
const cspContentTypes = ['application/csp-report', 'application/reports+json'];
const cspReportsPerMinute = 30;
const cspWindowMilliseconds = 60000;
const maximumFieldLength = 200;
const maximumFolderPathLength = 1000;
const windowsDrivePathPattern = /^[A-Za-z]:[\\/]/;
const parentTraversalSegmentPattern = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const controlCharacterPattern = /[\x00-\x1f]/;
const uncOrMixedSlashPrefixPattern = /^[\\/]{2}/;
const remoteTerminalsPerMinute = 10;
const remoteTerminalWindowMilliseconds = 60000;

function isSafeAbsoluteFolderPath(folderPath: string): boolean {
  if (folderPath === '' || folderPath.length > maximumFolderPathLength) {
    return false;
  }

  if (controlCharacterPattern.test(folderPath) || uncOrMixedSlashPrefixPattern.test(folderPath) || parentTraversalSegmentPattern.test(folderPath)) {
    return false;
  }

  if (process.platform === 'win32') {
    return windowsDrivePathPattern.test(folderPath) && folderPath.indexOf(':', 2) === -1;
  }

  return isAbsolute(folderPath);
}

function readText(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, maximumFieldLength) : '';
}

function readBlockedHost(blockedUri: string): string {
  try {
    const hostname = new URL(blockedUri).hostname;
    return hostname === '' ? blockedUri : hostname;
  } catch {
    return blockedUri;
  }
}

function readSourceBasename(sourceFile: string): string {
  try {
    return posix.basename(new URL(sourceFile).pathname);
  } catch {
    return posix.basename(sourceFile);
  }
}

function readCspFields(body: unknown): { directive: string; blockedHost: string; sourceFile: string; line: number | null } {
  const entry = Array.isArray(body) ? body[0]?.body : (body as { 'csp-report'?: unknown } | undefined)?.['csp-report'];
  const report = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
  const blockedUri = readText(report['blocked-uri'] ?? report.blockedURL);
  const sourceFile = readText(report['source-file'] ?? report.sourceFile);
  const line = report['line-number'] ?? report.lineNumber;
  return {
    directive: readText(report['effective-directive'] ?? report.effectiveDirective ?? report['violated-directive']),
    blockedHost: readBlockedHost(blockedUri),
    sourceFile: readSourceBasename(sourceFile),
    line: typeof line === 'number' ? line : null,
  };
}

function refuseBody(response: Response, code: string, event: string, fields: Record<string, unknown>, action: string): void {
  diagnostics.warn(event, { ...fields, reason: code, action });
  response.status(400).json({ error: code });
}

function readDevice(response: Response): PublicDevice | undefined {
  const device = readDeviceFromResponse(response);
  if (device === undefined) {
    response.status(401).json({ error: 'not_paired' });
  }

  return device;
}

function mountUnlockRoutes(router: Router, deps: PhoneApiDeps, unlock: Unlock): void {
  const failuresByDevice = new Map<string, { windowStartedAt: number; failures: number }>();

  function isRateLimited(deviceId: string): boolean {
    const record = failuresByDevice.get(deviceId);
    if (record === undefined) {
      return false;
    }

    if (deps.readNow() - record.windowStartedAt >= unlockFailureWindowMilliseconds) {
      failuresByDevice.delete(deviceId);
      return false;
    }

    return record.failures >= unlockFailuresPerWindow;
  }

  function recordFailure(deviceId: string): void {
    const now = deps.readNow();
    const record = failuresByDevice.get(deviceId);
    if (record === undefined || now - record.windowStartedAt >= unlockFailureWindowMilliseconds) {
      failuresByDevice.set(deviceId, { windowStartedAt: now, failures: 1 });
      return;
    }

    record.failures += 1;
  }

  function refuseRateLimited(response: Response, deviceId: string): void {
    diagnostics.warn('unlock_refused', { deviceId, reason: 'rate_limited', limit: unlockFailuresPerWindow, windowMilliseconds: unlockFailureWindowMilliseconds, meaning: 'this phone failed the password check too often in five minutes, so the attempt was refused without checking', action: 'wait five minutes before trying again' });
    response.status(429).json({ error: 'rate_limited' });
  }

  function readPasswordField(request: Request, response: Response, deviceId: string, field = 'password'): string | undefined {
    if (!isPlainObject(request.body) || typeof request.body[field] !== 'string') {
      refuseBody(response, `body_needs_${field}`, 'unlock_refused', { deviceId }, `send { ${field}: string }`);
      return undefined;
    }

    return request.body[field];
  }

  router.get('/api/unlock', (_request, response) => {
    const device = readDevice(response);
    if (device !== undefined) {
      response.json(unlock.status(device.id));
    }
  });

  router.post('/api/unlock/setup', async (request, response) => {
    const device = readDevice(response);
    if (device === undefined) {
      return;
    }

    const password = readPasswordField(request, response, device.id);
    if (password === undefined) {
      return;
    }

    const result = await unlock.setPassword(device.id, password);
    if ('refusal' in result) {
      const status = result.refusal === 'password_too_short' || result.refusal === 'password_too_long' ? 400 : 403;
      response.status(status).json({ error: result.refusal });
      return;
    }

    failuresByDevice.delete(device.id);
    response.json(unlock.status(device.id));
  });

  router.post('/api/unlock/verify', async (request, response) => {
    const device = readDevice(response);
    if (device === undefined) {
      return;
    }

    if (isRateLimited(device.id)) {
      refuseRateLimited(response, device.id);
      return;
    }

    const password = readPasswordField(request, response, device.id);
    if (password === undefined) {
      return;
    }

    const result = await unlock.verifyPassword(device.id, password);
    if ('refusal' in result) {
      recordFailure(device.id);
      response.status(403).json({ error: result.refusal });
      return;
    }

    failuresByDevice.delete(device.id);
    response.json(unlock.status(device.id));
  });

  router.post('/api/unlock/change', async (request, response) => {
    const device = readDevice(response);
    if (device === undefined) {
      return;
    }

    if (isRateLimited(device.id)) {
      refuseRateLimited(response, device.id);
      return;
    }

    const currentPassword = readPasswordField(request, response, device.id, 'currentPassword');
    if (currentPassword === undefined) {
      return;
    }

    const newPassword = readPasswordField(request, response, device.id, 'newPassword');
    if (newPassword === undefined) {
      return;
    }

    const result = await unlock.changePassword(device.id, currentPassword, newPassword);
    if ('refusal' in result) {
      if (result.refusal === 'wrong_password') {
        recordFailure(device.id);
      }

      const status = result.refusal === 'password_too_short' || result.refusal === 'password_too_long' ? 400 : 403;
      response.status(status).json({ error: result.refusal });
      return;
    }

    failuresByDevice.delete(device.id);
    response.json(unlock.status(device.id));
  });

  router.post('/api/unlock/lock', (_request, response) => {
    const device = readDevice(response);
    if (device !== undefined) {
      unlock.lock(device.id);
      response.json(unlock.status(device.id));
    }
  });
}

function mountPushRoutes(router: Router, push: PushStore): void {
  router.get('/api/push/key', (_request, response) => {
    response.json({ publicKey: push.readPublicKey() });
  });

  router.post('/api/push/subscribe', async (request, response) => {
    const device = readDevice(response);
    if (device === undefined) {
      return;
    }

    if (!isPlainObject(request.body)) {
      refuseBody(response, 'body_not_object', 'push_subscribe_refused', { deviceId: device.id, endpointHost: '' }, 'send { endpoint, keys: { p256dh, auth } }');
      return;
    }

    const result = await push.subscribe(device.id, { endpoint: request.body.endpoint, keys: request.body.keys });
    if ('refusal' in result) {
      diagnostics.warn('push_subscribe_refused', { deviceId: device.id, reason: result.refusal, endpointHost: result.endpointHost, meaning: 'the subscription was not stored, so the server never sends to that address', action: 'only the push services of Apple, Google and Mozilla over https are accepted; the phone browser gives these itself' });
      response.status(400).json({ error: result.refusal });
      return;
    }

    diagnostics.log('push_subscribed', { deviceId: device.id, endpointHost: new URL(result.subscription.endpoint).host, meaning: 'this phone will get push notifications' });
    response.status(204).end();
  });

  router.post('/api/push/unsubscribe', async (_request, response) => {
    const device = readDevice(response);
    if (device === undefined) {
      return;
    }

    await push.remove(device.id, 'unsubscribed_by_phone');
    response.status(204).end();
  });
}

function mountDataRoutes(router: Router, deps: PhoneApiDeps, data: PhoneDataDeps): void {
  const clientsByDevice = new Map<string, Map<string, ClientRecord>>();
  const eventsRouter = Router({ caseSensitive: true, strict: true });
  data.registerEventRoutes(eventsRouter);

  function readLiveClients(deviceId: string): Map<string, ClientRecord> {
    const clients = clientsByDevice.get(deviceId) ?? new Map<string, ClientRecord>();
    clientsByDevice.set(deviceId, clients);
    const now = deps.readNow();
    for (const [clientId, record] of clients) {
      if (record.openStreams === 0 && now - record.lastUsedAt > clientLiveMilliseconds) {
        clients.delete(clientId);
        diagnostics.detail('remote_client_id_expired', { deviceId, clientId, meaning: 'the phone client id had no open stream and was not used for 10 minutes, so it no longer counts toward the device limit' });
      }
    }

    return clients;
  }

  function admitClient(deviceId: string, clientId: string, response: Response): ClientRecord | undefined {
    const clients = readLiveClients(deviceId);
    const existing = clients.get(clientId);
    if (existing === undefined && clients.size >= maximumLiveClientsPerDevice) {
      diagnostics.warn('remote_client_limit', { deviceId, clientId, liveClientIds: clients.size, maximumLiveClientsPerDevice, meaning: 'this device already has the most live phone client ids', action: 'the request is refused with 400 client_limit; close another phone tab or wait 10 minutes' });
      response.status(400).json({ error: 'client_limit' });
      return undefined;
    }

    const record = existing ?? { lastUsedAt: deps.readNow(), openStreams: 0 };
    record.lastUsedAt = deps.readNow();
    clients.set(clientId, record);
    return record;
  }

  router.get('/api/needs', async (_request, response) => {
    const body = await data.buildNeedsResponse();
    response.json({ ...body, capabilities: { ...body.capabilities, answerScope: false } });
  });

  router.get('/api/ui/theme', (_request, response) => {
    response.json({ theme: data.readTheme?.() ?? 'system' });
  });

  if (data.readTerminalDefaults !== undefined) {
    const readDefaults = data.readTerminalDefaults;
    router.get('/api/terminals/defaults', async (_request, response) => {
      const device = readDevice(response);
      if (device === undefined) {
        return;
      }

      if (!data.isUnlocked(device.id)) {
        diagnostics.warn('remote_terminal_defaults_needs_unlock', { deviceId: device.id, meaning: 'reading new-chat defaults from a locked phone was refused', action: 'unlock the phone with its password first' });
        response.status(403).json({ error: 'remote_terminal_needs_unlock' });
        return;
      }

      response.json(await readDefaults());
    });
  }

  if (data.createTerminal !== undefined) {
    const createTerminal = data.createTerminal;
    const launchesByDevice = new Map<string, { windowStartedAt: number; launches: number }>();

    function isLaunchRateLimited(deviceId: string): boolean {
      const now = deps.readNow();
      const record = launchesByDevice.get(deviceId);
      if (record === undefined || now - record.windowStartedAt >= remoteTerminalWindowMilliseconds) {
        launchesByDevice.set(deviceId, { windowStartedAt: now, launches: 1 });
        return false;
      }

      if (record.launches >= remoteTerminalsPerMinute) {
        return true;
      }

      record.launches += 1;
      return false;
    }

    router.post('/api/terminals', async (request, response) => {
      const device = readDevice(response);
      if (device === undefined) {
        return;
      }

      if (!isPlainObject(request.body)) {
        refuseBody(response, 'body_not_object', 'remote_terminal_refused', { deviceId: device.id }, 'send { cwd: string, tool?: string, shouldCreate?: boolean }');
        return;
      }

      if (!data.isUnlocked(device.id)) {
        diagnostics.warn('remote_terminal_needs_unlock', { deviceId: device.id, meaning: 'starting a new chat from a locked phone was refused; a chat runs commands on the desk machine', action: 'unlock the phone with its password first' });
        response.status(403).json({ error: 'remote_terminal_needs_unlock' });
        return;
      }

      const rawCwd = request.body.cwd;
      if (typeof rawCwd !== 'string') {
        refuseBody(response, 'cwd_not_string', 'remote_terminal_refused', { deviceId: device.id, cwdType: typeof rawCwd }, 'send an absolute folder path in cwd');
        return;
      }

      const cwd = rawCwd.trim();
      if (!isSafeAbsoluteFolderPath(cwd)) {
        refuseBody(response, 'cwd_not_absolute', 'remote_terminal_refused', { deviceId: device.id, cwdLength: cwd.length }, 'send a local absolute folder path in cwd');
        return;
      }

      const requestedTool = request.body.tool;
      if (requestedTool !== undefined && typeof requestedTool !== 'string') {
        refuseBody(response, 'tool_not_string', 'remote_terminal_refused', { deviceId: device.id, toolType: typeof requestedTool }, 'send tool as claude or agy');
        return;
      }

      const requestedShouldCreate = request.body.shouldCreate;
      if (requestedShouldCreate !== undefined && typeof requestedShouldCreate !== 'boolean') {
        refuseBody(response, 'should_create_not_boolean', 'remote_terminal_refused', { deviceId: device.id, shouldCreateType: typeof requestedShouldCreate }, 'send shouldCreate as a boolean');
        return;
      }

      if (isLaunchRateLimited(device.id)) {
        diagnostics.warn('remote_terminal_rate_limited', { deviceId: device.id, limit: remoteTerminalsPerMinute, windowMilliseconds: remoteTerminalWindowMilliseconds, meaning: 'this phone asked to start too many chats in one minute, so the request was refused', action: 'wait a minute before starting another chat' });
        response.status(429).json({ error: 'rate_limited' });
        return;
      }

      const result = await createTerminal({ cwd, tool: requestedTool, shouldCreate: requestedShouldCreate === true, canProceed: () => data.isUnlocked(device.id) });
      if ('error' in result) {
        diagnostics.warn('remote_terminal_refused', { deviceId: device.id, status: result.status, reason: result.error, meaning: 'the new chat request was refused', action: 'check the folder path and tool name' });
        response.status(result.status).json({ error: result.error });
        return;
      }

      diagnostics.log('remote_terminal_created', { deviceId: device.id, pid: result.pid, tool: result.tool, cwd: result.cwd, meaning: 'a paired unlocked phone started a new hosted chat' });
      response.json({ pid: result.pid });
    });
  }

  router.post('/api/needs/seen', async (request, response) => {
    const device = readDevice(response);
    if (device === undefined) {
      return;
    }

    if (!isPlainObject(request.body)) {
      refuseBody(response, 'body_not_object', 'remote_seen_refused', { deviceId: device.id }, 'send { id: string }');
      return;
    }

    if (request.body.inboxOpened === true) {
      refuseBody(response, 'inbox_not_on_phone', 'remote_seen_refused', { deviceId: device.id }, 'the Inbox route is not on the phone; send { id: string }');
      return;
    }

    await data.needsHandlers.handleSeen(request, response);
  });

  router.post('/api/stories/:story/messages/:id/reply', async (request, response) => {
    const device = readDevice(response);
    if (device === undefined) {
      return;
    }

    if (!isPlainObject(request.body)) {
      refuseBody(response, 'body_not_object', 'remote_reply_refused', { deviceId: device.id }, 'send { option?: number, text?: string }');
      return;
    }

    if (request.body.text !== undefined && !data.isUnlocked(device.id)) {
      diagnostics.warn('remote_reply_needs_unlock', { deviceId: device.id, story: request.params.story, itemId: request.params.id, textType: typeof request.body.text, meaning: 'free text from a locked phone was refused; orchestrators read a reply as the user\'s own words', action: 'unlock the phone with its password, or answer with a numbered option' });
      response.status(403).json({ error: 'remote_reply_needs_unlock' });
      return;
    }

    await data.needsHandlers.handleReply(request, response);
  });

  router.post('/api/stories/:story/requests/:id/answer', async (request, response) => {
    const device = readDevice(response);
    if (device === undefined) {
      return;
    }

    if (!isPlainObject(request.body)) {
      refuseBody(response, 'body_not_object', 'remote_answer_refused', { deviceId: device.id, story: request.params.story, requestId: request.params.id }, "send { decision: 'approve' | 'refuse', scope?: 'once' }");
      return;
    }

    if (request.body.scope === undefined) {
      request.body.scope = 'once';
    }

    if (request.body.scope !== 'once') {
      diagnostics.warn('remote_answer_scope_refused', { deviceId: device.id, story: request.params.story, requestId: request.params.id, scope: request.body.scope, meaning: 'a phone asked for an answer that lasts beyond this one request', action: 'nothing was stored; a story-wide answer can only be set from the desk' });
      response.status(400).json({ error: 'remote_answer_scope_refused' });
      return;
    }

    const reason = request.body.reason;
    if (reason !== undefined && reason !== '' && !data.isUnlocked(device.id)) {
      diagnostics.warn('remote_answer_text_needs_unlock', { deviceId: device.id, story: request.params.story, requestId: request.params.id, reasonType: typeof reason, meaning: 'an answer reason from a locked phone was refused; orchestrators read a reason as the user\'s own words', action: 'unlock the phone with its password, or use the bare approve or refuse buttons' });
      response.status(403).json({ error: 'remote_answer_text_needs_unlock' });
      return;
    }

    setCallerKind(response, 'phone');
    await data.answerHandler(request, response);
    diagnostics.log('remote_answer', { deviceId: device.id, story: request.params.story, requestId: request.params.id, decision: request.body.decision, status: response.statusCode, meaning: 'a paired phone answered an access request; status is what the answer handler replied' });
  });

  router.get('/api/stories', async (_request, response) => {
    response.json(await data.listStories());
  });

  router.get('/api/hub/search', async (request, response) => {
    await data.searchHandler(request, response);
  });

  router.get('/api/events/snapshot', async (_request, response) => {
    const snapshot: { generatedAt: string; stories: unknown; chats: unknown; factory?: unknown } = {
      generatedAt: new Date(deps.readNow()).toISOString(),
      stories: await data.listStories(),
      chats: await data.listChats(),
    };
    if (data.readFactorySummary !== undefined) {
      snapshot.factory = await data.readFactorySummary();
    }

    response.json(snapshot);
  });

  router.get('/api/events', (request, response, next) => {
    const device = readDevice(response);
    if (device === undefined) {
      return;
    }

    const kind = request.query.kind;
    const clientId = request.query.client;
    if (typeof kind !== 'string' || kind !== 'phone' || typeof clientId !== 'string' || !phoneClientPattern.test(clientId)) {
      refuseBody(response, 'phone_stream_required', 'remote_events_refused', { deviceId: device.id, kindType: typeof kind, clientType: typeof clientId, clientHasPhonePrefix: typeof clientId === 'string' && clientId.startsWith('phone-') }, 'open the stream with kind=phone and client=phone-<id>; a phone never names a desk client id');
      return;
    }

    const record = admitClient(device.id, clientId, response);
    if (record === undefined) {
      return;
    }

    if (!deps.deviceStore.list().some(candidate => candidate.id === device.id)) {
      diagnostics.warn('remote_events_device_gone', { deviceId: device.id, clientId, meaning: 'the device was revoked between the gate and the stream start', action: 'the response was closed; the phone must pair again' });
      response.status(401).json({ error: 'not_paired' });
      return;
    }

    record.openStreams += 1;
    const untrack = trackSocket(device.id, () => response.destroy());
    response.on('close', () => {
      untrack();
      record.openStreams -= 1;
      record.lastUsedAt = deps.readNow();
    });
    eventsRouter(request, response, next);
  });

  router.post('/api/events/presence', (request, response, next) => {
    const device = readDevice(response);
    if (device === undefined) {
      return;
    }

    if (!isPlainObject(request.body)) {
      refuseBody(response, 'body_not_object', 'remote_presence_refused', { deviceId: device.id }, 'send { clientId, isVisible, hasFocus, kind }');
      return;
    }

    const { clientId, kind } = request.body;
    if (typeof clientId !== 'string' || !phoneClientPattern.test(clientId) || (kind !== undefined && typeof kind !== 'string')) {
      refuseBody(response, 'phone_client_required', 'remote_presence_refused', { deviceId: device.id, clientIdType: typeof clientId, kindType: typeof kind, clientHasPhonePrefix: typeof clientId === 'string' && clientId.startsWith('phone-') }, 'post a phone- client id; a phone never posts as a desk client');
      return;
    }

    if (admitClient(device.id, clientId, response) === undefined) {
      return;
    }

    request.body.kind = 'phone';
    eventsRouter(request, response, next);
  });
}

export function createPhoneApi(deps: PhoneApiDeps): Router {
  const router = Router({ caseSensitive: true, strict: true });
  let windowStartedAt = deps.readNow();
  let reportsInWindow = 0;

  router.post('/api/pair', async (request, response) => {
    const body = (typeof request.body === 'object' && request.body !== null ? request.body : {}) as { code?: unknown; label?: unknown };
    if (typeof body.code !== 'string' || body.code === '' || body.code.length > 100) {
      diagnostics.warn('pairing_refused', { reason: 'bad_body', hasCode: typeof body.code === 'string', meaning: 'the pairing request had no usable code', action: 'none needed; the pair page always sends one' });
      response.status(400).json({ error: 'bad request' });
      return;
    }

    const label = typeof body.label === 'string' ? body.label.replace(/[^\x20-\x7e]/g, '').trim().slice(0, maximumLabelLength) : '';
    const result = await deps.pairing.redeemPairing(body.code, label === '' ? 'Phone' : label);
    if ('refusal' in result) {
      response.status(result.refusal === 'rate_limited' ? 429 : 403).json({ error: result.refusal === 'device_limit' ? 'device_limit' : 'pairing_refused' });
      return;
    }

    response.set('Set-Cookie', buildDeviceCookie(result.token));
    response.status(204).end();
  });

  router.get('/api/pair', (_request, response) => {
    const device = readDeviceFromResponse(response);
    if (device === undefined) {
      response.status(401).json({ error: 'not_paired' });
      return;
    }

    response.json({ isPaired: true, device: { id: device.id, label: device.label, expiresAt: device.expiresAt } });
  });

  router.post('/api/pair/forget', async (_request, response) => {
    const device = readDeviceFromResponse(response);
    if (device === undefined) {
      response.status(401).json({ error: 'not_paired' });
      return;
    }

    await deps.deviceStore.revoke(device.id);
    await deps.push?.remove(device.id, 'device_forgotten');
    closeDeviceSockets(device.id, 'forgotten_by_phone');
    diagnostics.log('pairing_forgotten', { deviceId: device.id, label: device.label, meaning: 'the phone asked to be forgotten; its device entry is gone and its cookie was cleared' });
    response.set('Set-Cookie', buildClearedDeviceCookie());
    response.status(204).end();
  });

  const bodyErrorHandler: ErrorRequestHandler = (error, _request, response, next) => {
    const status = typeof error?.status === 'number' ? error.status : 400;
    if (status >= 500) {
      next(error);
      return;
    }

    diagnostics.warn('remote_csp_report_refused', { reason: 'body', status, errorType: String(error?.type ?? 'unknown'), meaning: 'the CSP report body was too large or not valid JSON', action: 'none needed' });
    response.status(status).json({ error: 'bad report' });
  };

  router.post('/api/csp', express.json({ type: cspContentTypes, limit: cspBodyLimit }), (request: Request, response: Response) => {
    if (!request.is(cspContentTypes)) {
      diagnostics.warn('remote_csp_report_refused', { reason: 'content_type', contentType: readText(request.headers['content-type']), meaning: 'a CSP report must be application/csp-report or application/reports+json', action: 'none needed; the browser sends the right type itself' });
      response.status(415).json({ error: 'unsupported content type' });
      return;
    }

    const now = deps.readNow();
    if (now - windowStartedAt >= cspWindowMilliseconds) {
      windowStartedAt = now;
      reportsInWindow = 0;
    }

    reportsInWindow += 1;
    if (reportsInWindow > cspReportsPerMinute) {
      diagnostics.warn('remote_csp_report_refused', { reason: 'rate', limitPerMinute: cspReportsPerMinute, meaning: 'more CSP reports in a minute than the cap, so this one was dropped unlogged', action: 'none needed; fix the page that triggers the violations' });
      response.status(429).json({ error: 'too many reports' });
      return;
    }

    diagnostics.warn('remote_csp_report', { ...readCspFields(request.body), meaning: 'the phone page broke a content security policy rule; the policy is report-only, so nothing was blocked', action: 'add the source to the policy or remove the inline use it names' });
    response.status(204).end();
  }, bodyErrorHandler);

  if (deps.data !== undefined) {
    mountDataRoutes(router, deps, deps.data);
  }

  if (deps.unlock !== undefined) {
    mountUnlockRoutes(router, deps, deps.unlock);
  }

  if (deps.push !== undefined) {
    mountPushRoutes(router, deps.push);
  }

  router.use('/api', (_request, response) => {
    response.status(404).json({ error: 'No such API route' });
  });

  return router;
}
