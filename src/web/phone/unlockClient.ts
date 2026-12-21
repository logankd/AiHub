import { postJson } from '../shared/api.ts';
import { isPhonePreview, isPreviewLocked, setPreviewLocked } from './remoteMode.ts';

export interface UnlockState {
  hasPasskey: boolean;
  canEnrol: boolean;
  isUnlocked: boolean;
  unlockedUntil: string | null;
}

type UnlockListener = (state: UnlockState) => void;

const lockedState: UnlockState = { hasPasskey: false, canEnrol: false, isUnlocked: false, unlockedUntil: null };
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

  console.info('AiHub phone unlock: state changed', { isUnlocked: nextState.isUnlocked, hasPasskey: nextState.hasPasskey, canEnrol: nextState.canEnrol, unlockedUntil: nextState.unlockedUntil });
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
    applyState({ hasPasskey: true, canEnrol: false, isUnlocked: !isPreviewLocked(), unlockedUntil: null });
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

async function readOptions(url: string): Promise<{ optionsJSON?: unknown; message?: string }> {
  const response = await postJson(url, {});
  if (!response.ok) {
    return { message: `The server refused (${response.status}).` };
  }

  return { optionsJSON: await response.json() };
}

async function sendResult(url: string, result: unknown): Promise<string> {
  const response = await postJson(url, { response: result });
  if (response.status === 429) {
    return 'Too many tries. Wait a minute, then try again.';
  }

  if (!response.ok) {
    return `The server refused the passkey (${response.status}).`;
  }

  applyState(await response.json() as UnlockState);
  return '';
}

export async function enrolPasskey(): Promise<string> {
  try {
    const options = await readOptions('/api/unlock/register/options');
    if (options.optionsJSON === undefined) {
      return options.message ?? 'No options.';
    }

    const { startRegistration } = await import('@simplewebauthn/browser');
    const result = await startRegistration({ optionsJSON: options.optionsJSON as Parameters<typeof startRegistration>[0]['optionsJSON'] });
    return await sendResult('/api/unlock/register/verify', result);
  } catch (error) {
    console.warn(`AiHub phone unlock: enrolling the passkey failed: ${String(error)}`);
    return `The passkey could not be registered: ${String(error)}`;
  }
}

export async function unlockWithPasskey(): Promise<string> {
  if (isPhonePreview()) {
    return 'Preview mode has no passkey. Set aihub-phone-preview-locked to 1 to see the locked layout.';
  }

  try {
    const options = await readOptions('/api/unlock/options');
    if (options.optionsJSON === undefined) {
      return options.message ?? 'No options.';
    }

    const { startAuthentication } = await import('@simplewebauthn/browser');
    const result = await startAuthentication({ optionsJSON: options.optionsJSON as Parameters<typeof startAuthentication>[0]['optionsJSON'] });
    return await sendResult('/api/unlock/verify', result);
  } catch (error) {
    console.warn(`AiHub phone unlock: unlocking failed: ${String(error)}`);
    return `The phone could not be unlocked: ${String(error)}`;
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
    return 'Locked (read-only)';
  }

  if (state.unlockedUntil === null) {
    return 'Unlocked';
  }

  const secondsLeft = Math.max(0, Math.round((Date.parse(state.unlockedUntil) - Date.now()) / 1000));
  return `Unlocked, ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')} left`;
}
