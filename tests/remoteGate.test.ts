import assert from 'node:assert/strict';
import type { IncomingHttpHeaders } from 'node:http';
import { test } from 'node:test';
import type { RemoteSettings } from '../src/server/config.ts';
import { checkRemoteRequest } from '../src/server/remoteGate.ts';
import type { RemoteRequestInput } from '../src/server/remoteGate.ts';
import { testRemoteHost, testRemoteLogin } from './helpers/remoteRequest.ts';

const settings: RemoteSettings = { host: testRemoteHost, login: testRemoteLogin, port: 4436 };

function buildInput(method: string, path: string, headerPairs: [string, string][], isUpgrade = false): RemoteRequestInput {
  const headers: IncomingHttpHeaders = {};
  const rawHeaders: string[] = [];
  for (const [name, value] of headerPairs) {
    rawHeaders.push(name, value);
    const key = name.toLowerCase();
    const existing = headers[key];
    headers[key] = existing === undefined ? value : `${String(existing)}, ${value}`;
  }

  return { method, path, headers, rawHeaders, isUpgrade };
}

const getPairs: [string, string][] = [
  ['Host', testRemoteHost],
  ['Tailscale-User-Login', testRemoteLogin],
  ['Sec-Fetch-Site', 'same-origin'],
];
const postPairs: [string, string][] = [...getPairs, ['Origin', `https://${testRemoteHost}`], ['X-AiHub', '1']];

function withoutHeader(pairs: [string, string][], name: string): [string, string][] {
  return pairs.filter(([pairName]) => pairName !== name);
}

test('checkRemoteRequest_ServeHeadersGet_Allowed', () => {
  assert.deepEqual(checkRemoteRequest(buildInput('GET', '/', getPairs), settings), { isAllowed: true });
});

test('checkRemoteRequest_WrongHost_RefusedHost', () => {
  const pairs: [string, string][] = [['Host', 'evil.example'], ...withoutHeader(getPairs, 'Host')];
  assert.deepEqual(checkRemoteRequest(buildInput('GET', '/', pairs), settings), { isAllowed: false, status: 403, reason: 'host' });
});

test('checkRemoteRequest_MissingLogin_RefusedLoginMissing', () => {
  const decision = checkRemoteRequest(buildInput('GET', '/', withoutHeader(getPairs, 'Tailscale-User-Login')), settings);
  assert.deepEqual(decision, { isAllowed: false, status: 403, reason: 'login_missing' });
});

test('checkRemoteRequest_OtherLogin_RefusedLoginMismatch', () => {
  const pairs: [string, string][] = [...withoutHeader(getPairs, 'Tailscale-User-Login'), ['Tailscale-User-Login', 'other-user@example.com']];
  assert.deepEqual(checkRemoteRequest(buildInput('GET', '/', pairs), settings), { isAllowed: false, status: 403, reason: 'login_mismatch' });
});

test('checkRemoteRequest_PostWithoutOrigin_RefusedOriginMissing', () => {
  const decision = checkRemoteRequest(buildInput('POST', '/api/pair', withoutHeader(postPairs, 'Origin')), settings);
  assert.deepEqual(decision, { isAllowed: false, status: 403, reason: 'origin_missing' });
});

test('checkRemoteRequest_PostWithoutWriteHeader_RefusedWriteHeader', () => {
  const decision = checkRemoteRequest(buildInput('POST', '/api/pair', withoutHeader(postPairs, 'X-AiHub')), settings);
  assert.deepEqual(decision, { isAllowed: false, status: 403, reason: 'write_header' });
});

test('checkRemoteRequest_UpgradeWithoutOrigin_RefusedOriginMissing', () => {
  const decision = checkRemoteRequest(buildInput('GET', '/pty', getPairs, true), settings);
  assert.deepEqual(decision, { isAllowed: false, status: 403, reason: 'origin_missing' });
});

