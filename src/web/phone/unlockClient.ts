import { postJson } from '../shared/api.ts';
import { isPhonePreview, isPreviewLocked, setPreviewLocked } from './remoteMode.ts';

export interface UnlockState {
  hasPassword: boolean;
  isUnlocked: boolean;
  unlockedUntil: string | null;
}

type UnlockListener = (state: UnlockState) => void;

const lockedState: UnlockState = { hasPassword: false, isUnlocked: false, unlockedUntil: null };
const listeners: UnlockListener[] = [];
let currentState: UnlockState = lockedState;
let expiryTimer: number | undefined;

export function getUnlockState(): UnlockState {
  return currentState;
}

export function onUnlockChange(listener: UnlockListener): () => void {
  listeners.push(listener);
  return () => {
    const index = listeners.indexOf(listener);
    if (index !== -1) {
      listeners.splice(index, 1);
    }
  };
}

function scheduleExpiry(state: UnlockState): void {
  window.clearTimeout(expiryTimer);
  expiryTimer = undefined;
  if (!state.isUnlocked || state.unlockedUntil === null) {
    return;
  }

  const waitMilliseconds = Math.max(0, Date.parse(state.unlockedUntil) - Date.now()) + 500;
  expiryTimer = window.setTimeout(() => {
    console.info('AiHub phone unlock: the unlock window ended, so the phone is read-only again.', { unlockedUntil: state.unlockedUntil });
    void refreshUnlock();
  }, waitMilliseconds);
}

function applyState(nextState: UnlockState): void {
  const hasChanged = JSON.stringify(nextState) !== JSON.stringify(currentState);
  currentState = nextState;
  scheduleExpiry(nextState);
  if (!hasChanged) {
    return;
  }

  console.info('AiHub phone unlock: state changed', { isUnlocked: nextState.isUnlocked, hasPassword: nextState.hasPassword, unlockedUntil: nextState.unlockedUntil });
  for (const listener of listeners) {
    try {
      listener(nextState);
    } catch (error) {
      console.warn(`AiHub phone unlock listener failed: ${String(error)}`);
    }
  }
}

export async function refreshUnlock(): Promise<UnlockState> {
  if (isPhonePreview()) {
    applyState({ hasPassword: true, isUnlocked: !isPreviewLocked(), unlockedUntil: null });
    return currentState;
  }

  try {
    const response = await fetch('/api/unlock');
    if (response.ok) {
      applyState(await response.json() as UnlockState);
    } else {
      console.warn(`AiHub phone unlock: the state read was answered with HTTP ${response.status}, so the phone is treated as locked.`);
      applyState(lockedState);
    }
  } catch (error) {
    console.warn(`AiHub phone unlock: the state read failed: ${String(error)}, so the phone is treated as locked.`);
    applyState(lockedState);
  }

  return currentState;
}

async function readErrorCode(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: unknown };
    return typeof body.error === 'string' ? body.error : '';
  } catch {
    return '';
  }
}

function describeError(status: number, code: string): string {
  if (status === 429 || code === 'rate_limited') {
    return 'Too many wrong passwords. Wait 5 minutes, then try again.';
  }

  if (code === 'wrong_password') {
    return 'Wrong password.';
  }

  if (code === 'password_too_short') {
    return 'Password must be at least 4 characters.';
  }

  if (code === 'password_too_long') {
    return 'Password must be 128 characters or fewer.';
  }

  if (code === 'already_set') {
    return 'A password is already set on this device.';
  }

  if (code === 'no_password') {
    return 'No password is set yet. Set one in More first.';
  }

  return `The server refused (${status}).`;
}

export async function setupPassword(password: string): Promise<string> {
  if (isPhonePreview()) {
    setPreviewLocked(false);
    await refreshUnlock();
    return '';
  }

  try {
    const response = await postJson('/api/unlock/setup', { password });
    if (!response.ok) {
      return describeError(response.status, await readErrorCode(response));
    }

    applyState(await response.json() as UnlockState);
    return '';
  } catch (error) {
    console.warn(`AiHub phone unlock: setting the password failed: ${String(error)}`);
    return `Could not set the password: ${String(error)}`;
  }
}

export async function unlockWithPassword(password: string): Promise<string> {
  if (isPhonePreview()) {
    setPreviewLocked(false);
    await refreshUnlock();
    return '';
  }

  try {
    const response = await postJson('/api/unlock/verify', { password });
    if (!response.ok) {
      return describeError(response.status, await readErrorCode(response));
    }

    applyState(await response.json() as UnlockState);
    return '';
  } catch (error) {
    console.warn(`AiHub phone unlock: unlocking failed: ${String(error)}`);
    return `Could not unlock: ${String(error)}`;
  }
}

export async function changePassword(currentPassword: string, newPassword: string): Promise<string> {
  if (isPhonePreview()) {
    return 'Preview mode has no password to change.';
  }

  try {
    const response = await postJson('/api/unlock/change', { currentPassword, newPassword });
    if (!response.ok) {
      return describeError(response.status, await readErrorCode(response));
    }

    applyState(await response.json() as UnlockState);
    return 'Password updated.';
  } catch (error) {
    console.warn(`AiHub phone unlock: changing the password failed: ${String(error)}`);
    return `Could not change the password: ${String(error)}`;
  }
}

export async function lockNow(): Promise<void> {
  if (isPhonePreview()) {
    setPreviewLocked(true);
    await refreshUnlock();
    return;
  }

  try {
    const response = await postJson('/api/unlock/lock', {});
    if (response.ok) {
      applyState(await response.json() as UnlockState);
      return;
    }

    console.warn(`AiHub phone unlock: lock now was answered with HTTP ${response.status}.`);
  } catch (error) {
    console.warn(`AiHub phone unlock: lock now failed: ${String(error)}`);
  }

  await refreshUnlock();
}

export function describeCountdown(state: UnlockState): string {
  if (!state.isUnlocked) {
    return state.hasPassword ? 'Locked (read-only)' : 'Locked (no password set yet)';
  }

  if (state.unlockedUntil === null) {
    return 'Unlocked';
  }

  const secondsLeft = Math.max(0, Math.round((Date.parse(state.unlockedUntil) - Date.now()) / 1000));
  return `Unlocked, ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')} left`;
}
