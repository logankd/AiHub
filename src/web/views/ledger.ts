import type { LedgerData, LedgerList } from '../../server/ledger.ts';
import { fetchJsonIfAvailable } from '../shared/api.ts';
import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import { createSkeleton, createSkeletonClock } from '../shared/skeleton.ts';
import type { View } from '../shared/types.ts';
import { navigate } from '../shell/router.ts';
import { buildLedgerHash, countChips, findItem, groupSections, matches, summarise } from './ledger/filter.ts';
import type { FilterGroup, FilterState } from './ledger/filter.ts';
import { renderFilterRail } from './ledger/filterRail.ts';
import { renderHeader } from './ledger/header.ts';
import { renderRoadmap } from './ledger/roadmap.ts';
import { renderSections } from './ledger/rows.ts';
import './ledger/ledger.css';

type LedgerTab = LedgerList | 'roadmap';

interface SetViewOptions {
  flag?: string;
  keepFilters?: boolean;
  itemId?: string;
}

const tabs: { tab: LedgerTab; label: string }[] = [
  { tab: 'outstanding', label: 'Outstanding' },
  { tab: 'done', label: 'Done' },
  { tab: 'roadmap', label: 'Roadmap' },
];
const restartText = 'This AiHub was started before the feature ledger; restart it to load the lists';
const settingsHint = 'Set hub.ledgerFolder under Settings, Hub';
const filterState: FilterState = { list: 'outstanding', query: '', cats: new Set(), tags: new Set(), sizes: new Set(), flags: new Set() };
const openKeys = new Set<string>();
const tabElements = new Map<LedgerTab, HTMLElement>();
const tabCountElements = new Map<LedgerTab, HTMLElement>();
let data: LedgerData | undefined;
let currentTab: LedgerTab = 'outstanding';
let requestCounter = 0;
const skeletonClock = createSkeletonClock('ledger');
let rowsByKey = new Map<string, HTMLDetailsElement>();
let noticeElement: HTMLElement;
let contentElement: HTMLElement;
let headerElement: HTMLElement;
let searchElement: HTMLInputElement;
let layoutElement: HTMLElement;
let railElement: HTMLElement;
let listElement: HTMLElement;
let roadmapElement: HTMLElement;

function clearFilters(): void {
  filterState.cats.clear();
  filterState.tags.clear();
  filterState.sizes.clear();
  filterState.flags.clear();
}

function renderNotice(ledgerData: LedgerData | undefined): void {
  if (ledgerData === undefined) {
    noticeElement.replaceChildren(createEmptyState({ title: 'Feature ledger is not available', text: restartText }));
    return;
  }

  const missingFiles = ledgerData.files.filter(file => !file.isPresent);
  if (missingFiles.length === 0) {
    noticeElement.replaceChildren();
    return;
  }

  const missingText = missingFiles.map(file => (file.path === '' ? file.name : file.path)).join('; ');
  noticeElement.replaceChildren(createEmptyState({
    title: 'Some feature lists were not found',
    text: `Not found: ${missingText}. ${settingsHint}.`,
    fixLabel: 'Open Settings',
    onFix: () => navigate('settings'),
  }));
}

function render(): void {
  renderNotice(data);
  contentElement.hidden = data === undefined;
  if (data === undefined) {
    return;
  }

  const summary = summarise(data.items, data.categoryNames);
  renderHeader(headerElement, data, summary, {
    onRefresh: () => void load(undefined),
    onShowList: list => setView(list, 'navigate'),
    onShowFlag: (list, flag) => setView(list, 'navigate', { flag }),
  });
  tabCountElements.get('outstanding')!.textContent = String(summary.outstandingCount);
  tabCountElements.get('done')!.textContent = String(summary.doneCount);
  for (const [tab, tabElement] of tabElements) {
    tabElement.setAttribute('aria-selected', String(tab === currentTab));
  }

  layoutElement.hidden = currentTab === 'roadmap';
  roadmapElement.hidden = currentTab !== 'roadmap';
  if (currentTab === 'roadmap') {
    renderRoadmap(roadmapElement, data);
    return;
  }

  const pool = data.items.filter(item => item.list === filterState.list);
  renderFilterRail(railElement, countChips(pool, filterState.list, data.categoryNames), filterState, {
    onToggle: toggleChip,
    onCategory: category => {
      filterState.cats.clear();
      filterState.cats.add(category);
      render();
    },
    onClear: () => {
      filterState.query = '';
      searchElement.value = '';
      clearFilters();
      render();
    },
  });
  const rendered = renderSections(groupSections(data.items, data.sectionOrder[filterState.list], filterState), filterState.list, data, openKeys);
  rowsByKey = rendered.rowsByKey;
  listElement.replaceChildren(rendered.element);
}

function toggleChip(group: FilterGroup, value: string): void {
  const chipValues = filterState[group];
  if (chipValues.has(value)) {
    chipValues.delete(value);
  } else {
    chipValues.add(value);
  }

  render();
}

