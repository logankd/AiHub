import { showConfirm } from '../../shared/dialog.ts';
import { createElement } from '../../shared/dom.ts';
import { getFactoryOverview, onFactoryChange, readFactorySignature } from '../../shared/factoryState.ts';
import { readStringSet, writeStringSet } from '../../shared/storage.ts';
import type { SessionView } from '../../shared/types.ts';
import { readChatCostText, readChatCostTitle } from './chatExtras.ts';
import { tabsElement } from './elements.ts';
import { createForemanLaunchButton, createSessionHierarchyBadges, groupSessionsByForeman } from './factoryBadges.ts';
import { describeChatStatus } from './format.ts';
import { startNewChat } from './newChat.ts';
import { refresh } from './refresh.ts';
import { agentsState, closeSymbol, hiddenSessionsKey, lastFolderKey, lastToolKey, waitingSuffix } from './state.ts';

onFactoryChange(() => {
  if (agentsState.isActive) {
    void refresh();
  }
});

export function renderTabs(visibleSessions: SessionView[]): void {
  const groupedSessions = groupSessionsByForeman(visibleSessions, getFactoryOverview());
  const orderedSessions = groupedSessions.map(entry => entry.session);
  const tabStatuses = orderedSessions.map(session => {
    const story = agentsState.stories.find(candidate => candidate.session === session.sessionId);
    const chat = agentsState.hostedChatRows.find(candidate => candidate.sessionId === session.sessionId);
    return describeChatStatus(session, story, chat, agentsState.lostChats);
  });
  const attentionFlags = tabStatuses.map(status => status?.isAttention === true);
  const badges = tabStatuses.map(status => status?.badge);
  let unnamedCount = 0;
  const tabLabels = orderedSessions.map(session => {
    let label = session.name;
    if (!label) {
      unnamedCount++;
      label = `Unnamed session ${unnamedCount}`;
    }

    return agentsState.pendingResumes.has(session.pid) ? `${label}${waitingSuffix}` : label;
  });
  const costTexts = orderedSessions.map(session => readChatCostText(session.sessionId));
  const signature = JSON.stringify([
    agentsState.selectedPid,
    tabLabels,
    orderedSessions.map(session => [session.pid, session.cwd, session.status, session.isHosted]),
    attentionFlags,
    badges,
    costTexts,
    readFactorySignature(),
  ]);
  if (signature === agentsState.tabsSignature) {
    return;
  }

  agentsState.tabsSignature = signature;
  const scrollLeft = tabsElement.scrollLeft;
  tabsElement.replaceChildren();

  const newChatButton = createElement('button', 'new-chat-button', '+ New chat');
  newChatButton.addEventListener('click', () => void startNewChat());
  const folderSuggestions = [...new Set(agentsState.hostedChatRows.map(chat => chat.cwd).filter(folder => folder !== ''))];
  const foremanButton = createForemanLaunchButton({
    defaultFolder: localStorage.getItem(lastFolderKey) ?? '',
    defaultTool: localStorage.getItem(lastToolKey) === 'agy' ? 'agy' : 'claude',
    folderSuggestions,
    onLaunched: pid => {
      agentsState.selectedPid = pid;
      void refresh();
    },
  });
  tabsElement.append(newChatButton, foremanButton);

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

  for (const [sessionIndex, entry] of groupedSessions.entries()) {
    const session = entry.session;
    const isSelected = session.pid === agentsState.selectedPid;
    const tabClasses = ['tab'];
    if (isSelected) {
      tabClasses.push('is-selected');
    }

    if (attentionFlags[sessionIndex]) {
      tabClasses.push('is-attention');
    }

    if (entry.isForeman) {
      tabClasses.push('is-foreman-session');
    }

    if (entry.isChild) {
      tabClasses.push('is-child-session');
    }

    const tabElement = createElement('div', tabClasses.join(' '));
    if (entry.parentSessionId !== undefined) {
      tabElement.dataset.parentSessionId = entry.parentSessionId;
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
      ...createSessionHierarchyBadges(entry),
    );
    const costText = costTexts[sessionIndex];
    if (costText !== undefined) {
      const costElement = createElement('span', 'tab-cost', costText);
      costElement.title = readChatCostTitle(session.sessionId) ?? '';
      tabButton.append(costElement);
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
