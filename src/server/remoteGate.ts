import type { IncomingHttpHeaders } from 'node:http';
import type { RequestHandler } from 'express';
import type { RemoteSettings } from './config.ts';
import type { DeviceStore } from './deviceStore.ts';
import * as diagnostics from './diagnostics.ts';
import { deviceCookieName, readDeviceCookie } from './pairing.ts';

export interface RemoteRequestInput {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  rawHeaders: string[];
  isUpgrade: boolean;
}

type RemoteDecision = { isAllowed: true } | { isAllowed: false; status: number; reason: string };

const allowedMethods = ['GET', 'HEAD', 'POST'];
const loginHeaderName = 'tailscale-user-login';
const cspReportPath = '/api/csp';
const pairPath = '/api/pair';
export const guardedPathPattern =/^\/(api|mcp|pty)(\/|$)/i;
const refusalWindowMilliseconds = 60000;
const refusalsLoggedPerWindow = 20;
const forbiddenPathPattern = /\/\/|\\|%2f|%5c|%00|\.\.|\0/i;

function refuse(status: number, reason: string): RemoteDecision {
  return { isAllowed: false, status, reason };
}

function cutQuery(path: string): string {
  const queryStart = path.indexOf('?');
  return queryStart === -1 ? path : path.slice(0, queryStart);
}

function isHostMatching(headers: IncomingHttpHeaders, settings: RemoteSettings): boolean {
  const host = (headers.host ?? '').toLowerCase();
  return host === settings.host || host === `${settings.host}:443`;
}

const framedFetchDests = ['iframe', 'frame', 'embed', 'object'];

function isPublicShellRead(input: RemoteRequestInput, path: string): boolean {
  if ((input.method !== 'GET' && input.method !== 'HEAD') || input.isUpgrade || guardedPathPattern.test(path)) {
    return false;
  }

  const fetchDest = String(input.headers['sec-fetch-dest'] ?? '').toLowerCase();
  return !framedFetchDests.includes(fetchDest);
}

export function checkRemoteRequest(input: RemoteRequestInput, settings: RemoteSettings): RemoteDecision {
  if (!allowedMethods.includes(input.method)) {
    return refuse(405, 'method');
  }

  const path = cutQuery(input.path);
  if (forbiddenPathPattern.test(path)) {
    return refuse(400, 'path');
  }

  if (!isHostMatching(input.headers, settings)) {
    return refuse(403, 'host');
  }

  let loginHeaderCount = 0;
  for (let index = 0; index < input.rawHeaders.length; index += 2) {
    if (input.rawHeaders[index].toLowerCase() === loginHeaderName) {
      loginHeaderCount += 1;
    }
  }

  const login = input.headers[loginHeaderName];
  if (loginHeaderCount === 0 || typeof login !== 'string') {
    return refuse(403, 'login_missing');
  }

  if (loginHeaderCount > 1 || login.toLowerCase() !== settings.login.toLowerCase()) {
    return refuse(403, 'login_mismatch');
  }

  const fetchSite = input.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none' && !isPublicShellRead(input, path)) {
    return refuse(403, 'fetch_site');
  }

  const isCspReport = input.method === 'POST' && path === cspReportPath;
  if ((input.method === 'POST' || input.isUpgrade) && !isCspReport) {
    const origin = input.headers.origin;
    if (origin === undefined) {
      return refuse(403, 'origin_missing');
    }

    if (origin.toLowerCase() !== `https://${settings.host}`) {
      return refuse(403, 'origin_mismatch');
    }
  }

  if (input.method === 'POST' && !isCspReport && input.headers['x-aihub'] !== '1') {
    return refuse(403, 'write_header');
  }

  return { isAllowed: true };
}

