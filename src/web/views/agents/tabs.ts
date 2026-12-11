import { showConfirm } from '../../shared/dialog.ts';
import { createElement } from '../../shared/dom.ts';
import { readStringSet, writeStringSet } from '../../shared/storage.ts';
import type { SessionView } from '../../shared/types.ts';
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
  const signature = JSON.stringify([
    agentsState.selectedPid,
    tabLabels,
    visibleSessions.map(session => [session.pid, session.cwd, session.status, session.isHosted]),
    attentionFlags,
    badges,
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

  for (const [sessionIndex, session] of visibleSessions.entries()) {
    const tabElement = createElement('div', session.pid === agentsState.selectedPid ? 'tab is-selected' : 'tab');
    if (attentionFlags[sessionIndex]) {
      tabElement.classList.add('is-attention');
    }

    tabElement.title = session.cwd;
    tabElement.append(
      createElement('span', `dot is-${session.status}`),
      createElement('span', 'tab-label', tabLabels[sessionIndex]),
    );
    const badge = badges[sessionIndex];
    if (badge !== undefined) {
      tabElement.append(createElement('span', `tab-badge is-${badge}`, badge));
    }

    tabElement.addEventListener('click', () => {
      agentsState.selectedPid = session.pid;
      agentsState.selectedCardId = undefined;
      void refresh();
    });

    const closeButton = createElement('button', 'tab-close', closeSymbol);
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

    tabsElement.append(tabElement);
  }

  tabsElement.scrollLeft = scrollLeft;
}
