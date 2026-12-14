import type { LedgerData, LedgerItem, LedgerList } from '../../../server/ledger.ts';
import { createElement } from '../../shared/dom.ts';
import { buildLedgerHash, findItem, sizeWords, statusOf } from './filter.ts';
import type { SectionGroup } from './filter.ts';
import { tokenizeInline } from './inline.ts';

export interface RenderedRows {
  element: HTMLElement;
  rowsByKey: Map<string, HTMLDetailsElement>;
}

const sizeRanks: Record<string, number> = { XS: 1, S: 2, M: 3, L: 4 };

function createRef(id: string, preferList: LedgerList, data: LedgerData): Node {
  const target = findItem(data.items, id, preferList);
  if (target === undefined) {
    return document.createTextNode(id);
  }

  const linkElement = createElement('a', target.list === 'done' ? 'ledger-ref is-done' : 'ledger-ref', id) as HTMLAnchorElement;
  linkElement.href = buildLedgerHash({ view: target.list, item: id });
  linkElement.title = `${target.title} (${target.list})`;
  linkElement.dataset.id = id;
  linkElement.dataset.list = target.list;
  return linkElement;
}

function appendInline(parentElement: HTMLElement, text: string, preferList: LedgerList, data: LedgerData): void {
  for (const token of tokenizeInline(text)) {
    if (token.kind === 'text') {
      parentElement.append(token.text);
    } else if (token.kind === 'code') {
      parentElement.append(createElement('code', 'ledger-code', token.text));
    } else if (token.kind === 'strong') {
      const strongElement = createElement('strong', 'ledger-strong');
      appendInline(strongElement, token.text, preferList, data);
      parentElement.append(strongElement);
    } else {
      parentElement.append(createRef(token.text, preferList, data));
    }
  }
}

function createTagPill(tag: string): HTMLElement | undefined {
  const letters = tag.replace(/[^PE]/g, '');
  if (letters === '') {
    return undefined;
  }

  if (letters.length > 1) {
    return createElement('span', 'ledger-pill is-tag-both', 'perf + effect');
  }

  return createElement('span', `ledger-pill is-tag-${letters.toLowerCase()}`, letters === 'P' ? 'performance' : 'effectiveness');
}

function createSizeMeter(size: string): HTMLElement | undefined {
  const rank = sizeRanks[size];
  if (rank === undefined) {
    return undefined;
  }

  const meterElement = createElement('span', 'ledger-size');
  meterElement.title = `${size}: ${sizeWords[size]}`;
  for (const step of [1, 2, 3, 4]) {
    meterElement.append(createElement('i', step <= rank ? 'ledger-size-step is-on' : 'ledger-size-step'));
  }

  meterElement.append(` ${size}`);
  return meterElement;
}

function createPills(item: LedgerItem): HTMLElement[] {
  const pillElements: HTMLElement[] = [];
  if (item.pick !== '') {
    pillElements.push(createElement('span', 'ledger-pill is-pick', 'top pick'));
  }

  if (item.list === 'outstanding') {
    pillElements.push(item.blockedBy.length > 0
      ? createElement('span', 'ledger-pill is-blocked', `needs ${item.blockedBy.join(', ')}`)
      : createElement('span', 'ledger-pill is-ready', 'ready'));
  }

  if (item.discuss) {
    pillElements.push(createElement('span', 'ledger-pill is-plain', 'discuss first'));
  }

  if (item.liveOwed) {
    pillElements.push(createElement('span', 'ledger-pill is-owed', 'live check owed'));
  }

  if (item.list === 'done' && item.kind !== 'done') {
    pillElements.push(createElement('span', 'ledger-pill is-plain', item.kind));
  }

  const tagPill = createTagPill(item.tag);
  if (tagPill !== undefined) {
    pillElements.push(tagPill);
  }

  const sizeMeter = createSizeMeter(item.size);
  if (sizeMeter !== undefined) {
    pillElements.push(sizeMeter);
  }

  return pillElements;
}

