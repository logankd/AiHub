import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import type { View } from '../shared/types.ts';

export const slackView: View = {
  route: 'slack',
  mount(sectionElement) {
    sectionElement.append(
      createEmptyState({ title: 'Slack', text: 'arrives with hub-slack' }),
      createElement('div', 'view-mount'),
    );
  },
  show() {},
  hide() {},
};