function describeRefusalForLog(input: RemoteRequestInput, settings: RemoteSettings, reason: string): Record<string, unknown> {
  const cookie = input.headers.cookie ?? '';
  return {
    reason,
    method: input.method,
    path: cutQuery(input.path).slice(0, 200),
    hasOrigin: input.headers.origin !== undefined,
    hasLogin: input.headers[loginHeaderName] !== undefined,
    hasDeviceCookie: cookie.includes(`${deviceCookieName}=`),
    hostMatches: isHostMatching(input.headers, settings),
    isUpgrade: input.isUpgrade,
    fetchSite: typeof input.headers['sec-fetch-site'] === 'string' ? input.headers['sec-fetch-site'].slice(0, 40) : undefined,
    fetchMode: typeof input.headers['sec-fetch-mode'] === 'string' ? input.headers['sec-fetch-mode'].slice(0, 40) : undefined,
    fetchDest: typeof input.headers['sec-fetch-dest'] === 'string' ? input.headers['sec-fetch-dest'].slice(0, 40) : undefined,
    meaning: 'a request that did not come through tailscale serve with the configured host and login, or broke a write rule, was refused before any route ran',
    action: 'none needed when the reason is a probe or a forged header; when it is your own phone, check the serve command, the host and login in config.remote and that the page is opened over https',
  };
}

function createRemoteRefusalLog(readNow: () => number): (input: RemoteRequestInput, settings: RemoteSettings, reason: string) => void {
  let windowStartedAt = readNow();
  let refusalsInWindow = 0;
  let suppressedByReason: Record<string, number> = {};
  let summaryTimer: NodeJS.Timeout | undefined;

  function flushSummary(): void {
    summaryTimer = undefined;
    const suppressedCount = Object.values(suppressedByReason).reduce((total, count) => total + count, 0);
    if (suppressedCount === 0) {
      return;
    }

    diagnostics.warn('remote_request_refused_summary', {
      windowMilliseconds: refusalWindowMilliseconds,
      suppressedCount,
      countsByReason: suppressedByReason,
      meaning: `more than ${refusalsLoggedPerWindow} refusals in a minute, so the rest are counted here instead of logged one by one`,
    });
    suppressedByReason = {};
  }

  return (input, settings, reason) => {
    const now = readNow();
    if (now - windowStartedAt >= refusalWindowMilliseconds) {
      windowStartedAt = now;
      refusalsInWindow = 0;
    }

    refusalsInWindow += 1;
    if (refusalsInWindow <= refusalsLoggedPerWindow) {
      diagnostics.warn('remote_request_refused', describeRefusalForLog(input, settings, reason));
      return;
    }

    suppressedByReason[reason] = (suppressedByReason[reason] ?? 0) + 1;
    if (summaryTimer === undefined) {
      summaryTimer = setTimeout(flushSummary, refusalWindowMilliseconds);
      summaryTimer.unref();
    }
  };
}

function isOpenWithoutDevice(method: string, path: string): boolean {
  if (!guardedPathPattern.test(path)) {
    return true;
  }

  return method === 'POST' && (path === pairPath || path === cspReportPath);
}

export function createRemoteGate(settings: RemoteSettings, deviceStore: DeviceStore): RequestHandler {
  const logRefusal = createRemoteRefusalLog(() => Date.now());
  return (request, response, next) => {
    const input: RemoteRequestInput = { method: request.method, path: request.url, headers: request.headers, rawHeaders: request.rawHeaders, isUpgrade: false };
    const decision = checkRemoteRequest(input, settings);
    if (!decision.isAllowed) {
      logRefusal(input, settings, decision.reason);
      response.status(decision.status).json({ error: 'refused' });
      return;
    }

    if (isOpenWithoutDevice(request.method, request.path)) {
      next();
      return;
    }

    const token = readDeviceCookie(request.headers.cookie);
    const device = token === undefined ? undefined : deviceStore.findByToken(token);
    if (device === undefined) {
      logRefusal(input, settings, 'device_cookie');
      response.status(401).json({ error: 'not_paired' });
      return;
    }

    response.locals.remoteDevice = device;
    deviceStore.touch(device.id).catch(error => {
      diagnostics.warn('remote_device_touch_failed', { deviceId: device.id, reason: String(error), action: 'the last seen time was not saved; the device still works' });
    });
    next();
  };
}
