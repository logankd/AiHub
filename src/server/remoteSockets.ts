import * as diagnostics from './diagnostics.ts';

const socketsByDevice = new Map<string, Set<() => void>>();

export function trackSocket(deviceId: string, closeFunction: () => void): () => void {
  const closers = socketsByDevice.get(deviceId) ?? new Set<() => void>();
  closers.add(closeFunction);
  socketsByDevice.set(deviceId, closers);
  return () => {
    closers.delete(closeFunction);
    if (closers.size === 0 && socketsByDevice.get(deviceId) === closers) {
      socketsByDevice.delete(deviceId);
    }
  };
}

export function closeDeviceSockets(deviceId: string, reason: string): number {
  const closers = [...(socketsByDevice.get(deviceId) ?? [])];
  socketsByDevice.delete(deviceId);
  for (const closeFunction of closers) {
    try {
      closeFunction();
    } catch (error) {
      diagnostics.warn('remote_socket_close_failed', { deviceId, reason: String(error), action: 'the socket was already gone or refused to close; the device is revoked either way' });
    }
  }

  diagnostics.log('remote_sockets_closed', { deviceId, count: closers.length, reason, meaning: 'open phone connections of this device were closed because the device was revoked or forgotten' });
  return closers.length;
}