function setView(nextTab: LedgerTab, mode: 'navigate' | 'replace', options: SetViewOptions = {}): void {
  currentTab = nextTab;
  if (options.keepFilters !== true) {
    clearFilters();
  }

  if (options.flag !== undefined) {
    filterState.flags.add(options.flag);
  }

  if (nextTab !== 'roadmap') {
    filterState.list = nextTab;
  }

  const params: Record<string, string> = options.itemId === undefined ? { view: nextTab } : { view: nextTab, item: options.itemId };
  const hash = buildLedgerHash(params);
  if (mode === 'replace') {
    if (location.hash !== hash) {
      history.replaceState(null, '', hash);
    }

    render();
    return;
  }

  if (location.hash === hash) {
    render();
    return;
  }

  navigate('ledger', params);
}

function focusItem(itemId: string, ledgerData: LedgerData): void {
  const target = findItem(ledgerData.items, itemId, currentTab === 'roadmap' ? 'outstanding' : currentTab);
  if (target === undefined) {
    return;
  }

  if (currentTab !== target.list) {
    setView(target.list, 'replace', { itemId });
  }

  if (!matches(target, filterState)) {
    filterState.query = '';
    searchElement.value = '';
    clearFilters();
    render();
  }

  const rowElement = rowsByKey.get(target.key)!;
  rowElement.open = true;
  rowElement.scrollIntoView({ block: 'center' });
  rowElement.classList.remove('is-flash');
  void rowElement.offsetWidth;
  rowElement.classList.add('is-flash');
}

function openRef(list: LedgerList, itemId: string): void {
  const params = { view: list, item: itemId };
  if (location.hash === buildLedgerHash(params)) {
    focusItem(itemId, data!);
    return;
  }

  navigate('ledger', params);
}

async function load(itemId: string | undefined): Promise<void> {
  requestCounter += 1;
  const requestId = requestCounter;
  let pendingItemId = itemId;
  if (data !== undefined) {
    render();
    if (pendingItemId !== undefined) {
      focusItem(pendingItemId, data);
      pendingItemId = undefined;
    }
  }

  const fetchedData = await fetchJsonIfAvailable<LedgerData>('/api/ledger');
  if (requestId !== requestCounter) {
    return;
  }

  if (fetchedData !== undefined || data === undefined) {
    data = fetchedData;
  }

  render();
  skeletonClock.clear();

  if (pendingItemId !== undefined && data !== undefined) {
    focusItem(pendingItemId, data);
  }
}

function createTabBar(): HTMLElement {
  const tabBarElement = createElement('div', 'ledger-tabbar');
  const tablistElement = createElement('div', 'ledger-tablist');
  tablistElement.setAttribute('role', 'tablist');
  for (const { tab, label } of tabs) {
    const tabElement = createElement('button', 'ledger-tab', label);
    tabElement.setAttribute('type', 'button');
    tabElement.setAttribute('role', 'tab');
    tabElement.addEventListener('click', () => setView(tab, 'navigate'));
    if (tab !== 'roadmap') {
      const countElement = createElement('span', 'ledger-tab-count');
      tabElement.append(countElement);
      tabCountElements.set(tab, countElement);
    }

    tabElements.set(tab, tabElement);
    tablistElement.append(tabElement);
  }

  searchElement = document.createElement('input');
  searchElement.className = 'ledger-search';
  searchElement.type = 'search';
  searchElement.placeholder = 'Search ids, text, sources...';
  searchElement.setAttribute('aria-label', 'Search the feature lists');
  searchElement.addEventListener('input', () => {
    filterState.query = searchElement.value.trim().toLowerCase();
    if (currentTab === 'roadmap') {
      setView('outstanding', 'replace', { keepFilters: true });
      return;
    }

    render();
  });
  tabBarElement.append(tablistElement, searchElement);
  return tabBarElement;
}

export const ledgerView: View = {
  route: 'ledger',
  mount(sectionElement) {
    noticeElement = createElement('div', 'ledger-notice');
    contentElement = createElement('div', 'ledger-content');
    headerElement = createElement('header', 'ledger-header');
    layoutElement = createElement('div', 'ledger-layout');
    railElement = createElement('aside', 'ledger-rail');
    listElement = createElement('main', 'ledger-list');
    roadmapElement = createElement('section', 'ledger-roadmap');
    roadmapElement.addEventListener('click', event => {
      const linkElement = (event.target as Element).closest<HTMLAnchorElement>('a.ledger-roadmap-chip');
      if (linkElement === null) {
        return;
      }

      event.preventDefault();
      openRef('outstanding', linkElement.textContent!);
    });
    listElement.addEventListener('click', event => {
      const linkElement = (event.target as Element).closest<HTMLAnchorElement>('a.ledger-ref');
      if (linkElement === null) {
        return;
      }

      event.preventDefault();
      openRef(linkElement.dataset.list as LedgerList, linkElement.dataset.id!);
    });
    layoutElement.append(railElement, listElement);
    contentElement.append(headerElement, createTabBar(), layoutElement, roadmapElement);
    contentElement.hidden = true;
    noticeElement.append(createSkeleton(6, 'feature ledger'));
    sectionElement.append(noticeElement, contentElement);
  },
  show(params) {
    skeletonClock.start();
    const requestedTab = tabs.find(candidate => candidate.tab === params.view)?.tab;
    if (requestedTab !== undefined && requestedTab !== currentTab) {
      currentTab = requestedTab;
      clearFilters();
      if (requestedTab !== 'roadmap') {
        filterState.list = requestedTab;
      }
    }

    void load(params.item);
  },
  hide() {},
};
