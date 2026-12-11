import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import type { View } from '../shared/types.ts';

export const inboxView: View = {
  route: 'inbox',
  mount(sectionElement) {
    sectionElement.append(
      createEmptyState({ title: 'Inbox', text: 'arrives with hub-inbox' }),
      createElement('div', 'view-mount'),
    );
  },
  show() {},
  hide() {},
};
