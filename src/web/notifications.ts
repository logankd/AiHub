import { desktopNotificationsStorageKey } from './shared/storage.ts';
import { navigate } from './shell/router.ts';
import { openStoryTab } from './views/agents/actions.ts';

export interface NotificationItem {
  key: string;
  kind: 'gate' | 'request' | 'session_lost';
  story?: string;
  sessionId: string;
  text: string;
  notifiedAt: string;
}

export interface FocusContext {
  isAgentsViewActive: boolean;
  selectedSessionId: string | undefined;
}

const dismissedKeysStorageKey = 'aihub.dismissedNotifications';
const desktopNotifiedKeysStorageKey = 'aihub.desktopNotifiedKeys';
const maxStoredKeys = 500;
const noStoryLabel = 'chat';
const toastsElement = document.querySelector<HTMLElement>('#toasts')!;
const enableButtonElement = document.querySelector<HTMLButtonElement>('#enable-notifications')!;
const statusToastMilliseconds = 2500;
let toastsSignature = '';
let hasWarnedUnsupported = false;

type PermissionState = NotificationPermission | 'unsupported';

function warnUnsupportedOnce(error: unknown): void {
  if (hasWarnedUnsupported) {
    return;
  }

  hasWarnedUnsupported = true;
  console.warn('AiHub notifications: Notification API unavailable', { userAgent: navigator.userAgent, error });
}

export function readNotificationPermission(): PermissionState {
  if (!('Notification' in window)) {
    warnUnsupportedOnce(undefined);
    return 'unsupported';
  }

  try {
    return Notification.permission;
  } catch (error) {
    warnUnsupportedOnce(error);
    return 'unsupported';
  }
}

export async function requestNotificationPermission(): Promise<PermissionState> {
  if (readNotificationPermission() === 'unsupported') {
    return 'unsupported';
  }

  try {
    return await Notification.requestPermission();
  } catch (error) {
    warnUnsupportedOnce(error);
    return 'unsupported';
  }
}

export function showStatusToast(text: string): void {
  const toastElement = document.createElement('div');
  toastElement.className = 'toast is-status';
  toastElement.textContent = text;
  toastsElement.append(toastElement);
  console.debug('AiHub notifications: status toast shown', { text, milliseconds: statusToastMilliseconds });
  setTimeout(() => toastElement.remove(), statusToastMilliseconds);
}

function readKeyList(storageKey: string): string[] {
  return JSON.parse(localStorage.getItem(storageKey) ?? '[]') as string[];
}

function addKey(storageKey: string, key: string): void {
  const keys = readKeyList(storageKey);
  if (keys.includes(key)) {
    return;
  }

  keys.push(key);
  localStorage.setItem(storageKey, JSON.stringify(keys.slice(-maxStoredKeys)));
}

export async function fetchNotifications(): Promise<NotificationItem[] | undefined> {
  const response = await fetch('/api/notifications');
  if (!response.ok) {
    return undefined;
  }

  if (!(response.headers.get('content-type') ?? '').includes('application/json')) {
    return undefined;
  }

  const body = await response.json() as { notifications?: NotificationItem[] };
  if (!Array.isArray(body.notifications)) {
    return undefined;
  }

  return body.notifications;
}

function openSession(sessionId: string): void {
  navigate('agents');
  void openStoryTab(sessionId);
}

export function renderToasts(notifications: NotificationItem[], focusContext: FocusContext): void {
  const isWindowFocused = document.hasFocus();
  const dismissedKeys = new Set(readKeyList(dismissedKeysStorageKey));
  const desktopNotifiedKeys = new Set(readKeyList(desktopNotifiedKeysStorageKey));
  const toastNotifications: NotificationItem[] = [];
  for (const notification of notifications) {
    if (dismissedKeys.has(notification.key)) {
      continue;
    }

    const isInFocus = isWindowFocused && focusContext.isAgentsViewActive && focusContext.selectedSessionId === notification.sessionId;
    if (isInFocus) {
      addKey(dismissedKeysStorageKey, notification.key);
      addKey(desktopNotifiedKeysStorageKey, notification.key);
      continue;
    }

    toastNotifications.push(notification);
    if (localStorage.getItem(desktopNotificationsStorageKey) !== 'false' && readNotificationPermission() === 'granted' && !desktopNotifiedKeys.has(notification.key)) {
      addKey(desktopNotifiedKeysStorageKey, notification.key);
      try {
        const desktopNotification = new Notification(`AiHub · ${notification.story ?? noStoryLabel}`, { body: notification.text, tag: notification.key });
        desktopNotification.onclick = () => {
          desktopNotification.close();
          openSession(notification.sessionId);
        };
      } catch (error) {
        warnUnsupportedOnce(error);
      }
    }
  }

  const signature = toastNotifications.map(notification => notification.key).join('\n');
  if (signature === toastsSignature) {
    return;
  }

  toastsSignature = signature;
  const statusToastElements = [...toastsElement.querySelectorAll('.is-status')];
  toastsElement.replaceChildren(...toastNotifications.map(notification => {
    const toastElement = document.createElement('div');
    toastElement.className = 'toast';
    const titleElement = document.createElement('div');
    titleElement.className = 'toast-title';
    titleElement.textContent = `${notification.story ?? noStoryLabel} · ${notification.kind === 'session_lost' ? 'session lost' : notification.kind}`;
    const textElement = document.createElement('div');
    textElement.className = 'toast-text';
    textElement.textContent = notification.text;
    const closeElement = document.createElement('button');
    closeElement.className = 'toast-close';
    closeElement.type = 'button';
    closeElement.textContent = '×';
    closeElement.title = 'Dismiss';
    closeElement.setAttribute('aria-label', `Dismiss ${notification.story ?? noStoryLabel} ${notification.kind}`);
    closeElement.addEventListener('click', event => {
      event.stopPropagation();
      addKey(dismissedKeysStorageKey, notification.key);
      toastElement.remove();
      toastsSignature = '';
    });
    toastElement.addEventListener('click', () => openSession(notification.sessionId));
    toastElement.append(titleElement, textElement, closeElement);
    return toastElement;
  }));
  toastsElement.append(...statusToastElements);
}

export function setUpEnableButton(): void {
  enableButtonElement.hidden = readNotificationPermission() !== 'default';
  enableButtonElement.addEventListener('click', () => {
    void requestNotificationPermission().then(() => {
      enableButtonElement.hidden = true;
    });
  });
}
