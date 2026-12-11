import { createElement } from './dom.ts';

interface EmptyStateOptions {
  title: string;
  text: string;
  fixLabel?: string;
  onFix?: () => void;
}

export function createEmptyState(options: EmptyStateOptions): HTMLElement {
  const emptyStateElement = createElement('div', 'empty-state');
  emptyStateElement.append(
    createElement('div', 'empty-state-title', options.title),
    createElement('div', 'empty-state-text', options.text),
  );
  if (options.fixLabel !== undefined && options.onFix !== undefined) {
    const fixButton = createElement('button', 'empty-state-fix', options.fixLabel);
    fixButton.addEventListener('click', options.onFix);
    emptyStateElement.append(fixButton);
  }

  return emptyStateElement;
}
