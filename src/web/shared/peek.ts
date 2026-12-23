import { answerRequest } from '../comms.ts';
import type { AnswerExtras } from '../comms.ts';
import { getCapabilities } from '../shell/needsBadge.ts';
import { postJson, readErrorMessage } from './api.ts';
import { showAlert } from './dialog.ts';
import { createElement } from './dom.ts';
import type { PeekSubject } from './triage.ts';

type Scope = 'once' | 'story';

const optionHint = 'choosing an option needs an AiHub restart';
const scopeHint = 'the this-story choice needs an AiHub restart';
const typingSelector = 'input, textarea, select';
let dialogElement: HTMLDialogElement | undefined;
let currentSubject: PeekSubject | undefined;
let reasonInput: HTMLInputElement | undefined;
let scopeInputs: Record<Scope, HTMLInputElement> | undefined;
let isBusy = false;

function hasScopeChoice(subject: PeekSubject): boolean {
  return subject.kind === 'request' && subject.exact !== undefined && subject.canScopeStory === true;
}

function canChooseScope(subject: PeekSubject): boolean {
  return hasScopeChoice(subject) && getCapabilities().answerScope && scopeInputs !== undefined;
}

function readScope(subject: PeekSubject): Scope {
  return canChooseScope(subject) && scopeInputs?.story.checked === true ? 'story' : 'once';
}

function hasNumberedOptions(subject: PeekSubject): boolean {
  return subject.kind === 'request' && (subject.options ?? []).length > 0 && getCapabilities().answerOption;
}

const peekButtonLook: Record<string, string> = { 'peek-approve': 'pill-button is-primary', 'peek-close': 'ghost-button' };

