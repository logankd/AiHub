import { parseOptions } from '../../../server/requestText.ts';
import { answerRequest } from '../../comms.ts';
import { peekSubject } from '../../shared/triage.ts';
import { getCapabilities } from '../../shell/needsBadge.ts';
import { agentsElement } from './elements.ts';
import { selectSession } from './cards.ts';
import { refresh } from './refresh.ts';
import { agentsState } from './state.ts';

const cursorClass = 'is-cursor';
const sessionRowPrefix = 'session:';
const cardSelector = '.request-card[data-card-id], .agent-panel[data-card-id]';

function listCardElements(): HTMLElement[] {
  return [...agentsElement.querySelectorAll<HTMLElement>(cardSelector)];
}

function findCursorRequestCard(): HTMLElement | undefined {
  const cursorElement = listCardElements().find(cardElement => cardElement.dataset.cardId === agentsState.cursorCardId);
  return cursorElement?.classList.contains('request-card') === true && cursorElement.dataset.requestId !== undefined && cursorElement.dataset.storyId !== undefined ? cursorElement : undefined;
}

async function decideCursorRequest(decision: 'approve' | 'refuse'): Promise<void> {
  const cardElement = findCursorRequestCard();
  if (cardElement === undefined) {
    return;
  }

  try {
    const isAnswered = await answerRequest(cardElement.dataset.storyId!, cardElement.dataset.requestId!, decision, '');
    if (isAnswered) {
      void refresh();
    }
  } catch (error) {
    console.warn(`AiHub could not answer request ${cardElement.dataset.requestId}: ${String(error)}. The request card stays.`);
  }
}

function peekCursorRequest(): void {
  const cardElement = findCursorRequestCard();
  if (cardElement === undefined) {
    return;
  }

  const requestId = cardElement.dataset.requestId!;
  const storyId = cardElement.dataset.storyId!;
  const request = agentsState.commsByStory.get(storyId)?.requests.find(candidate => candidate.requestId === requestId);
  const options = request === undefined ? [] : parseOptions(request.text, 'request');
  peekSubject({
    kind: 'request',
    title: cardElement.querySelector('.request-title')?.textContent ?? 'Access request',
    text: request?.text ?? cardElement.querySelector('.request-text')?.textContent ?? '',
    exact: request?.target,
    options: options.length === 0 ? undefined : options,
    canScopeStory: getCapabilities().answerScope && request?.target !== undefined,
    storyId,
    requestId,
    onDone: () => void refresh(),
  });
}

export const agentsListKeys = {
  move(delta: number): void {
    const cardElements = listCardElements();
    if (cardElements.length === 0) {
      return;
    }

    const currentIndex = cardElements.findIndex(cardElement => cardElement.dataset.cardId === agentsState.cursorCardId);
    const nextIndex = Math.max(0, Math.min(cardElements.length - 1, currentIndex === -1 ? (delta > 0 ? 0 : cardElements.length - 1) : currentIndex + delta));
    agentsState.cursorCardId = cardElements[nextIndex].dataset.cardId;
    for (const cardElement of cardElements) {
      cardElement.classList.toggle(cursorClass, cardElement === cardElements[nextIndex]);
    }

    cardElements[nextIndex].scrollIntoView({ block: 'nearest' });
  },
  open(): void {
    if (agentsState.cursorCardId === undefined) {
      return;
    }

    if (findCursorRequestCard() !== undefined) {
      peekCursorRequest();
      return;
    }

    if (agentsState.cursorCardId.startsWith(sessionRowPrefix)) {
      const cursorSession = agentsState.latestSessions.find(candidate => `${sessionRowPrefix}${candidate.pid}` === agentsState.cursorCardId);
      if (cursorSession !== undefined) {
        selectSession(cursorSession);
      }

      return;
    }

    agentsState.selectedCardId = agentsState.cursorCardId;
    void refresh();
  },
  approve(): void {
    void decideCursorRequest('approve');
  },
  refuse(): void {
    void decideCursorRequest('refuse');
  },
  peek(): void {
    peekCursorRequest();
  },
};
