import type { Need, NeedKind } from '../../server/needs.ts';
import { describeAge } from '../shared/age.ts';
import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import { attachSwipe } from '../shared/swipe.ts';
import { answerNeedRequest, markNeedDone, peekSubject, snoozeNeed } from '../shared/triage.ts';
import type { PeekAction } from '../shared/triage.ts';
import type { View } from '../shared/types.ts';
import { getCapabilities, getNeeds, hasNeedsAnswered, isNeedsAvailable, markNeedSeen, onNeedsChange, refreshNeeds } from '../shell/needsBadge.ts';
import { navigate, wasRouteDefaulted } from '../shell/router.ts';
import { moveCursor } from './inbox/rows.ts';
import { toSafeUrl } from './inbox/render.ts';

const unavailableText = 'Needs you is not available until AiHub restarts';
const kindLabels: Record<NeedKind, string> = {
  request: 'Access requests',
  question: 'Questions',
  gate: 'Story gates',
  review: 'Ready for review',
  meeting: 'Meetings soon',
  slack: 'Slack',
  mail: 'Mail',
};
let contentElement: HTMLElement | undefined;
let selectedId: string | undefined;
let renderedSignature: string | undefined;
let isShown = false;
let hasFallenBackToToday = false;

function readSignature(needs: Need[], nowMilliseconds: number): string {
  const rowParts = needs.map(need => `${need.id}|${need.title}|${need.line}|${describeAge(need.since, nowMilliseconds)}`);
  return [isNeedsAvailable(), hasNeedsAnswered(), selectedId ?? '', ...rowParts].join('\n');
}

function openNeed(need: Need): void {
  if (need.kind === 'request' || need.kind === 'question' || need.kind === 'gate' || need.kind === 'review') {
    if (need.kind === 'review') {
      void markNeedSeen(need.id);
    }

    navigate('agents', need.sessionId === undefined ? undefined : { session: need.sessionId });
    return;
  }

  if (need.kind === 'mail') {
    navigate('inbox');
    return;
  }

  const safeUrl = toSafeUrl(need.url ?? null);
  if (safeUrl === undefined) {
    console.warn(`AiHub could not open need ${need.id}: it has no https link. The row stays listed.`);
    return;
  }

  window.open(safeUrl, '_blank', 'noopener,noreferrer');
}

const peekKinds: Record<NeedKind, 'request' | 'question' | 'item' | 'thread' | 'need'> = {
  request: 'request',
  question: 'question',
  gate: 'need',
  review: 'need',
  meeting: 'need',
  slack: 'thread',
  mail: 'item',
};

function listPeekActions(need: Need): PeekAction[] {
  if (need.kind === 'request') {
    return [];
  }

  const actions: PeekAction[] = [];
  if (need.actions.includes('done')) {
    actions.push({ label: 'Done', run: () => markNeedDone(need) });
  }

  if (need.actions.includes('snooze')) {
    actions.push({ label: 'Snooze', run: () => snoozeNeed(need) });
  }

  if (need.actions.includes('open')) {
    actions.push({ label: 'Open', run: () => openNeed(need) });
  }

  return actions;
}

function peekNeed(need: Need): void {
  peekSubject({
    kind: peekKinds[need.kind],
    title: need.title,
    text: need.detail ?? need.line,
    exact: need.target,
    options: need.options,
    storyId: need.storyId,
    requestId: need.requestId,
    itemId: need.itemId,
    canScopeStory: getCapabilities().answerScope && need.hasTarget === true,
    actions: listPeekActions(need),
    onDone: () => void refreshNeeds(),
  });
}

function decideNeed(need: Need, decision: 'approve' | 'refuse'): Promise<boolean> {
  if (need.kind !== 'request' || !need.actions.includes(decision)) {
    return Promise.resolve(false);
  }

  return answerNeedRequest(need, decision);
}

function createDecisionButton(need: Need, decision: 'approve' | 'refuse'): HTMLElement {
  const button = createElement('button', `need-${decision} pill-button${decision === 'approve' ? ' is-primary' : ''}`, decision === 'approve' ? 'Approve' : 'Refuse');
  button.addEventListener('click', event => {
    event.stopPropagation();
    button.setAttribute('disabled', '');
    void decideNeed(need, decision).finally(() => button.removeAttribute('disabled'));
  });
  return button;
}

