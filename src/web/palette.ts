import { postJson, readErrorMessage } from './shared/api.ts';
import { appState } from './shared/appState.ts';
import { showAlert, showConfirm, showCustom } from './shared/dialog.ts';
import { createElement } from './shared/dom.ts';
import type { StoryState } from './shared/types.ts';
import { createLatestOnly, fetchSearch, filterCommands, markUnscopedRows, parsePaletteQuery, resolveLink, toSearchRows } from './search.ts';
import type { PaletteQuery, SearchRow } from './search.ts';
import { openKeyHelp } from './keyHelp.ts';
import { railLabels } from './shell/rail.ts';
import { navigate, routes } from './shell/router.ts';
import { showChat } from './views/agents/actions.ts';
import { startNewChat } from './views/agents/newChat.ts';

interface PaletteItem {
  label: string;
  heading?: string;
  detail?: string;
  shortcut?: string;
  isStory?: boolean;
  run(): Promise<void> | void;
}

const searchDebounceMilliseconds = 200;
const minimumSearchLength = 2;
const listboxId = 'palette-listbox';
const optionIdPrefix = 'palette-option-';
const headingIdPrefix = 'palette-heading-';
const shortcutKeys = { keyHelp: '?', search: 'Enter' };
const scopeLabels: Record<string, string> = { mail: 'Mail', slack: 'Slack', stories: 'Stories', commands: 'Commands' };
const hintTexts: Record<string, string> = {
  '>': 'Commands: type after > to filter the commands below',
  '#': 'Stories: type after # to search story files, or pick a story below',
  '@mail': 'Mail: type your words after @mail to search mail only',
  '@slack': 'Slack: type your words after @slack to search Slack only',
};

function readHintText(paletteQuery: PaletteQuery): string | undefined {
  return paletteQuery.prefix !== '' && paletteQuery.text === '' ? hintTexts[paletteQuery.prefix] : undefined;
}

function buildCommandMatches(items: PaletteItem[], paletteQuery: PaletteQuery): PaletteItem[] {
  if (paletteQuery.scope === 'mail' || paletteQuery.scope === 'slack') {
    return [];
  }

  const candidates = paletteQuery.scope === 'stories' ? items.filter(item => item.isStory === true) : items;
  return filterCommands(candidates, paletteQuery.text);
}

