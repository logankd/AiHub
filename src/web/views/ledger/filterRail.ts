import { createElement } from '../../shared/dom.ts';
import { sizeOrder } from './filter.ts';
import type { ChipCount, ChipCounts, FilterGroup, FilterState } from './filter.ts';

export interface FilterRailHandlers {
  onToggle(group: FilterGroup, value: string): void;
  onCategory(category: string): void;
  onClear(): void;
}

function createChipGroup(title: string, group: FilterGroup, chips: ChipCount[], state: FilterState, handlers: FilterRailHandlers): HTMLElement | undefined {
  if (chips.length === 0) {
    return undefined;
  }

  const groupElement = createElement('div', 'ledger-filter-group');
  const chipsElement = createElement('div', 'ledger-chips');
  for (const chip of chips) {
    const chipElement = createElement('button', 'ledger-chip', chip.label);
    chipElement.setAttribute('type', 'button');
    chipElement.setAttribute('aria-pressed', String(state[group].has(chip.value)));
    chipElement.append(createElement('span', 'ledger-chip-count', String(chip.count)));
    chipElement.addEventListener('click', () => handlers.onToggle(group, chip.value));
    chipsElement.append(chipElement);
  }

  groupElement.append(createElement('h4', 'ledger-filter-title', title), chipsElement);
  return groupElement;
}

function createBars(counts: ChipCounts, handlers: FilterRailHandlers): HTMLElement {
  const groupElement = createElement('div', 'ledger-filter-group');
  const barsElement = createElement('div', 'ledger-bars');
  for (const bar of counts.bars) {
    const rowElement = createElement('button', 'ledger-bar-row');
    rowElement.setAttribute('type', 'button');
    rowElement.title = bar.name;
    const trackElement = createElement('span', 'ledger-bar');
    for (const size of sizeOrder) {
      const sizeCount = bar.sizeCounts[size];
      if (sizeCount > 0) {
        const segmentElement = createElement('i', `ledger-bar-segment is-${size}`);
        segmentElement.style.width = `${(sizeCount / counts.largestBarTotal) * 100}%`;
        segmentElement.title = `${sizeCount} ${size}`;
        trackElement.append(segmentElement);
      }
    }

    rowElement.append(createElement('span', 'ledger-bar-id', bar.category), trackElement, createElement('span', 'ledger-bar-count', String(bar.total)));
    rowElement.addEventListener('click', () => handlers.onCategory(bar.category));
    barsElement.append(rowElement);
  }

  const legendElement = createElement('div', 'ledger-legend');
  for (const size of sizeOrder) {
    legendElement.append(createElement('span', `ledger-legend-item is-${size}`, size));
  }

  groupElement.append(createElement('h4', 'ledger-filter-title', 'Outstanding by area and size'), barsElement, legendElement);
  return groupElement;
}

export function renderFilterRail(railElement: HTMLElement, counts: ChipCounts, state: FilterState, handlers: FilterRailHandlers): void {
  const clearButton = createElement('button', 'ledger-clear', 'Clear filters');
  clearButton.setAttribute('type', 'button');
  clearButton.addEventListener('click', handlers.onClear);
  const groupElements = [
    state.list === 'outstanding' ? createBars(counts, handlers) : undefined,
    createChipGroup('Status', 'flags', counts.flags, state, handlers),
    createChipGroup('Area', 'cats', counts.cats, state, handlers),
    createChipGroup('Tag', 'tags', counts.tags, state, handlers),
    createChipGroup('Size', 'sizes', counts.sizes, state, handlers),
  ].filter(groupElement => groupElement !== undefined);
  railElement.replaceChildren(...groupElements, clearButton);
}
