import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, OutgoingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket as WebSocketClient } from 'ws';
import type { WebSocket } from 'ws';
import type { RemoteSettings } from '../src/server/config.ts';
import { createDeviceStore, hashToken } from '../src/server/deviceStore.ts';
import type { DeviceStore, PublicDevice } from '../src/server/deviceStore.ts';
import { deviceCookieName } from '../src/server/pairing.ts';
import { closeDeviceSockets } from '../src/server/remoteSockets.ts';
import { decideRemoteAttach, registerRemotePty } from '../src/server/remotePty.ts';
import * as terminals from '../src/server/terminals.ts';
import type { AttachOptions, TerminalKind } from '../src/server/terminals.ts';
import { buildServeHeaders, testRemoteHost, testRemoteLogin } from './helpers/remoteRequest.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const settings: RemoteSettings = { host: testRemoteHost, login: testRemoteLogin, port: 0 };
const deviceToken = 'a'.repeat(43);
const childScript = "process.stdin.setRawMode(true); process.stdin.on('data', data => process.stdout.write('GOT:' + data.toString('hex') + ';')); process.stdout.write('READY;'); setInterval(() => undefined, 1000);";
let tempLogFolder: TempLogFolder;
let workFolder: string;
let deviceStore: DeviceStore;
let device: PublicDevice;

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: string[] = [];

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }

  receivedText(): string {
    return this.sent.join('');
  }

  sendInput(data: string): void {
    this.emit('message', Buffer.from(JSON.stringify({ type: 'input', data })));
  }

  sendResize(cols: number, rows: number): void {
    this.emit('message', Buffer.from(JSON.stringify({ type: 'resize', cols, rows })));
  }
}

function toRawHeaders(headers: OutgoingHttpHeaders): string[] {
  return Object.entries(headers).flatMap(([name, value]) => [name, String(value)]);
}

function buildInput(path: string, overrides: OutgoingHttpHeaders = {}) {
  const headers = buildServeHeaders('GET', { origin: `https://${testRemoteHost}`, cookie: `${deviceCookieName}=${deviceToken}`, ...overrides });
  for (const name of Object.keys(headers)) {
    if (headers[name] === undefined) {
      delete headers[name];
    }
  }

  return { method: 'GET', path, headers: headers as IncomingHttpHeaders, rawHeaders: toRawHeaders(headers), isUpgrade: true };
}

function decide(path: string, overrides: OutgoingHttpHeaders = {}, isChatTerminal: (pid: number) => boolean = pid => pid === 42) {
  return decideRemoteAttach(buildInput(path, overrides), { settings, deviceStore, isChatTerminal, readTerminalKind: pid => (isChatTerminal(pid) ? 'claude' : undefined) });
}

