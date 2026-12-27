import { STATUS_CODES } from 'node:http';
import type { Server } from 'node:http';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import type { RemoteSettings } from './config.ts';
import type { DeviceStore, PublicDevice } from './deviceStore.ts';
import * as diagnostics from './diagnostics.ts';
import { readDeviceCookie } from './pairing.ts';
import { checkRemoteRequest } from './remoteGate.ts';
import type { RemoteRequestInput } from './remoteGate.ts';
import { trackSocket } from './remoteSockets.ts';
import type { AttachOptions, TerminalKind } from './terminals.ts';

interface DecideRemoteAttachDeps {
  settings: RemoteSettings;
  deviceStore: DeviceStore;
  isChatTerminal: (pid: number) => boolean;
  readTerminalKind: (pid: number) => TerminalKind | undefined;
}

type RemoteAttachDecision = { isAllowed: true; pid: number; device: PublicDevice; tool: TerminalKind } | { isAllowed: false; status: number; reason: string; pid?: number; tool?: TerminalKind };

export interface RemotePtyDeps extends DecideRemoteAttachDeps {
  attach: (pid: number, socket: WebSocket, options: AttachOptions) => void;
  isUnlocked: (deviceId: string) => boolean;
}

const ptyPath = '/pty';
const maximumPayloadBytes = 65536;
const socketsPerDevice = 4;
const refusedInputWindowMilliseconds = 60000;
const pidPattern = /^\d{1,9}$/;

function refuse(status: number, reason: string, pid?: number, tool?: TerminalKind): RemoteAttachDecision {
  return { isAllowed: false, status, reason, pid, tool };
}

export function decideRemoteAttach(input: RemoteRequestInput, deps: DecideRemoteAttachDeps): RemoteAttachDecision {
  const gateDecision = checkRemoteRequest({ ...input, isUpgrade: true }, deps.settings);
  if (!gateDecision.isAllowed) {
    return refuse(gateDecision.status, gateDecision.reason);
  }

  let url: URL;
  try {
    url = new URL(input.path, 'http://remote.invalid');
  } catch {
    return refuse(400, 'path');
  }

  if (url.pathname !== ptyPath) {
    return refuse(404, 'path');
  }

  const token = readDeviceCookie(input.headers.cookie);
  const device = token === undefined ? undefined : deps.deviceStore.findByToken(token);
  if (device === undefined) {
    return refuse(401, 'device_cookie');
  }

  const pidValues = url.searchParams.getAll('pid');
  if (pidValues.length !== 1 || !pidPattern.test(pidValues[0])) {
    return refuse(400, 'pid');
  }

  const pid = Number(pidValues[0]);
  const tool = deps.readTerminalKind(pid);
  if (!deps.isChatTerminal(pid) || tool === undefined) {
    return refuse(403, 'not_chat_terminal', pid, tool);
  }

  return { isAllowed: true, pid, device, tool };
}

function createRefusedInputLog(deviceId: string, pid: number): { record: () => void; flush: () => void } {
  let laterCount = 0;
  let timer: NodeJS.Timeout | undefined;

  function logRefused(count: number, isFirst: boolean): void {
    diagnostics.warn('remote_pty_input_refused', { deviceId, pid, count, isFirst, windowMilliseconds: refusedInputWindowMilliseconds, meaning: isFirst ? 'the phone sent typed input to a terminal while it was locked; none of it reached the terminal and the typed bytes are never logged' : 'more typed input from the locked phone was refused in the same minute; count is the extra messages since the first line', action: 'none needed; unlock the phone with its password to type' });
  }

  function flush(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }

    if (laterCount === 0) {
      return;
    }

    logRefused(laterCount, false);
    laterCount = 0;
  }

  return {
    record: () => {
      if (timer !== undefined) {
        laterCount += 1;
        return;
      }

      logRefused(1, true);
      timer = setTimeout(flush, refusedInputWindowMilliseconds);
      timer.unref();
    },
    flush,
  };
}

export function registerRemotePty(httpServer: Server, deps: RemotePtyDeps): void {
  const webSocketServer = new WebSocketServer({ noServer: true, maxPayload: maximumPayloadBytes });
  const socketCountByDevice = new Map<string, number>();

  httpServer.on('upgrade', (request, socket, head) => {
    const input: RemoteRequestInput = { method: request.method ?? 'GET', path: request.url ?? '', headers: request.headers, rawHeaders: request.rawHeaders, isUpgrade: true };
    const decision = decideRemoteAttach(input, deps);
    socket.on('error', () => undefined);
    if (!decision.isAllowed) {
      diagnostics.warn('remote_pty_refused', { reason: decision.reason, pid: decision.pid, tool: decision.tool ?? 'no hosted terminal with this pid', status: decision.status, meaning: 'a phone terminal connection was refused before it was accepted', action: 'none needed for a probe; for your own phone check that the tab is a claude or agy chat (never the plain shell) and the phone is still paired' });
      socket.write(`HTTP/1.1 ${decision.status} ${STATUS_CODES[decision.status] ?? 'Refused'}\r\n\r\n`);
      socket.destroy();
      return;
    }

    const { pid, device, tool } = decision;
    webSocketServer.handleUpgrade(request, socket, head, webSocket => {
      webSocket.on('error', error => {
        diagnostics.warn('remote_pty_socket_error', { deviceId: device.id, pid, error: String(error), maximumPayloadBytes, meaning: 'the phone terminal connection failed, for example a frame over the size limit; the socket closes and AiHub keeps running', action: 'none needed; reopen the terminal view on the phone' });
      });
      if (!deps.deviceStore.list().some(stored => stored.id === device.id)) {
        diagnostics.warn('remote_pty_refused', { reason: 'device_revoked', pid, meaning: 'the device was revoked between the upgrade decision and the accepted socket, so the socket was closed', action: 'none needed' });
        webSocket.close(1008, 'revoked');
        return;
      }

      const openCount = socketCountByDevice.get(device.id) ?? 0;
      if (openCount >= socketsPerDevice) {
        diagnostics.warn('remote_pty_refused', { reason: 'device_socket_limit', pid, deviceId: device.id, openCount, limit: socketsPerDevice, meaning: 'this phone already holds the most terminal connections allowed', action: 'close another terminal view on the phone' });
        webSocket.close(1013, 'too many');
        return;
      }

      socketCountByDevice.set(device.id, openCount + 1);
      const untrack = trackSocket(device.id, () => webSocket.terminate());
      const refusedInputLog = createRefusedInputLog(device.id, pid);
      diagnostics.log('remote_pty_attached', { deviceId: device.id, pid, tool, isReadOnly: !deps.isUnlocked(device.id), meaning: `a phone view of a ${tool} chat opened; it never resizes the terminal and may type only while unlocked` });
      webSocket.on('close', () => {
        untrack();
        refusedInputLog.flush();
        const remaining = (socketCountByDevice.get(device.id) ?? 1) - 1;
        if (remaining <= 0) {
          socketCountByDevice.delete(device.id);
        } else {
          socketCountByDevice.set(device.id, remaining);
        }

        diagnostics.log('remote_pty_closed', { deviceId: device.id, pid, meaning: 'a phone terminal view ended' });
      });
      deps.attach(pid, webSocket, { canWrite: () => deps.isUnlocked(device.id), canResize: false, onRefusedInput: refusedInputLog.record });
    });
  });
}
