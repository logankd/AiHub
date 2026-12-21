import type { Express } from 'express';
import type { RemoteSettings } from './config.ts';
import type { DeviceStore } from './deviceStore.ts';
import * as diagnostics from './diagnostics.ts';
import type { Pairing } from './pairing.ts';
import type { ChannelReading } from './pushQueue.ts';
import type { PushStore } from './pushStore.ts';
import { closeDeviceSockets } from './remoteSockets.ts';

export interface RemoteListenerState {
  isListening: boolean;
  reason?: string;
}

interface RemoteDeskDeps {
  settings: RemoteSettings | undefined;
  readListenerState: () => RemoteListenerState;
  deviceStore: DeviceStore;
  pairing: Pairing;
  push?: PushStore;
  readChannel?: () => ChannelReading;
}

async function buildQrDataUrl(url: string): Promise<string | undefined> {
  try {
    const qrcode = await import('qrcode');
    return await qrcode.toDataURL(url, { margin: 1, width: 320 });
  } catch (error) {
    diagnostics.warn('pairing_qr_unavailable', { reason: String(error), meaning: 'the qrcode package could not be loaded or failed, so the pairing answer has the text code and url without a QR image', action: 'run npm install in the AiHub folder; the text code still pairs a phone' });
    return undefined;
  }
}

export function registerRemoteDeskRoutes(app: Express, deps: RemoteDeskDeps): void {
  app.get('/api/remote/status', (_request, response) => {
    const state = deps.readListenerState();
    const channel = deps.readChannel?.();
    response.json({ isConfigured: deps.settings !== undefined, isListening: state.isListening, reason: state.reason, host: deps.settings?.host, notifyChannel: channel?.channel ?? 'slack', pushSubscriptions: channel?.subscriptions ?? 0 });
  });

  app.post('/api/pair/start', async (_request, response) => {
    const state = deps.readListenerState();
    if (deps.settings === undefined || !state.isListening) {
      diagnostics.warn('pairing_start_refused', { isConfigured: deps.settings !== undefined, isListening: state.isListening, reason: state.reason, meaning: 'a pairing code was asked for while the phone listener is not running, so the phone could not use it', action: 'add config.remote, set AIHUB_WEB=dist, build the web client and restart AiHub' });
      response.status(409).json({ error: 'The phone listener is not running.', reason: state.reason });
      return;
    }

    const { code, expiresAt } = deps.pairing.startPairing();
    const url = `https://${deps.settings.host}/#/pair?code=${code}`;
    const qrDataUrl = await buildQrDataUrl(url);
    response.json({ code, url, qrDataUrl, expiresAt });
  });

  app.get('/api/remote/devices', (_request, response) => {
    response.json({ devices: deps.deviceStore.list() });
  });

  app.delete('/api/remote/devices/:id', async (request, response) => {
    const deviceId = String(request.params.id);
    const isRevoked = await deps.deviceStore.revoke(deviceId);
    if (!isRevoked) {
      response.status(404).json({ error: 'No such device.' });
      return;
    }

    await deps.push?.remove(deviceId, 'device_revoked');
    const closedSockets = closeDeviceSockets(deviceId, 'revoked_from_desk');
    diagnostics.log('remote_device_revoked', { deviceId, closedSockets, meaning: 'the device was revoked from Settings, Devices; its cookie no longer works' });
    response.status(204).end();
  });
}
