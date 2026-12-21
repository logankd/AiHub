import { createElement } from '../../shared/dom.ts';
import type { SessionView } from '../../shared/types.ts';
import { storyStripElement } from './elements.ts';
import { refresh } from './refresh.ts';
import type { RowMark } from './rowState.ts';
import { agentsState } from './state.ts';

export interface StoryChild {
  agentId: string;
  role: string;
  mark: RowMark;
  progressText: string | undefined;
  latestText: string | undefined;
  isRun: boolean;
}

let pillsElement: HTMLElement | undefined;
let pillsSignature = '';
let shownSubagentId: string | undefined;
let lastChildren: StoryChild[] = [];

function readPillsElement(): HTMLElement {
  if (pillsElement === undefined) {
    pillsElement = createElement('div', 'story-pills');
    pillsElement.id = 'story-pills';
    pillsElement.hidden = true;
    storyStripElement.after(pillsElement);
  }

  return pillsElement;
}

export function renderStoryPills(session: SessionView | undefined): void {
  const element = readPillsElement();
  const hasStory = session !== undefined && agentsState.stories.some(candidate => candidate.session === session.sessionId);
  if (element.hidden === !hasStory) {
    return;
  }

  console.debug('AiHub story pills: visibility changed', { hasStory, sessionId: session?.sessionId });
  element.hidden = !hasStory;
  if (!hasStory) {
    pillsSignature = '';
    shownSubagentId = undefined;
    element.replaceChildren();
  }
}

function drawPills(): void {
  const element = readPillsElement();
  element.replaceChildren();
  for (const child of lastChildren) {
    const isPressed = child.isRun ? child.agentId === agentsState.selectedCardId : child.agentId === shownSubagentId;
    const pillButton = createElement('button', 'story-pill');
    pillButton.setAttribute('type', 'button');
    pillButton.setAttribute('aria-pressed', String(isPressed));
    pillButton.title = child.progressText ?? child.latestText ?? child.role;
    const markElement = createElement('span', 'state');
    markElement.dataset.s = child.mark;
    pillButton.append(markElement, createElement('span', 'story-pill-role', child.role));
    pillButton.addEventListener('click', () => {
      console.debug('AiHub story pills: pill clicked', { agentId: child.agentId, role: child.role, isRun: child.isRun });
      if (child.isRun) {
        shownSubagentId = undefined;
        agentsState.selectedCardId = child.agentId;
        void refresh();
        return;
      }

      shownSubagentId = shownSubagentId === child.agentId ? undefined : child.agentId;
      pillsSignature = '';
      drawPills();
    });
    element.append(pillButton);
  }

  const shownChild = lastChildren.find(child => !child.isRun && child.agentId === shownSubagentId);
  if (shownChild !== undefined) {
    element.append(createElement('div', 'story-pill-text', shownChild.latestText ?? shownChild.progressText ?? `${shownChild.role} has no text yet`));
  }
}

export function updateStoryPills(children: StoryChild[]): void {
  const signature = JSON.stringify([children, agentsState.selectedCardId, shownSubagentId]);
  if (signature === pillsSignature) {
    return;
  }

  pillsSignature = signature;
  lastChildren = children;
  if (shownSubagentId !== undefined && !children.some(child => child.agentId === shownSubagentId)) {
    shownSubagentId = undefined;
  }

  drawPills();
}