function createNeedRow(need: Need, nowMilliseconds: number): HTMLElement {
  const rowElement = createElement('div', need.id === selectedId ? 'need-row is-selected' : 'need-row');
  rowElement.dataset.needId = need.id;
  rowElement.dataset.kind = need.kind;
  const textElement = createElement('div', 'need-text');
  textElement.append(createElement('div', 'need-title', need.title), createElement('div', 'need-line', need.line));
  const ageElement = createElement('span', 'need-age', describeAge(need.since, nowMilliseconds));
  rowElement.append(createElement('span', 'need-chip', need.kind), textElement, ageElement);
  if (need.kind === 'request') {
    const actionsElement = createElement('div', 'need-actions');
    actionsElement.append(createDecisionButton(need, 'approve'), createDecisionButton(need, 'refuse'));
    rowElement.append(actionsElement);
  }

  attachSwipe(rowElement, {
    onRight: () => {
      if (need.kind === 'request') {
        peekNeed(need);
      } else {
        void markNeedDone(need);
      }
    },
    onLeft: () => void snoozeNeed(need),
  });
  rowElement.addEventListener('click', () => {
    selectedId = need.id;
    openNeed(need);
  });
  return rowElement;
}

function render(): void {
  if (contentElement === undefined || !isShown) {
    return;
  }

  const needs = getNeeds();
  const nowMilliseconds = Date.now();
  const signature = readSignature(needs, nowMilliseconds);
  if (signature === renderedSignature) {
    return;
  }

  renderedSignature = signature;
  if (!isNeedsAvailable()) {
    if (hasNeedsAnswered()) {
      contentElement.replaceChildren(createEmptyState({ title: 'Needs you', text: unavailableText }));
    }

    return;
  }

  if (needs.length === 0) {
    contentElement.replaceChildren(createEmptyState({ title: 'Nothing needs you', text: 'Access requests, questions, gates and reviews show here when an agent is waiting.' }));
    return;
  }

  const groupElements: HTMLElement[] = [];
  let currentKind: NeedKind | undefined;
  for (const need of needs) {
    if (need.kind !== currentKind) {
      currentKind = need.kind;
      groupElements.push(createElement('div', 'need-heading', kindLabels[need.kind]));
    }

    groupElements.push(createNeedRow(need, nowMilliseconds));
  }

  contentElement.replaceChildren(...groupElements);
}

function findSelectedNeed(): Need | undefined {
  return getNeeds().find(need => need.id === selectedId);
}

export const needsView: View = {
  route: 'needs',
  mount(sectionElement) {
    contentElement = createElement('div', 'needs-content');
    sectionElement.append(contentElement);
    onNeedsChange(render);
  },
  show() {
    isShown = true;
    renderedSignature = undefined;
    render();
    const wasDefaulted = wasRouteDefaulted();
    void refreshNeeds().then(() => {
      if (!isNeedsAvailable() && wasDefaulted && !hasFallenBackToToday && isShown) {
        hasFallenBackToToday = true;
        console.warn('AiHub Needs route is not served by this AiHub yet, so the default page falls back to Today until it restarts.');
        navigate('today');
      }
    });
  },
  hide() {
    isShown = false;
  },
  listKeys: {
    move(delta) {
      const nextId = moveCursor(getNeeds().map(need => need.id), selectedId, delta);
      if (nextId === undefined) {
        return;
      }

      selectedId = nextId;
      render();
      contentElement?.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
    },
    open() {
      const need = findSelectedNeed();
      if (need !== undefined) {
        openNeed(need);
      }
    },
    done() {
      const need = findSelectedNeed();
      if (need !== undefined) {
        void markNeedDone(need);
      }
    },
    snooze() {
      const need = findSelectedNeed();
      if (need !== undefined) {
        void snoozeNeed(need);
      }
    },
    approve() {
      const need = findSelectedNeed();
      if (need !== undefined) {
        void decideNeed(need, 'approve');
      }
    },
    refuse() {
      const need = findSelectedNeed();
      if (need !== undefined) {
        void decideNeed(need, 'refuse');
      }
    },
    peek() {
      const need = findSelectedNeed();
      if (need !== undefined) {
        peekNeed(need);
      }
    },
  },
};