async function waitFor(isDone: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 15000;
  while (!isDone()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${description}`);
    }

    await sleep(25);
  }
}

async function stopChild(terminal: Awaited<ReturnType<typeof launchChild>>): Promise<void> {
  await terminals.kill(terminal.pid, 'test', 'user_close');
  terminal.pty.kill();
}

async function launchChild(kind: TerminalKind) {
  const terminal = await terminals.launch({ file: process.execPath, args: ['-e', childScript] }, workFolder, kind);
  return terminal;
}

function attachFake(pid: number, options?: AttachOptions): FakeSocket {
  const socket = new FakeSocket();
  terminals.attach(pid, socket as unknown as WebSocket, options);
  return socket;
}

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-remote-pty-test-');
  workFolder = mkdtempSync(join(tmpdir(), 'aihub-remote-pty-work-'));
  deviceStore = createDeviceStore(join(workFolder, 'devices.json'));
  const added = await deviceStore.add({ tokenHash: hashToken(deviceToken), label: 'Test phone', lifetimeMilliseconds: 3600000 });
  assert.ok('device' in added);
  device = added.device;
});

after(async () => {
  rmSync(workFolder, { recursive: true, force: true });
  await tempLogFolder.restore();});

test('decideRemoteAttach_PairedOriginClaudeChat_Allowed', () => {
  const decision = decide('/pty?pid=42');
  assert.deepEqual(decision, { isAllowed: true, pid: 42, device });
});

test('decideRemoteAttach_NoOrigin_Refused', () => {
  const decision = decide('/pty?pid=42', { origin: undefined });
  assert.equal(decision.isAllowed, false);
  assert.equal(decision.isAllowed === false && decision.reason, 'origin_missing');
});

test('decideRemoteAttach_NoDeviceCookie_Refused', () => {
  const decision = decide('/pty?pid=42', { cookie: undefined });
  assert.equal(decision.isAllowed === false && decision.reason, 'device_cookie');
  assert.equal(decision.isAllowed === false && decision.status, 401);
});

test('decideRemoteAttach_WrongLogin_Refused', () => {
  const decision = decide('/pty?pid=42', { 'tailscale-user-login': 'someone-else@example.com' });
  assert.equal(decision.isAllowed === false && decision.reason, 'login_mismatch');
});

test('decideRemoteAttach_ShellPid_RefusedNotClaudeChat', () => {
  const decision = decide('/pty?pid=7');
  assert.equal(decision.isAllowed === false && decision.reason, 'not_chat_terminal');
  assert.equal(decision.isAllowed === false && decision.pid, 7);
});

test('decideRemoteAttach_UnknownPid_Refused', () => {
  const decision = decide('/pty?pid=99999999', {}, terminals.isChatTerminal);
  assert.equal(decision.isAllowed === false && decision.reason, 'not_chat_terminal');
});

test('attach_CanWriteFalse_InputNotWrittenToPty', async () => {
  const terminal = await launchChild('claude');
  try {
    let refusedCount = 0;
    const phone = attachFake(terminal.pid, { canWrite: () => false, canResize: false, onRefusedInput: () => { refusedCount += 1; } });
    await waitFor(() => phone.receivedText().includes('READY;'), 'the child to be ready');
    phone.sendInput('x');
    const desk = attachFake(terminal.pid);
    await waitFor(() => desk.sent.length > 0, 'the desk snapshot');
    desk.sendInput('y');
    await waitFor(() => phone.receivedText().includes('GOT:79'), 'the desk input to arrive');
    assert.equal(phone.receivedText().includes('GOT:78'), false);
    assert.equal(refusedCount, 1);
  } finally {
    await stopChild(terminal);
  }
});

test('attach_CanWriteTrue_InputWritten', async () => {
  const terminal = await launchChild('claude');
  try {
    const phone = attachFake(terminal.pid, { canWrite: () => true, canResize: false });
    await waitFor(() => phone.receivedText().includes('READY;'), 'the child to be ready');
    phone.sendInput('x');
    await waitFor(() => phone.receivedText().includes('GOT:78'), 'the typed input to arrive');
  } finally {
    await stopChild(terminal);
  }
});

test('attach_CanResizeFalse_ResizeIgnored', async () => {
  const terminal = await launchChild('claude');
  try {
    const phone = attachFake(terminal.pid, { canResize: false });
    const startColumns = terminal.mirror.screen.cols;
    phone.sendResize(50, 10);
    assert.equal(terminal.mirror.screen.cols, startColumns);
  } finally {
    await stopChild(terminal);
  }
});

test('attach_NoOptions_DeskBehaviourUnchanged', async () => {
  const terminal = await launchChild('shell');
  try {
    const desk = attachFake(terminal.pid);
    await waitFor(() => desk.receivedText().includes('READY;'), 'the child to be ready');
    desk.sendResize(50, 10);
    assert.equal(terminal.mirror.screen.cols, 50);
    desk.sendInput('x');
    await waitFor(() => desk.receivedText().includes('GOT:78'), 'the typed input to arrive');
    assert.equal(terminals.isChatTerminal(terminal.pid), false);
  } finally {
    await stopChild(terminal);
  }
});

test('registerRemotePty_RevokedBeforeUpgradeCallback_SocketClosed', async () => {
  const revocations: Promise<boolean>[] = [];
  const revokingStore: DeviceStore = {
    ...deviceStore,
    findByToken: token => {
      const found = deviceStore.findByToken(token);
      if (found !== undefined) {
        revocations.push(deviceStore.revoke(found.id));
      }

      return found;
    },
  };
  const attachedPids: number[] = [];
  const server: Server = createServer();
  registerRemotePty(server, { settings, deviceStore: revokingStore, isChatTerminal: () => true, readTerminalKind: () => 'claude', attach: pid => { attachedPids.push(pid); }, isUnlocked: () => false });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const client = new WebSocketClient(`ws://127.0.0.1:${port}/pty?pid=5`, { headers: buildServeHeaders('GET', { origin: `https://${testRemoteHost}`, cookie: `${deviceCookieName}=${deviceToken}` }) });
    const closeCode = await new Promise<number>(resolve => {
      client.on('close', code => resolve(code));
      client.on('error', () => undefined);
    });
    assert.equal(closeCode, 1008);
    assert.deepEqual(attachedPids, []);
  } finally {
    await Promise.all(revocations);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

function readLogText(): string {
  return readdirSync(tempLogFolder.path).filter(name => name.startsWith('server-')).map(name => readFileSync(join(tempLogFolder.path, name), 'utf8')).join('');
}

async function startPtyServer(attach: (pid: number, socket: WebSocket, options: AttachOptions) => void) {
  const token = 'b'.repeat(43);
  const ownStore = createDeviceStore(join(workFolder, 'own-devices.json'));
  const added = await ownStore.add({ tokenHash: hashToken(token), label: 'Own phone', lifetimeMilliseconds: 3600000 });
  assert.ok('device' in added);
  const server: Server = createServer();
  registerRemotePty(server, { settings, deviceStore: ownStore, isChatTerminal: () => true, readTerminalKind: () => 'claude', attach, isUnlocked: () => false });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const client = new WebSocketClient(`ws://127.0.0.1:${port}/pty?pid=5`, { headers: buildServeHeaders('GET', { origin: `https://${testRemoteHost}`, cookie: `${deviceCookieName}=${token}` }) });
  client.on('error', () => undefined);
  const stop = async () => {
    client.terminate();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  return { deviceId: added.device.id, client, stop };
}

test('registerRemotePty_RevokedWhileAttached_SocketTerminated', async () => {
  const attachedPids: number[] = [];
  const { deviceId, client, stop } = await startPtyServer(pid => { attachedPids.push(pid); });
  try {
    await waitFor(() => attachedPids.length === 1, 'the phone socket to attach');
    const closeCode = new Promise<number>(resolve => client.on('close', code => resolve(code)));

    closeDeviceSockets(deviceId, 'test_revoke');

    assert.equal(await closeCode, 1006);
  } finally {
    await stop();
  }
});

test('registerRemotePty_RefusedInputWhileOpen_LogsBeforeClose', async () => {
  let attachOptions: AttachOptions | undefined;
  const { client, stop } = await startPtyServer((_pid, _socket, options) => { attachOptions = options; });
  try {
    await waitFor(() => attachOptions !== undefined, 'the phone socket to attach');

    attachOptions?.onRefusedInput?.();

    await waitFor(() => readLogText().includes('remote_pty_input_refused'), 'the refused input log line');
    assert.equal(client.readyState, WebSocketClient.OPEN);
  } finally {
    await stop();
  }
});
