import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import { getFactoryOverview, onFactoryChange } from '../shared/factoryState.ts';
import type { HostedChatRow, View } from '../shared/types.ts';
import { createPhoneFactoryBadges, groupSessionsByForeman, summarizePhoneFactoryStatus } from '../views/agents/factoryBadges.ts';
import { loadFeeds, onPhoneTopic } from './live.ts';
import { startPhoneNewChat } from './phoneNewChat.ts';
import { openPhoneTerminal } from './phoneTerminal.ts';

let chats: HostedChatRow[] = [];
let hasLoaded = false;
let isShown = false;
let currentParams: Record<string, string> = {};
let contentElement: HTMLElement | undefined;
let disposeTerminal: (() => void) | undefined;

function describeChat(chat: HostedChatRow): string {
  const folderName = chat.cwd.split(/[\\/]/).filter(part => part !== '').pop() ?? chat.cwd;
  const storyText = chat.story === undefined ? '' : `, ${chat.story.id} ${chat.story.phase}${chat.story.gate === '' ? '' : ` (gate ${chat.story.gate})`}`;
  const lineText = chat.lastLine === undefined ? '' : `, ${chat.lastLine}`;
  return `${folderName}${storyText}${lineText}`;
}

function findChat(params: Record<string, string>): HostedChatRow | undefined {
  if (params.pid !== undefined) {
    return chats.find(chat => String(chat.pid) === params.pid);
  }

  if (params.session !== undefined) {
    return chats.find(chat => chat.sessionId === params.session);
  }

  return undefined;
}

function closeTerminal(): void {
  disposeTerminal?.();
  disposeTerminal = undefined;
}

function createListHeader(): HTMLElement {
  const headerElement = createElement('div', 'phone-agents-header');
  const newChatButton = createElement('button', 'pill-button is-primary phone-new-chat', '+ New chat') as HTMLButtonElement;
  newChatButton.type = 'button';
  newChatButton.addEventListener('click', () => {
    void startPhoneNewChat(chats);
  });
  headerElement.append(createElement('h1', 'phone-heading', 'Agents'), newChatButton);
  return headerElement;
}

function renderList(): void {
  closeTerminal();
  const liveChats = chats.filter(chat => chat.state === 'live');
  if (liveChats.length === 0) {
    contentElement?.replaceChildren(
      createListHeader(),
      createEmptyState({ title: hasLoaded ? 'No live chats' : 'Loading chats', text: hasLoaded ? 'Claude and agy chats hosted by AiHub show here while they run.' : 'Reading the hosted chats.' }),
    );
    return;
  }

  const factoryOverview = getFactoryOverview();
  const groupedChats = groupSessionsByForeman(liveChats, factoryOverview);
  const rows = groupedChats.map(entry => {
    const chat = entry.session;
    const rowClasses = ['phone-chat-row'];
    if (entry.isForeman) {
      rowClasses.push('is-foreman-chat');
    }

    if (entry.isChild) {
      rowClasses.push('is-child-chat');
    }

    const rowElement = createElement('a', rowClasses.join(' ')) as HTMLAnchorElement;
    rowElement.href = `#/agents/${chat.pid}`;
    rowElement.dataset.pid = String(chat.pid);
    if (entry.parentSessionId !== undefined) {
      rowElement.dataset.parentSessionId = entry.parentSessionId;
    }

    rowElement.append(createElement('span', 'phone-chat-title', `Chat ${chat.pid}`), createElement('span', 'phone-chat-line', describeChat(chat)));
    const badgesElement = createPhoneFactoryBadges(summarizePhoneFactoryStatus(factoryOverview, chat.sessionId, chat.story?.id, chat.parentSessionId, chat.pid));
    if (badgesElement !== undefined) {
      rowElement.append(badgesElement);
    }

    return rowElement;
  });
  contentElement?.replaceChildren(createListHeader(), ...rows);
}

function renderTerminal(chat: HostedChatRow): void {
  closeTerminal();
  const backLink = createElement('a', 'phone-back', 'Back to chats') as HTMLAnchorElement;
  backLink.href = '#/agents';
  const panelElement = createElement('div', 'phone-terminal');
  panelElement.dataset.pid = String(chat.pid);
  contentElement?.replaceChildren(backLink, createElement('div', 'phone-terminal-title', describeChat(chat)), panelElement);
  disposeTerminal = openPhoneTerminal(panelElement, chat.pid);
}

function render(): void {
  if (contentElement === undefined || !isShown) {
    return;
  }

  const wantsTerminal = currentParams.pid !== undefined || currentParams.session !== undefined;
  const chat = findChat(currentParams);
  if (wantsTerminal && chat !== undefined) {
    if (disposeTerminal === undefined) {
      renderTerminal(chat);
    }

    return;
  }

  if (wantsTerminal && !hasLoaded) {
    contentElement.replaceChildren(createEmptyState({ title: 'Loading chat', text: 'Reading the hosted chats.' }));
    return;
  }

  renderList();
}

function applyChats(payload: unknown): void {
  const rows = (payload as { chats?: HostedChatRow[] } | undefined)?.chats;
  if (!Array.isArray(rows)) {
    console.warn('AiHub phone agents: the chats topic had no chats list. The list keeps its last value.');
    return;
  }

  chats = rows;
  hasLoaded = true;
  render();
}

export const phoneAgentsView: View = {
  route: 'agents',
  mount(sectionElement) {
    contentElement = createElement('div', 'phone-agents');
    sectionElement.append(contentElement);
    onPhoneTopic('chats', applyChats);
    onFactoryChange(() => {
      render();
    });
  },
  show(params) {
    isShown = true;
    currentParams = params;
    closeTerminal();
    render();
    void loadFeeds();
  },
  hide() {
    isShown = false;
    closeTerminal();
  },
};
