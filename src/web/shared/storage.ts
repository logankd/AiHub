export const desktopNotificationsStorageKey = 'aihub.desktopNotifications';

export function readStringSet(storageKey: string): Set<string> {
  return new Set<string>(JSON.parse(localStorage.getItem(storageKey) ?? '[]'));
}

export function writeStringSet(storageKey: string, values: Set<string>): void {
  localStorage.setItem(storageKey, JSON.stringify([...values]));
}
