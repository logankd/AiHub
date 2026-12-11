import { postJson, readErrorMessage } from '../../shared/api.ts';
import { showAlert } from '../../shared/dialog.ts';
import { createElement } from '../../shared/dom.ts';
import type { HostedChatRow } from '../../shared/types.ts';
import { navigate } from '../../shell/router.ts';
import { runBadgePollNow } from '../../shell/poller.ts';
import { lostChatsElement } from './elements.ts';
import { describeChatStatus } from './format.ts';
import { refresh } from './refresh.ts';
import { agentsState, storyFieldClass, storyNameClass } from './state.ts';

async function settleAfterLostChatAction(): Promise<void> {
  if (agentsState.isActive) {
    await refresh();
    return;
  }

  await runBadgePollNow();
}

async function resumeLostChat(chat: HostedChatRow): Promise<void> {
  const response = await postJson(`/api/hosted-chats/${encodeURIComponent(chat.sessionId!)}/resume`, {});
  if (!response.ok) {
    await showAlert(await readErrorMessage(response));
    await settleAfterLostChatAction();
    return;
  }

  agentsState.selectedPid = (await response.json()).pid;
  if (agentsState.isActive) {
    await refresh();
    return;
  }

  navigate('agents');
}

async function dismissLostChat(chat: HostedChatRow): Promise<void> {
  const response = await fetch(`/api/hosted-chats/${encodeURIComponent(chat.sessionId!)}`, { method: 'DELETE' });
  if (!response.ok) {
    await showAlert(await readErrorMessage(response));
  }

  await settleAfterLostChatAction();
}

export function createLostChatButtons(chat: HostedChatRow): HTMLElement[] {
  if (chat.sessionId === undefined) {
    return [];
  }

  const resumeButton = createElement('button', 'resume-button', 'Resume');
  resumeButton.addEventListener('click', () => void resumeLostChat(chat));
  const dismissButton = createElement('button', 'dismiss-button', 'Dismiss');
  dismissButton.addEventListener('click', () => void dismissLostChat(chat));
  return [resumeButton, dismissButton];
}

export function renderLostChats(): void {
  const signature = JSON.stringify(agentsState.lostChats);
  if (signature === agentsState.lostChatsSignature) {
    return;
  }

  agentsState.lostChatsSignature = signature;
  lostChatsElement.hidden = agentsState.lostChats.length === 0;
  lostChatsElement.replaceChildren();
  for (const chat of agentsState.lostChats) {
    const rowElement = createElement('div', 'lost-chat');
    const story = chat.story === undefined ? undefined : agentsState.stories.find(candidate => candidate.id === chat.story!.id);
    rowElement.append(
      createElement('strong', storyNameClass, chat.story?.id ?? chat.cwd),
      createElement('span', storyFieldClass, `gate: ${chat.story?.gate ?? '-'}`),
      createElement('span', 'story-status', story === undefined ? 'chat lost' : describeChatStatus(undefined, story, chat, agentsState.lostChats)!.text),
      createElement('span', storyFieldClass, chat.lostReason ?? ''),
      ...createLostChatButtons(chat),
    );
    lostChatsElement.append(rowElement);
  }
}
