import type { CommsItem, ProgressRecord, RequestView } from '../server/agentComms.ts';
import { showAlert } from './shared/dialog.ts';
import { listPanelRequests } from './views/agents/rowState.ts';
import { agentsState } from './views/agents/state.ts';

export interface CommsData {
  items: CommsItem[];
  requests: RequestView[];
  progressByAgentId: Record<string, ProgressRecord>;
}

function createCommsElement(tagName: string, className: string, text = ''): HTMLElement {
  const element = document.createElement(tagName);
  element.className = className;
  element.textContent = text;
  return element;
}

export async function fetchComms(storyId: string): Promise<CommsData | undefined> {
  try {
    const response = await fetch(`/api/stories/${encodeURIComponent(storyId)}/messages`);
    if (!response.ok || !(response.headers.get('content-type') ?? '').includes('application/json')) {
      return undefined;
    }

    const body = await response.json();
    const isCommsData = Array.isArray(body?.items) && Array.isArray(body?.requests) && typeof body?.progressByAgentId === 'object' && body.progressByAgentId !== null;
    return isCommsData ? body as CommsData : undefined;
  } catch {
    return undefined;
  }
}

export function describeCommsSignature(data: CommsData | undefined): string {
  if (data === undefined) {
    return '';
  }

  return JSON.stringify([data.items.length, data.items[data.items.length - 1]?.id, data.requests.map(request => [request.requestId, request.status]), data.progressByAgentId]);
}

export function describeProgress(data: CommsData | undefined, agentId: string): string | undefined {
  const progress = data?.progressByAgentId[agentId];
  if (progress === undefined) {
    return undefined;
  }

  const droppedText = progress.droppedCount > 0 ? ` (${progress.droppedCount} dropped)` : '';
  return `${progress.text}${droppedText}`;
}

export function createProgressElement(data: CommsData | undefined, agentId: string): HTMLElement | undefined {
  const progressText = describeProgress(data, agentId);
  return progressText === undefined ? undefined : createCommsElement('div', 'agent-progress', `Progress: ${progressText}`);
}

export interface AnswerExtras {
  scope?: 'once' | 'story';
  option?: number;
}

export async function answerRequest(storyId: string, requestId: string, decision: 'approve' | 'refuse', reason: string, extras: AnswerExtras = {}): Promise<boolean> {
  const answerBody: Record<string, unknown> = { decision };
  if (reason !== '') {
    answerBody.reason = reason;
  }

  if (extras.scope !== undefined) {
    answerBody.scope = extras.scope;
  }

  if (extras.option !== undefined) {
    answerBody.option = extras.option;
  }

  const response = await fetch(`/api/stories/${encodeURIComponent(storyId)}/requests/${encodeURIComponent(requestId)}/answer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(answerBody),
  });
  if (response.ok) {
    return true;
  }

  const failure = (response.headers.get('content-type') ?? '').includes('application/json') ? (await response.json()).error : response.statusText;
  await showAlert(failure);
  return false;
}

export function createRequestCardElements(storyId: string, data: CommsData | undefined, onAnswered: () => void): HTMLElement[] {
  return listPanelRequests(data).map(request => {
    const cardId = `request:${request.requestId}`;
    const cardElement = createCommsElement('div', cardId === agentsState.cursorCardId ? 'request-card is-cursor' : 'request-card');
    cardElement.dataset.cardId = cardId;
    cardElement.dataset.requestId = request.requestId;
    cardElement.dataset.storyId = storyId;
    const headerElement = createCommsElement('div', 'request-header');
    headerElement.append(
      createCommsElement('span', 'request-title', request.status === 'escalated' ? 'Escalated access request' : 'Access request'),
      createCommsElement('span', 'request-kind', `${request.requestKind} · from ${request.from}`),
    );

    const reasonInput = document.createElement('input');
    reasonInput.className = 'request-reason';
    reasonInput.placeholder = 'reason (optional)';
    const approveButton = createCommsElement('button', 'request-approve', 'Approve') as HTMLButtonElement;
    const refuseButton = createCommsElement('button', 'request-refuse', 'Refuse') as HTMLButtonElement;
    const actionsElement = createCommsElement('div', 'request-actions');
    actionsElement.append(reasonInput, approveButton, refuseButton);

    for (const [button, decision] of [[approveButton, 'approve'], [refuseButton, 'refuse']] as const) {
      button.addEventListener('click', async clickEvent => {
        clickEvent.stopPropagation();
        approveButton.disabled = true;
        refuseButton.disabled = true;
        const isAnswered = await answerRequest(storyId, request.requestId, decision, reasonInput.value.trim());
        if (isAnswered) {
          onAnswered();
          return;
        }

        approveButton.disabled = false;
        refuseButton.disabled = false;
      });
    }

    cardElement.append(headerElement, createCommsElement('div', 'request-text', request.text), actionsElement);
    return cardElement;
  });
}

export function createMessagesThreadElement(data: CommsData | undefined): HTMLElement | undefined {
  if (data === undefined || data.items.length === 0) {
    return undefined;
  }

  const threadElement = createCommsElement('details', 'comms-thread');
  threadElement.append(createCommsElement('summary', 'comms-summary', `Messages (${data.items.length})`));
  for (const item of data.items) {
    const itemElement = createCommsElement('div', `comms-item is-${item.kind}`);
    const outcomeText = item.outcome === undefined ? '' : ` · ${item.outcome}`;
    itemElement.append(
      createCommsElement('div', 'comms-meta', `${item.ts.slice(11, 19)} · ${item.from} → ${item.to} · ${item.kind}${outcomeText}`),
      createCommsElement('div', 'comms-text', item.text),
    );
    threadElement.append(itemElement);
  }

  return threadElement;
}