test('checkRemoteRequest_TwoLoginHeaders_RefusedLoginMismatch', () => {
  const pairs: [string, string][] = [...getPairs, ['tailscale-user-login', testRemoteLogin]];
  assert.deepEqual(checkRemoteRequest(buildInput('GET', '/', pairs), settings), { isAllowed: false, status: 403, reason: 'login_mismatch' });
});

test('checkRemoteRequest_CspPostWithoutOriginOrWriteHeader_Allowed', () => {
  assert.deepEqual(checkRemoteRequest(buildInput('POST', '/api/csp', getPairs), settings), { isAllowed: true });
});

test('checkRemoteRequest_CrossSiteTopLevelNavigationToPage_Allowed', () => {
  const pairs: [string, string][] = [
    ...withoutHeader(getPairs, 'Sec-Fetch-Site'),
    ['Sec-Fetch-Site', 'cross-site'],
    ['Sec-Fetch-Mode', 'navigate'],
    ['Sec-Fetch-Dest', 'document'],
  ];
  assert.deepEqual(checkRemoteRequest(buildInput('GET', '/', pairs), settings), { isAllowed: true });
});

test('checkRemoteRequest_CrossSiteNavigationToApi_RefusedFetchSite', () => {
  const pairs: [string, string][] = [
    ...withoutHeader(getPairs, 'Sec-Fetch-Site'),
    ['Sec-Fetch-Site', 'cross-site'],
    ['Sec-Fetch-Mode', 'navigate'],
    ['Sec-Fetch-Dest', 'document'],
  ];
  assert.deepEqual(checkRemoteRequest(buildInput('GET', '/api/needs', pairs), settings), { isAllowed: false, status: 403, reason: 'fetch_site' });
});

test('checkRemoteRequest_CrossSiteIframeToPage_RefusedFetchSite', () => {
  const pairs: [string, string][] = [
    ...withoutHeader(getPairs, 'Sec-Fetch-Site'),
    ['Sec-Fetch-Site', 'cross-site'],
    ['Sec-Fetch-Mode', 'navigate'],
    ['Sec-Fetch-Dest', 'iframe'],
  ];
  assert.deepEqual(checkRemoteRequest(buildInput('GET', '/', pairs), settings), { isAllowed: false, status: 403, reason: 'fetch_site' });
});

test('checkRemoteRequest_CrossSiteServiceWorkerShellRead_Allowed', () => {
  const pairs: [string, string][] = [
    ...withoutHeader(getPairs, 'Sec-Fetch-Site'),
    ['Sec-Fetch-Site', 'cross-site'],
    ['Sec-Fetch-Mode', 'cors'],
    ['Sec-Fetch-Dest', 'empty'],
  ];
  assert.deepEqual(checkRemoteRequest(buildInput('GET', '/', pairs), settings), { isAllowed: true });
});

test('checkRemoteRequest_CrossSiteFetchToApi_RefusedFetchSite', () => {
  const pairs: [string, string][] = [
    ...withoutHeader(getPairs, 'Sec-Fetch-Site'),
    ['Sec-Fetch-Site', 'cross-site'],
    ['Sec-Fetch-Mode', 'cors'],
    ['Sec-Fetch-Dest', 'empty'],
  ];
  assert.deepEqual(checkRemoteRequest(buildInput('GET', '/api/pair', pairs), settings), { isAllowed: false, status: 403, reason: 'fetch_site' });
});

test('checkRemoteRequest_CrossSitePostToPage_RefusedFetchSite', () => {
  const pairs: [string, string][] = [
    ...withoutHeader(postPairs, 'Sec-Fetch-Site'),
    ['Sec-Fetch-Site', 'cross-site'],
    ['Sec-Fetch-Mode', 'cors'],
    ['Sec-Fetch-Dest', 'empty'],
  ];
  assert.deepEqual(checkRemoteRequest(buildInput('POST', '/', pairs), settings), { isAllowed: false, status: 403, reason: 'fetch_site' });
});
