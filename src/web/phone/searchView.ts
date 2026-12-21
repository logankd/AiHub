import { toSearchRows } from '../search.ts';
import type { SearchResponse } from '../search.ts';
import { fetchJsonIfAvailable } from '../shared/api.ts';
import { createElement } from '../shared/dom.ts';
import type { View } from '../shared/types.ts';

const searchDelayMilliseconds = 300;
let inputElement: HTMLInputElement | undefined;
let resultsElement: HTMLElement | undefined;
let searchTimer: number | undefined;
let searchCounter = 0;

async function runSearch(queryText: string): Promise<void> {
  searchCounter += 1;
  const thisSearch = searchCounter;
  if (queryText === '') {
    resultsElement?.replaceChildren();
    return;
  }

  const response = await fetchJsonIfAvailable<SearchResponse>(`/api/hub/search?q=${encodeURIComponent(queryText)}`);
  if (thisSearch !== searchCounter) {
    return;
  }

  if (response === undefined) {
    resultsElement?.replaceChildren(createElement('p', 'phone-search-note', 'Search is not available right now.'));
    return;
  }

  const rows = toSearchRows(response);
  if (rows.length === 0) {
    resultsElement?.replaceChildren(createElement('p', 'phone-search-note', 'No results.'));
    return;
  }

  const elements: HTMLElement[] = [];
  for (const row of rows) {
    if (row.heading !== undefined) {
      elements.push(createElement('div', 'phone-search-heading', row.heading));
    }

    const rowElement = createElement('div', 'phone-search-row');
    rowElement.append(createElement('div', 'phone-search-label', row.label), createElement('div', 'phone-search-detail', row.detail));
    elements.push(rowElement);
  }

  resultsElement?.replaceChildren(...elements);
}

export const phoneSearchView: View = {
  route: 'search',
  mount(sectionElement) {
    inputElement = document.createElement('input');
    inputElement.type = 'search';
    inputElement.className = 'phone-search-input';
    inputElement.placeholder = 'Search mail, Slack and stories';
    inputElement.setAttribute('aria-label', 'Search');
    inputElement.autocomplete = 'off';
    inputElement.addEventListener('input', () => {
      window.clearTimeout(searchTimer);
      const queryText = inputElement?.value.trim() ?? '';
      searchTimer = window.setTimeout(() => void runSearch(queryText), searchDelayMilliseconds);
    });
    resultsElement = createElement('div', 'phone-search-results');
    sectionElement.append(createElement('h1', 'phone-heading', 'Search'), inputElement, resultsElement);
  },
  show() {
    return;
  },
  hide() {
    window.clearTimeout(searchTimer);
  },
};