function toSearchItem(row: SearchRow): PaletteItem {
  return {
    label: row.label,
    heading: row.heading,
    detail: row.detail,
    shortcut: shortcutKeys.search,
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
  const routeItems = routes.map(route => ({ label: `Go to ${railLabels[route]}`, run: () => navigate(route) }));
  const storyItems = appState.stories.map(story => ({ label: `Story ${story.id}`, isStory: true, run: () => navigate('stories', { story: story.id }) }));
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
  const keyHelpItem = { label: 'Show the list of keys', shortcut: shortcutKeys.keyHelp, run: () => openKeyHelp() };
  return [...routeItems, ...storyItems, ...chatItems, newChatItem, keyHelpItem, ...runItems];
}

export async function openPalette(): Promise<void> {
  const items = buildItems();
  const latestSearch = createLatestOnly();
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  const chosenItem = await showCustom<PaletteItem | undefined>((dialogElement, finish) => {
    const filterElement = document.createElement('input');
    filterElement.type = 'text';
    filterElement.className = 'palette-filter';
    filterElement.placeholder = 'Type to filter or search (Ctrl+K opens this, Ctrl+Shift+K from the terminal)';
    filterElement.setAttribute('role', 'combobox');
    filterElement.setAttribute('aria-expanded', 'true');
    filterElement.setAttribute('aria-controls', listboxId);
    filterElement.setAttribute('aria-autocomplete', 'list');
    const listElement = createElement('ul', 'palette-list');
    listElement.id = listboxId;
    listElement.setAttribute('role', 'listbox');
    listElement.setAttribute('aria-label', 'Commands and search results');
    const hintElement = createElement('div', 'palette-hint');
    hintElement.setAttribute('role', 'note');
    hintElement.hidden = true;
    let commandMatches = items;
    let searchItems: PaletteItem[] = [];
    let matches = items;
    let activeIndex = 0;
    let paletteQuery = parsePaletteQuery('');

    function renderList(): void {
      const listChildren: HTMLElement[] = [];
      let pendingHeadingId: string | undefined;
      matches.forEach((item, itemIndex) => {
        if (item.heading !== undefined) {
          pendingHeadingId = `${headingIdPrefix}${itemIndex}`;
          const headingElement = createElement('li', 'palette-heading');
          headingElement.setAttribute('role', 'presentation');
          const headingLabel = createElement('span', 'palette-heading-label', item.heading);
          headingLabel.id = pendingHeadingId;
          headingLabel.setAttribute('aria-hidden', 'true');
          headingElement.append(headingLabel);
          listChildren.push(headingElement);
        }

        const isActive = itemIndex === activeIndex;
        const itemElement = createElement('li', isActive ? 'palette-item is-active' : 'palette-item', item.label);
        itemElement.id = `${optionIdPrefix}${itemIndex}`;
        itemElement.setAttribute('role', 'option');
        itemElement.setAttribute('aria-selected', String(isActive));
        if (pendingHeadingId !== undefined) {
          itemElement.setAttribute('aria-describedby', pendingHeadingId);
          pendingHeadingId = undefined;
        }

        if (paletteQuery.scope !== 'all') {
          itemElement.append(createElement('span', 'palette-chip', scopeLabels[paletteQuery.scope] ?? paletteQuery.scope));
        }

        if (item.shortcut !== undefined) {
          itemElement.append(createElement('kbd', 'palette-shortcut', item.shortcut));
        }

        if (item.detail !== undefined && item.detail !== '') {
          itemElement.append(createElement('span', 'palette-detail', item.detail));
        }

        itemElement.addEventListener('click', () => finish(item));
        listChildren.push(itemElement);
      });
      listElement.replaceChildren(...listChildren);
      if (matches.length > 0) {
        filterElement.setAttribute('aria-activedescendant', `${optionIdPrefix}${activeIndex}`);
      } else {
        filterElement.removeAttribute('aria-activedescendant');
      }

      listElement.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' });
    }

    function logQuery(isScopeEchoed: boolean): void {
      console.debug('AiHub palette: query', {
        prefix: paletteQuery.prefix,
        scope: paletteQuery.scope,
        length: paletteQuery.text.length,
        commandCount: commandMatches.length,
        searchCount: searchItems.length,
        isScopeEchoed,
      });
    }

    async function runSearch(queryText: string, scope: string | undefined, token: number): Promise<void> {
      const response = await fetchSearch(queryText, scope);
      if (!latestSearch.isLatest(token)) {
        return;
      }

      const isScopeEchoed = scope === undefined || response?.scope === scope;
      const rows = toSearchRows(response);
      searchItems = (isScopeEchoed ? rows : markUnscopedRows(rows)).map(toSearchItem);
      matches = [...commandMatches, ...searchItems];
      activeIndex = Math.max(0, Math.min(matches.length - 1, activeIndex));
      renderList();
      logQuery(isScopeEchoed);
    }

    filterElement.addEventListener('input', () => {
      const token = latestSearch.next();
      clearTimeout(debounceTimer);
      searchItems = [];
      paletteQuery = parsePaletteQuery(filterElement.value);
      commandMatches = buildCommandMatches(items, paletteQuery);
      matches = commandMatches;
      activeIndex = 0;
      const hintText = readHintText(paletteQuery);
      hintElement.textContent = hintText ?? '';
      hintElement.hidden = hintText === undefined;
      renderList();
      logQuery(paletteQuery.scope !== 'all');
      const searchScope = paletteQuery.scope === 'all' ? undefined : paletteQuery.scope;
      if (paletteQuery.scope !== 'commands' && paletteQuery.text.length >= minimumSearchLength) {
        debounceTimer = setTimeout(() => void runSearch(paletteQuery.text, searchScope, token), searchDebounceMilliseconds);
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
    dialogElement.append(filterElement, hintElement, listElement);
    renderList();
  }, undefined);
  clearTimeout(debounceTimer);
  latestSearch.next();
  if (chosenItem !== undefined) {
    await chosenItem.run();
  }
}
