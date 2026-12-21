import { createElement } from '../shared/dom.ts';

export interface KeyRow {
  element: HTMLElement;
  applyCtrl(data: string): string;
}

const keyDefinitions = [
  { label: 'Esc', name: 'esc', sequence: '\x1b' },
  { label: 'Tab', name: 'tab', sequence: '\t' },
  { label: '\u2191', name: 'up', sequence: '\x1b[A' },
  { label: '\u2193', name: 'down', sequence: '\x1b[B' },
  { label: '\u2190', name: 'left', sequence: '\x1b[D' },
  { label: '\u2192', name: 'right', sequence: '\x1b[C' },
];

function toControlCharacter(data: string): string {
  if (data.length !== 1) {
    return data;
  }

  const code = data.toLowerCase().charCodeAt(0);
  const isControllable = (code >= 97 && code <= 122) || (code >= 91 && code <= 95);
  return isControllable ? String.fromCharCode(code & 0x1f) : data;
}

export function createKeyRow(sendInput: (data: string) => void): KeyRow {
  const element = createElement('div', 'phone-keyrow');
  element.setAttribute('role', 'toolbar');
  element.setAttribute('aria-label', 'Terminal keys');
  let isCtrlArmed = false;
  const ctrlButton = createElement('button', 'phone-key phone-key-ctrl', 'Ctrl') as HTMLButtonElement;
  ctrlButton.type = 'button';
  ctrlButton.dataset.key = 'ctrl';
  ctrlButton.setAttribute('aria-pressed', 'false');

  function setCtrl(isArmed: boolean): void {
    isCtrlArmed = isArmed;
    ctrlButton.setAttribute('aria-pressed', String(isArmed));
  }

  ctrlButton.addEventListener('click', () => setCtrl(!isCtrlArmed));
  const buttons: HTMLElement[] = [];
  for (const definition of keyDefinitions) {
    const button = createElement('button', 'phone-key', definition.label) as HTMLButtonElement;
    button.type = 'button';
    button.dataset.key = definition.name;
    button.setAttribute('aria-label', definition.name === 'esc' || definition.name === 'tab' ? definition.label : `Arrow ${definition.name}`);
    button.addEventListener('click', () => {
      setCtrl(false);
      sendInput(definition.sequence);
    });
    buttons.push(button);
  }

  element.append(buttons[0], buttons[1], ctrlButton, ...buttons.slice(2));
  return {
    element,
    applyCtrl(data) {
      if (!isCtrlArmed) {
        return data;
      }

      setCtrl(false);
      return toControlCharacter(data);
    },
  };
}
