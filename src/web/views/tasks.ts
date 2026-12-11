import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import type { View } from '../shared/types.ts';

export const tasksView: View = {
  route: 'tasks',
  mount(sectionElement) {
    sectionElement.append(
      createEmptyState({ title: 'Tasks', text: 'no story yet' }),
      createElement('div', 'view-mount'),
    );
  },
  show() {},
  hide() {},
};