function createPeekButton(className: string, label: string, onClick: () => void): HTMLButtonElement {
  const button = createElement('button', `${className} ${peekButtonLook[className] ?? 'pill-button'}`, label) as HTMLButtonElement;
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

async function runAnswer(subject: PeekSubject, send: () => Promise<void>): Promise<void> {
  if (isBusy) {
    return;
  }

  isBusy = true;
  dialogElement?.close();
  try {
    await send();
  } catch (error) {
    console.warn(`AiHub peek answer for ${subject.title} did not reach the server: ${String(error)}. The row stays listed.`);
    await showAlert('The answer did not reach AiHub. The row stays listed.');
  } finally {
    isBusy = false;
    subject.onDone?.();
  }
}

function answerPeekRequest(subject: PeekSubject, decision: 'approve' | 'refuse', option?: number): Promise<void> {
  const reason = reasonInput?.value.trim() ?? '';
  const extras: AnswerExtras = {};
  const scope = readScope(subject);
  if (scope === 'story') {
    extras.scope = scope;
  } else if (decision === 'approve') {
    extras.scope = 'once';
  }

  if (option !== undefined && getCapabilities().answerOption) {
    extras.option = option;
  }

  return runAnswer(subject, async () => {
    await answerRequest(subject.storyId!, subject.requestId!, decision, reason, extras);
  });
}

function replyToQuestion(subject: PeekSubject, body: { option?: number; text?: string }): Promise<void> {
  return runAnswer(subject, async () => {
    const response = await postJson(`/api/stories/${encodeURIComponent(subject.storyId!)}/messages/${encodeURIComponent(subject.itemId!)}/reply`, body);
    if (!response.ok) {
      await showAlert(await readErrorMessage(response));
    }
  });
}

function runAction(subject: PeekSubject, action: { run(): Promise<void> | void }): Promise<void> {
  return runAnswer(subject, async () => {
    await action.run();
  });
}

function createScopeElement(): HTMLElement {
  const fieldset = createElement('fieldset', 'peek-scope');
  fieldset.append(createElement('legend', 'peek-scope-legend', 'Scope'));
  const isEnabled = getCapabilities().answerScope;
  const inputs = {} as Record<Scope, HTMLInputElement>;
  for (const [scope, label] of [['once', 'once'], ['story', 'this story']] as const) {
    const labelElement = createElement('label', 'peek-scope-choice', label);
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'peek-scope';
    radio.value = scope;
    radio.checked = scope === 'once';
    radio.disabled = !isEnabled;
    labelElement.prepend(radio);
    fieldset.append(labelElement);
    inputs[scope] = radio;
  }

  scopeInputs = inputs;
  if (!isEnabled) {
    fieldset.append(createElement('div', 'peek-hint', scopeHint));
  }

  return fieldset;
}

function createRequestControls(subject: PeekSubject): HTMLElement {
  const actionsElement = createElement('div', 'peek-actions');
  const options = subject.options ?? [];
  if (options.length > 0 && !getCapabilities().answerOption) {
    actionsElement.append(createPeekButton('peek-approve', '1 approve', () => void answerPeekRequest(subject, 'approve')), createPeekButton('peek-refuse', '2 refuse', () => void answerPeekRequest(subject, 'refuse')));
    actionsElement.append(createElement('div', 'peek-hint', optionHint));
    return actionsElement;
  }

  if (hasNumberedOptions(subject)) {
    for (const [optionIndex, optionText] of options.entries()) {
      actionsElement.append(createPeekButton('peek-option', `${optionIndex + 1} ${optionText}`, () => void answerPeekRequest(subject, 'approve', optionIndex + 1)));
    }
  } else {
    actionsElement.append(createPeekButton('peek-approve', 'Approve (a)', () => void answerPeekRequest(subject, 'approve')));
  }

  actionsElement.append(createPeekButton('peek-refuse', 'Refuse (x)', () => void answerPeekRequest(subject, 'refuse')));
  return actionsElement;
}

function createQuestionControls(subject: PeekSubject): HTMLElement {
  const actionsElement = createElement('div', 'peek-actions');
  if (getCapabilities().questionReply) {
    for (const [optionIndex, optionText] of (subject.options ?? []).entries()) {
      actionsElement.append(createPeekButton('peek-option', `${optionIndex + 1} ${optionText}`, () => void replyToQuestion(subject, { option: optionIndex + 1 })));
    }

    actionsElement.append(createPeekButton('peek-reply', 'Reply', () => {
      const text = reasonInput?.value.trim() ?? '';
      if (text !== '') {
        void replyToQuestion(subject, { text });
      }
    }));
  }

  return actionsElement;
}

function fillDialog(subject: PeekSubject): void {
  scopeInputs = undefined;
  const contentElements: HTMLElement[] = [createElement('div', 'peek-title', subject.title)];
  if (subject.exact !== undefined) {
    contentElements.push(createElement('pre', 'peek-exact', subject.exact));
  }

  contentElements.push(createElement('div', 'peek-text', subject.text));
  const canAnswerRequest = subject.kind === 'request' && subject.storyId !== undefined && subject.requestId !== undefined;
  const canReplyToQuestion = subject.kind === 'question' && subject.storyId !== undefined && subject.itemId !== undefined;
  if (canAnswerRequest || (canReplyToQuestion && getCapabilities().questionReply)) {
    reasonInput = document.createElement('input');
    reasonInput.className = 'peek-reason';
    reasonInput.placeholder = subject.kind === 'request' ? 'reason (optional)' : 'reply';
    reasonInput.setAttribute('aria-label', reasonInput.placeholder);
  } else {
    reasonInput = undefined;
  }

  if (canAnswerRequest) {
    if (hasScopeChoice(subject)) {
      contentElements.push(createScopeElement());
    }

    contentElements.push(reasonInput!, createRequestControls(subject));
  } else if (canReplyToQuestion) {
    if (reasonInput !== undefined) {
      contentElements.push(reasonInput);
    }

    contentElements.push(createQuestionControls(subject));
  }

  const footerElement = createElement('div', 'peek-actions');
  for (const action of subject.actions ?? []) {
    footerElement.append(createPeekButton('peek-verb', action.label, () => void runAction(subject, action)));
  }

  footerElement.append(createPeekButton('peek-close', 'Close (Esc)', () => dialogElement?.close()));
  contentElements.push(footerElement);
  dialogElement?.replaceChildren(...contentElements);
}

function toggleScope(subject: PeekSubject): void {
  if (!canChooseScope(subject) || scopeInputs === undefined) {
    return;
  }

  const nextScope: Scope = scopeInputs.story.checked ? 'once' : 'story';
  scopeInputs[nextScope].checked = true;
}

function pressDigit(subject: PeekSubject, digit: number): void {
  const options = subject.options ?? [];
  if (subject.kind === 'request') {
    if (options.length === 0) {
      return;
    }

    if (!getCapabilities().answerOption) {
      if (digit === 1 || digit === 2) {
        void answerPeekRequest(subject, digit === 1 ? 'approve' : 'refuse');
      }

      return;
    }

    if (digit <= options.length) {
      void answerPeekRequest(subject, 'approve', digit);
    }
  } else if (subject.kind === 'question' && getCapabilities().questionReply && digit <= options.length && subject.storyId !== undefined && subject.itemId !== undefined) {
    void replyToQuestion(subject, { option: digit });
  }
}

function handleKey(keyEvent: KeyboardEvent): void {
  const subject = currentSubject;
  if (subject === undefined || isBusy || keyEvent.ctrlKey || keyEvent.metaKey || keyEvent.altKey) {
    return;
  }

  const targetElement = keyEvent.target as Element | null;
  if (targetElement?.closest(typingSelector) !== null && targetElement?.closest('input[type="radio"]') === null) {
    return;
  }

  const canAnswerRequest = subject.kind === 'request' && subject.storyId !== undefined && subject.requestId !== undefined;
  if (/^[1-9]$/.test(keyEvent.key)) {
    pressDigit(subject, Number(keyEvent.key));
  } else if (keyEvent.key === 'a' && canAnswerRequest) {
    void answerPeekRequest(subject, 'approve');
  } else if (keyEvent.key === 'x' && canAnswerRequest) {
    void answerPeekRequest(subject, 'refuse');
  } else if (keyEvent.key === 's') {
    toggleScope(subject);
  } else if (keyEvent.key === 'Escape') {
    dialogElement?.close();
  } else {
    return;
  }

  keyEvent.preventDefault();
  keyEvent.stopPropagation();
  keyEvent.stopImmediatePropagation();
}

function ensureDialog(): HTMLDialogElement {
  if (dialogElement !== undefined) {
    return dialogElement;
  }

  const created = document.createElement('dialog');
  created.className = 'peek';
  created.tabIndex = -1;
  created.addEventListener('keydown', handleKey);
  created.addEventListener('click', clickEvent => {
    const bounds = created.getBoundingClientRect();
    const isOutside = clickEvent.clientX < bounds.left || clickEvent.clientX > bounds.right || clickEvent.clientY < bounds.top || clickEvent.clientY > bounds.bottom;
    if (clickEvent.target === created && isOutside) {
      created.close();
    }
  });
  created.addEventListener('close', () => {
    currentSubject = undefined;
  });
  document.body.append(created);
  dialogElement = created;
  return created;
}

export function openPeek(subject: PeekSubject): void {
  const peekElement = ensureDialog();
  currentSubject = subject;
  fillDialog(subject);
  if (!peekElement.open) {
    peekElement.showModal();
  }

  peekElement.focus();
}
