import { postJson } from '../shared/api.ts';
import { createElement } from '../shared/dom.ts';
import type { View } from '../shared/types.ts';
import { readLiveMode } from './live.ts';
import { disablePush, enablePush, listenForNeedOpens, readPushStatus } from './pushClient.ts';
import type { PushStatus } from './pushClient.ts';
import { isPhonePreview } from './remoteMode.ts';
import { describeCountdown, enrolPasskey, getUnlockState, lockNow, onUnlockChange, refreshUnlock, unlockWithPasskey } from './unlockClient.ts';

interface PairInfo {
  device: { label: string; expiresAt: string };
}

const countdownMilliseconds = 1000;

function createButton(className: string, label: string, onClick: () => void): HTMLButtonElement {
  const button = createElement('button', className, label) as HTMLButtonElement;
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

async function readDeviceText(): Promise<string> {
  if (isPhonePreview()) {
    return 'Preview on this desk (no device)';
  }

  try {
    const response = await fetch('/api/pair');
    if (!response.ok) {
      return `Device unknown (HTTP ${response.status})`;
    }

    const info = await response.json() as PairInfo;
    return `${info.device.label}, paired until ${new Date(info.device.expiresAt).toLocaleDateString()}`;
  } catch (error) {
    console.warn(`AiHub phone more: the device read failed: ${String(error)}`);
    return 'Device unknown';
  }
}

export function createMoreView(onForgotten: () => void): View {
  let contentElement: HTMLElement | undefined;
  let countdownTimer: number | undefined;
  let isForgetArmed = false;
  let messageText = '';
  let deviceText = '';
  let pushStatus: PushStatus | undefined;

  function render(): void {
    if (contentElement === undefined) {
      return;
    }

    const state = getUnlockState();
    const unlockElement = createElement('section', 'phone-more-block');
    unlockElement.append(createElement('h2', 'phone-subheading', 'Unlock'), createElement('p', 'phone-unlock-state', describeCountdown(state)));
    if (state.isUnlocked) {
      unlockElement.append(createButton('phone-lock-now pill-button', 'Lock now', () => void lockNow()));
    } else if (state.hasPasskey) {
      unlockElement.append(createButton('phone-unlock pill-button', 'Unlock', () => void unlockWithPasskey().then(showMessage)));
    } else if (state.canEnrol) {
      unlockElement.append(createButton('phone-enrol pill-button', 'Register a passkey', () => void enrolPasskey().then(showMessage)));
    } else {
      unlockElement.append(createElement('p', 'phone-more-note', 'No passkey is registered and the 10 minute window after pairing has passed. Pair the phone again to register one.'));
    }

    if (messageText !== '') {
      unlockElement.append(createElement('p', 'phone-more-note', messageText));
    }

    const deviceElement = createElement('section', 'phone-more-block');
    deviceElement.append(createElement('h2', 'phone-subheading', 'This device'), createElement('p', 'phone-device', deviceText));
    const streamElement = createElement('section', 'phone-more-block');
    streamElement.append(createElement('h2', 'phone-subheading', 'Live updates'), createElement('p', 'phone-stream-mode', readLiveMode() === 'stream' ? 'Stream: the server pushes changes' : `Mode: ${readLiveMode()}`));
    const pushElement = createElement('section', 'phone-more-block');
    pushElement.append(createElement('h2', 'phone-subheading', 'Notifications'));
    if (pushStatus === undefined) {
      pushElement.append(createElement('p', 'phone-push-state', 'Checking notifications...'));
    } else if (!pushStatus.isAvailable) {
      pushElement.append(createElement('p', 'phone-push-state', pushStatus.reason));
    } else if (pushStatus.isOn) {
      pushElement.append(createElement('p', 'phone-push-state', 'On: this phone is told when something needs you.'), createButton('phone-push-off pill-button', 'Switch notifications off', () => void changePush(disablePush)));
    } else {
      pushElement.append(createElement('p', 'phone-push-state', 'Off'), createButton('phone-push-on pill-button', 'Switch notifications on', () => void changePush(enablePush)));
    }

    const forgetElement = createElement('section', 'phone-more-block');
    forgetElement.append(createButton('phone-forget pill-button', isForgetArmed ? 'Tap again to forget this device' : 'Forget this device', () => void handleForget()));
    contentElement.replaceChildren(createElement('h1', 'phone-heading', 'More'), deviceElement, unlockElement, pushElement, streamElement, forgetElement);
  }

  async function changePush(change: () => Promise<string>): Promise<void> {
    const message = await change();
    pushStatus = await readPushStatus();
    showMessage(message);
  }

  function showMessage(message: string): void {
    messageText = message;
    render();
  }

  async function handleForget(): Promise<void> {
    if (!isForgetArmed) {
      isForgetArmed = true;
      render();
      return;
    }

    isForgetArmed = false;
    if (isPhonePreview()) {
      showMessage('Preview has no device to forget.');
      return;
    }

    const response = await postJson('/api/pair/forget', {});
    if (response.status === 204) {
      onForgotten();
      return;
    }

    showMessage(`Forgetting failed (HTTP ${response.status}).`);
  }

  return {
    route: 'more',
    mount(sectionElement) {
      contentElement = createElement('div', 'phone-more');
      sectionElement.append(contentElement);
      onUnlockChange(render);
      listenForNeedOpens();
    },
    show() {
      isForgetArmed = false;
      messageText = '';
      void readDeviceText().then(text => {
        deviceText = text;
        render();
      });
      void refreshUnlock();
      void readPushStatus().then(status => {
        pushStatus = status;
        render();
      });
      render();
      window.clearInterval(countdownTimer);
      countdownTimer = window.setInterval(() => {
        const stateElement = contentElement?.querySelector('.phone-unlock-state');
        if (stateElement !== null && stateElement !== undefined) {
          stateElement.textContent = describeCountdown(getUnlockState());
        }
      }, countdownMilliseconds);
    },
    hide() {
      window.clearInterval(countdownTimer);
    },
  };
}
