import { postJson, readErrorMessage } from './shared/api.ts';
import { appState } from './shared/appState.ts';
import { showAlert, showConfirm, showCustom } from './shared/dialog.ts';
import { createElement } from './shared/dom.ts';
import type { StoryState } from './shared/types.ts';
import { createLatestOnly, fetchSearch, filterCommands, resolveLink, toSearchRows } from './search.ts';
import type { SearchRow } from './search.ts';
import { navigate, routes } from './shell/router.ts';
import { showChat } from './views/agents/actions.ts';
import { startNewChat } from './views/agents/newChat.ts';

interface PaletteItem {
  label: string;
  heading?: string;
  detail?: string;
  run(): Promise<void> | void;
}

const searchDebounceMilliseconds = 200;
const minimumSearchLength = 2;

function toSearchItem(row: SearchRow): PaletteItem {
  return {
    label: row.label,
    heading: row.heading,
    detail: row.detail,
    run: () => {
      const target = resolveLink(row.link);
      if (target?.kind === 'route') {
        location.hash = target.hash;
      } else if (target?.kind === 'external') {
        window.open(target.url, '_blank', 'noopener');
      }
    },
  };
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
  const latestSearch = createLatestOnly();
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  const chosenItem = await showCustom<PaletteItem | undefined>((dialogElement, finish) => {
    const filterElement = document.createElement('input');
    filterElement.type = 'text';
    filterElement.className = 'palette-filter';
    filterElement.placeholder = 'Type to filter or search';
    const listElement = createElement('ul', 'palette-list');
    let commandMatches = items;
    let searchItems: PaletteItem[] = [];
    let matches = items;
    let activeIndex = 0;

    function renderList(): void {
      const listChildren: HTMLElement[] = [];
      matches.forEach((item, itemIndex) => {
        if (item.heading !== undefined) {
          listChildren.push(createElement('li', 'palette-heading', item.heading));
        }

        const itemElement = createElement('li', itemIndex === activeIndex ? 'palette-item is-active' : 'palette-item', item.label);
        if (item.detail !== undefined && item.detail !== '') {
          itemElement.append(createElement('span', 'palette-detail', item.detail));
        }

        itemElement.addEventListener('click', () => finish(item));
        listChildren.push(itemElement);
      });
      listElement.replaceChildren(...listChildren);
      listElement.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' });
    }

    async function runSearch(queryText: string, token: number): Promise<void> {
      const response = await fetchSearch(queryText);
      if (!latestSearch.isLatest(token)) {
        return;
      }

      searchItems = toSearchRows(response).map(toSearchItem);
      matches = [...commandMatches, ...searchItems];
      activeIndex = Math.max(0, Math.min(matches.length - 1, activeIndex));
      renderList();
    }

    filterElement.addEventListener('input', () => {
      const token = latestSearch.next();
      clearTimeout(debounceTimer);
      searchItems = [];
      const filterText = filterElement.value.trim();
      commandMatches = filterCommands(items, filterText);
      matches = commandMatches;
      activeIndex = 0;
      renderList();
      if (filterText.length >= minimumSearchLength) {
        debounceTimer = setTimeout(() => void runSearch(filterText, token), searchDebounceMilliseconds);
      }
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
  clearTimeout(debounceTimer);
  latestSearch.next();
  if (chosenItem !== undefined) {
    await chosenItem.run();
  }
}