function createFacts(item: LedgerItem, data: LedgerData): HTMLElement {
  const factsElement = createElement('dl', 'ledger-facts');
  const addFact = (label: string, fill: (valueElement: HTMLElement) => void): void => {
    const valueElement = createElement('dd', 'ledger-fact-value');
    fill(valueElement);
    factsElement.append(createElement('dt', 'ledger-fact-label', label), valueElement);
  };
  const addRefList = (valueElement: HTMLElement, ids: string[]): void => {
    ids.forEach((id, index) => {
      if (index > 0) {
        valueElement.append(', ');
      }

      valueElement.append(createRef(id, 'outstanding', data));
    });
  };
  addFact('Area', valueElement => valueElement.append(`${item.category} · ${item.categoryName}`));
  addFact(item.list === 'done' ? 'Finished in' : 'Section', valueElement => appendInline(valueElement, item.section, item.list, data));
  if (item.size !== '') {
    addFact('Size', valueElement => valueElement.append(`${item.size} (${sizeWords[item.size] ?? ''})`));
  }

  if (item.source !== '') {
    addFact('Source', valueElement => appendInline(valueElement, item.source, item.list, data));
  }

  if (item.pick !== '') {
    addFact('Why a top pick', valueElement => appendInline(valueElement, item.pick, item.list, data));
  }

  if (item.needs.length > 0) {
    addFact('Needs', valueElement => addRefList(valueElement, item.needs));
  }

  if (item.neededBy.length > 0) {
    addFact('Unlocks', valueElement => addRefList(valueElement, item.neededBy));
  }

  return factsElement;
}

function createRow(item: LedgerItem, data: LedgerData, openKeys: Set<string>): HTMLDetailsElement {
  const rowElement = createElement('details', `ledger-item is-${statusOf(item)}`) as HTMLDetailsElement;
  rowElement.dataset.key = item.key;
  rowElement.open = openKeys.has(item.key);
  rowElement.addEventListener('toggle', () => {
    if (rowElement.open) {
      openKeys.add(item.key);
    } else {
      openKeys.delete(item.key);
    }
  });
  const summaryElement = createElement('summary', 'ledger-item-summary');
  const titleElement = createElement('span', 'ledger-item-title');
  appendInline(titleElement, item.title, item.list, data);
  const metaElement = createElement('span', 'ledger-item-meta');
  metaElement.append(...createPills(item));
  summaryElement.append(createElement('span', 'ledger-item-id', item.id), titleElement, metaElement);
  const bodyElement = createElement('div', 'ledger-item-body');
  const textElement = createElement('p', 'ledger-item-text');
  appendInline(textElement, item.text, item.list, data);
  bodyElement.append(textElement, createFacts(item, data));
  rowElement.append(summaryElement, bodyElement);
  return rowElement;
}

function createSection(section: SectionGroup, list: LedgerList, data: LedgerData, openKeys: Set<string>, rowsByKey: Map<string, HTMLDetailsElement>): HTMLElement {
  const sectionElement = createElement('section', 'ledger-section');
  const headerElement = createElement('header', 'ledger-section-header');
  const titleElement = createElement('h2', 'ledger-section-title');
  appendInline(titleElement, section.title, list, data);
  headerElement.append(titleElement, createElement('span', 'ledger-section-count', `${section.items.length} ${section.items.length === 1 ? 'row' : 'rows'}`));
  sectionElement.append(headerElement);
  const notes = data.sectionNotes[`${list}:${section.title}`] ?? [];
  if (notes.length > 0) {
    const notesElement = createElement('details', 'ledger-notes');
    notesElement.append(createElement('summary', 'ledger-notes-summary', 'Section notes'));
    for (const note of notes) {
      const noteElement = createElement('p', 'ledger-note');
      appendInline(noteElement, note, list, data);
      notesElement.append(noteElement);
    }

    sectionElement.append(notesElement);
  }

  for (const item of section.items) {
    const rowElement = createRow(item, data, openKeys);
    rowsByKey.set(item.key, rowElement);
    sectionElement.append(rowElement);
  }

  return sectionElement;
}

export function renderSections(sections: SectionGroup[], list: LedgerList, data: LedgerData, openKeys: Set<string>): RenderedRows {
  const element = createElement('div', 'ledger-sections');
  const rowsByKey = new Map<string, HTMLDetailsElement>();
  if (sections.length === 0) {
    element.append(createElement('p', 'ledger-empty', 'No rows match these filters. Clear a filter or change the search.'));
    return { element, rowsByKey };
  }

  element.append(...sections.map(section => createSection(section, list, data, openKeys, rowsByKey)));
  return { element, rowsByKey };
}
