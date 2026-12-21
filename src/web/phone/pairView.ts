import { createElement } from '../shared/dom.ts';
import { postJson } from '../shared/api.ts';

const pairHash = '#/pair';
const codePattern = /[?&]code=([A-Za-z0-9_-]+)/;

function readCodeFromHash(): string | undefined {
  return codePattern.exec(window.location.hash)?.[1];
}

function stripCodeFromHash(): void {
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${pairHash}`);
}

function readDeviceLabel(): string {
  const agent = navigator.userAgent;
  if (/iPhone|iPad/.test(agent)) {
    return 'iPhone';
  }

  return /Android/.test(agent) ? 'Android phone' : 'Phone';
}

async function redeemCode(code: string, statusElement: HTMLElement, onPaired: () => void): Promise<void> {
  statusElement.textContent = 'Pairing...';
  try {
    const response = await postJson('/api/pair', { code, label: readDeviceLabel() });
    if (response.status === 204) {
      onPaired();
      return;
    }

    if (response.status === 429) {
      statusElement.textContent = 'Too many tries. Wait a minute, then try again.';
      return;
    }

    statusElement.textContent = response.status === 403 ? 'That code is not valid, has expired, or the device limit is reached. Start pairing again on the desk.' : `Pairing failed (${response.status}).`;
  } catch (error) {
    statusElement.textContent = `Pairing failed: ${String(error)}`;
  }
}

export function showPairView(containerElement: HTMLElement, onPaired: () => void): void {
  const codeFromHash = readCodeFromHash();
  if (codeFromHash !== undefined) {
    stripCodeFromHash();
  }

  containerElement.replaceChildren();
  const pageElement = createElement('section', 'phone-pair');
  const statusElement = createElement('p', 'phone-pair-status');
  const inputElement = document.createElement('input');
  inputElement.type = 'text';
  inputElement.autocomplete = 'one-time-code';
  inputElement.setAttribute('autocapitalize', 'off');
  inputElement.setAttribute('autocorrect', 'off');
  inputElement.spellcheck = false;
  inputElement.placeholder = 'Paste the pairing code';
  const buttonElement = createElement('button', 'phone-pair-button', 'Pair this phone') as HTMLButtonElement;
  buttonElement.type = 'button';
  buttonElement.addEventListener('click', () => {
    const code = inputElement.value.trim();
    inputElement.value = '';
    if (code === '') {
      statusElement.textContent = 'Paste the code from Settings, Devices on the desk.';
      return;
    }

    void redeemCode(code, statusElement, onPaired);
  });
  pageElement.append(createElement('h1', '', 'Pair this phone'), createElement('p', '', 'Scan the QR code from Settings, Devices on the desk, or paste the text code here.'), inputElement, buttonElement, statusElement);
  containerElement.append(pageElement);
  if (codeFromHash !== undefined) {
    void redeemCode(codeFromHash, statusElement, onPaired);
  }
}
