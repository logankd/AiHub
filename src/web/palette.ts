import { postJson, readErrorMessage } from './shared/api.ts';
import { appState } from './shared/appState.ts';
import { showAlert, showConfirm, showCustom } from './shared/dialog.ts';
import { createElement } from './shared/dom.ts';
import type { StoryState } from './shared/types.ts';
import { navigate, routes } from './shell/router.ts';
import { showChat } from './views/agents/actions.ts';
import { startNewChat } from './views/agents/newChat.ts';

interface PaletteItem {
  label: string;
  run(): Promise<void> | void;
}

function describeParentFolder(storyRoot: string): string {
  const trimmedRoot = storyRoot.replace(/[\\/]+$/, '');
  const parentFolder = trimmedRoot.replace(/[\\/][^\\/]*$/, '');
  return parentFolder === '' ? trimmedRoot : parentFolder;
}

function hasLiveSession(story: StoryState): boolean {
  return (appState.sessionsSummary?.sessions ?? []).some(session => session.sessionId === story.session);
}

async function runStory(story: StoryState): Promise<void> {
  const cwd = describeParentFolder(story.root);
  const isConfirmed = await showConfirm(`Start a new claude chat in ${cwd} that runs /run-story ${story.id}? This is a real chat and it costs money.`, { confirmLabel: 'Start chat' });
  if (!isConfirmed || hasLiveSession(story)) {
    return;
  }

  const response = await postJson('/api/launch', { tool: 'claude', cwd, args: [`/run-story ${story.id}`] });
  if (!response.ok) {
    await showAlert(await readErrorMessage(response));
    return;
  }

  await showChat((await response.json()).pid);
}

function buildItems(): PaletteItem[] {
  const routeItems = routes.map(route => ({ label: `Go to ${route}`, run: () => navigate(route) }));
  const storyItems = appState.stories.map(story => ({ label: `Story ${story.id}`, run: () => navigate('stories', { story: story.id }) }));
  const chatItems = (appState.sessionsSummary?.sessions ?? []).map(session => ({ label: `Chat ${session.name || session.cwd}`, run: () => showChat(session.pid) }));
  const runItems = appState.stories
    .filter(story => !story.isDone && !hasLiveSession(story))
    .map(story => ({ label: `Run a story: ${story.id}`, run: () => runStory(story) }));
  const newChatItem = {
    label: 'New chat',
    run: async () => {
      navigate('agents');
      await startNewChat();
    },
  };
  return [...routeItems, ...storyItems, ...chatItems, newChatItem, ...runItems];
}

export async function openPalette(): Promise<void> {
  const items = buildItems();
  const chosenItem = await showCustom<PaletteItem | undefined>((dialogElement, finish) => {
    const filterElement = document.createElement('input');
    filterElement.type = 'text';
    filterElement.className = 'palette-filter';
    filterElement.placeholder = 'Type to filter';
    const listElement = createElement('ul', 'palette-list');
    let matches = items;
    let activeIndex = 0;

    function renderList(): void {
      listElement.replaceChildren(...matches.map((item, itemIndex) => {
        const itemElement = createElement('li', itemIndex === activeIndex ? 'palette-item is-active' : 'palette-item', item.label);
        itemElement.addEventListener('click', () => finish(item));
        return itemElement;
      }));
      listElement.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' });
    }

    filterElement.addEventListener('input', () => {
      const filterText = filterElement.value.trim().toLowerCase();
      matches = items.filter(item => item.label.toLowerCase().includes(filterText));
      activeIndex = 0;
      renderList();
    });
    filterElement.addEventListener('keydown', keyEvent => {
      if (keyEvent.key === 'ArrowDown' || keyEvent.key === 'ArrowUp') {
        keyEvent.preventDefault();
        const delta = keyEvent.key === 'ArrowDown' ? 1 : -1;
        activeIndex = Math.max(0, Math.min(matches.length - 1, activeIndex + delta));
        renderList();
      } else if (keyEvent.key === 'Enter') {
        keyEvent.preventDefault();
        if (matches[activeIndex] !== undefined) {
          finish(matches[activeIndex]);
        }
      }
    });
    dialogElement.append(filterElement, listElement);
    renderList();
  }, undefined);
  if (chosenItem !== undefined) {
    await chosenItem.run();
  }
}
