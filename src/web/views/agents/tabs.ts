import { showConfirm } from '../../shared/dialog.ts';
import { createElement } from '../../shared/dom.ts';
import { readStringSet, writeStringSet } from '../../shared/storage.ts';
import type { SessionView } from '../../shared/types.ts';
import { readAgyQuotaText, readAgyQuotaTitle, readChatCostText, readChatCostTitle } from './chatExtras.ts';
import { tabsElement } from './elements.ts';
import { describeChatStatus } from './format.ts';
import { startNewChat } from './newChat.ts';
import { refresh } from './refresh.ts';
import { agentsState, closeSymbol, hiddenSessionsKey, waitingSuffix } from './state.ts';

export function renderTabs(visibleSessions: SessionView[]): void {
  const tabStatuses = visibleSessions.map(session => {
    const story = agentsState.stories.find(candidate => candidate.session === session.sessionId);
    const chat = agentsState.hostedChatRows.find(candidate => candidate.sessionId === session.sessionId);
    return describeChatStatus(session, story, chat, agentsState.lostChats);
  });
  const attentionFlags = tabStatuses.map(status => status?.isAttention === true);
  const badges = tabStatuses.map(status => status?.badge);
  let unnamedCount = 0;
  const tabLabels = visibleSessions.map(session => {
    let label = session.name;
    if (!label) {
      unnamedCount++;
      label = `Unnamed session ${unnamedCount}`;
    }

    return agentsState.pendingResumes.has(session.pid) ? `${label}${waitingSuffix}` : label;
  });
  const costTexts = visibleSessions.map(session => readChatCostText(session.sessionId));
  const quotaNow = new Date();
  const quotaTexts = visibleSessions.map(session => (session.tool === 'agy' ? readAgyQuotaText(quotaNow) : undefined));
  const signature = JSON.stringify([
    agentsState.selectedPid,
    tabLabels,
    visibleSessions.map(session => [session.pid, session.cwd, session.status, session.isHosted]),
    attentionFlags,
    badges,
    costTexts,
    quotaTexts,
  ]);
  if (signature === agentsState.tabsSignature) {
    return;
  }

  agentsState.tabsSignature = signature;
  const scrollLeft = tabsElement.scrollLeft;
  tabsElement.replaceChildren();

  const newChatButton = createElement('button', 'new-chat-button', '+ New chat');
  newChatButton.addEventListener('click', () => void startNewChat());
  tabsElement.append(newChatButton);

  const tabListElement = createElement('div', 'tab-list');
  tabListElement.style.display = 'contents';
  tabListElement.setAttribute('role', 'tablist');
  tabListElement.setAttribute('aria-label', 'Chats');
  tabListElement.addEventListener('keydown', keyEvent => {
    if (keyEvent.key !== 'ArrowLeft' && keyEvent.key !== 'ArrowRight') {
      return;
    }

    const tabButtons = [...tabListElement.querySelectorAll<HTMLElement>('[role="tab"]')];
    const currentIndex = tabButtons.findIndex(tabButton => tabButton === document.activeElement);
    if (currentIndex < 0 || tabButtons.length === 0) {
      return;
    }

    keyEvent.preventDefault();
    const step = keyEvent.key === 'ArrowRight' ? 1 : -1;
    const nextButton = tabButtons[(currentIndex + step + tabButtons.length) % tabButtons.length];
    nextButton.tabIndex = 0;
    nextButton.focus();
  });
  tabsElement.append(tabListElement);

  for (const [sessionIndex, session] of visibleSessions.entries()) {
    const isSelected = session.pid === agentsState.selectedPid;
    const tabElement = createElement('div', isSelected ? 'tab is-selected' : 'tab');
    if (attentionFlags[sessionIndex]) {
      tabElement.classList.add('is-attention');
    }

    tabElement.title = session.cwd;
    const tabButton = createElement('button', 'tab-select');
    tabButton.setAttribute('type', 'button');
    tabButton.setAttribute('role', 'tab');
    tabButton.setAttribute('aria-selected', String(isSelected));
    tabButton.tabIndex = isSelected ? 0 : -1;
    tabButton.style.cssText = 'display:flex;align-items:center;gap:8px;min-width:0;padding:0;border:0;background:none;color:inherit;font:inherit;cursor:inherit;white-space:inherit;';
    tabButton.append(
      createElement('span', `dot is-${session.status}`),
      createElement('span', 'tab-label', tabLabels[sessionIndex]),
    );
    const costText = costTexts[sessionIndex];
    if (costText !== undefined) {
      const costElement = createElement('span', 'tab-cost', costText);
      costElement.title = readChatCostTitle(session.sessionId) ?? '';
      tabButton.append(costElement);
    }

    const quotaText = quotaTexts[sessionIndex];
    if (quotaText !== undefined) {
      const quotaElement = createElement('span', 'tab-quota', quotaText);
      quotaElement.title = readAgyQuotaTitle(quotaNow) ?? '';
      tabButton.append(quotaElement);
    }

    const badge = badges[sessionIndex];
    if (badge !== undefined) {
      tabButton.append(createElement('span', `tab-badge is-${badge}`, badge));
    }

    tabElement.append(tabButton);
    tabElement.addEventListener('click', () => {
      agentsState.selectedPid = session.pid;
      agentsState.selectedCardId = undefined;
      void refresh();
    });

    const closeButton = createElement('button', 'tab-close', closeSymbol);
    closeButton.setAttribute('type', 'button');
    closeButton.setAttribute('aria-label', `Close ${tabLabels[sessionIndex]}`);
    closeButton.addEventListener('click', async clickEvent => {
      clickEvent.stopPropagation();
      if (agentsState.pendingResumes.has(session.pid)) {
        agentsState.pendingResumes.delete(session.pid);
        void refresh();
        return;
      }

      if (session.isHosted) {
        const isConfirmed = await showConfirm(`Close "${tabLabels[sessionIndex]}"? This ends the chat process.`, { confirmLabel: 'Close chat' });
        const isStillOpen = agentsState.latestSessions.some(latestSession => latestSession.pid === session.pid);
        if (isConfirmed && isStillOpen) {
          await fetch(`/api/terminals/${session.pid}`, { method: 'DELETE' });
          await refresh();
        }

        return;
      }

      const hiddenSessions = readStringSet(hiddenSessionsKey);
      hiddenSessions.add(session.sessionId);
      writeStringSet(hiddenSessionsKey, hiddenSessions);
      void refresh();
    });
    tabElement.append(closeButton);

    tabListElement.append(tabElement);
  }

  tabsElement.scrollLeft = scrollLeft;
}
