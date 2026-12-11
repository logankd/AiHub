import { agentsElement } from './elements.ts';
import { refresh } from './refresh.ts';
import { agentsState } from './state.ts';

const cursorClass = 'is-cursor';

function listCardElements(): HTMLElement[] {
  return [...agentsElement.querySelectorAll<HTMLElement>('.agent-panel[data-card-id]')];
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

    agentsState.selectedCardId = agentsState.cursorCardId;
    void refresh();
  },
};
