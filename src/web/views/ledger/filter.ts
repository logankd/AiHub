import type { LedgerItem, LedgerList } from '../../../server/ledger.ts';

type ItemStatus = 'ready' | 'blocked' | 'owed' | 'done' | 'dropped' | 'folded' | 'split';
export type FilterGroup = 'flags' | 'cats' | 'tags' | 'sizes';

export interface FilterState {
  list: LedgerList;
  query: string;
  cats: Set<string>;
  tags: Set<string>;
  sizes: Set<string>;
  flags: Set<string>;
}

export interface SectionGroup {
  title: string;
  items: LedgerItem[];
}

export interface ChipCount {
  value: string;
  label: string;
  count: number;
}

interface CategoryBar {
  category: string;
  name: string;
  total: number;
  sizeCounts: Record<string, number>;
}

export interface ChipCounts {
  flags: ChipCount[];
  cats: ChipCount[];
  tags: ChipCount[];
  sizes: ChipCount[];
  bars: CategoryBar[];
  largestBarTotal: number;
}

export interface LedgerSummary {
  outstandingCount: number;
  readyCount: number;
  blockedCount: number;
  pickCount: number;
  doneCount: number;
  owedCount: number;
  outstandingSizeCounts: Record<string, number>;
  largestCategory: { name: string; count: number } | undefined;
  earliestDoneDate: string;
  notBuiltCount: number;
}

export const sizeOrder = ['XS', 'S', 'M', 'L'];

export const sizeWords: Record<string, string> = {
  XS: 'very small',
  S: 'under an hour',
  M: 'a slice',
  L: 'its own story',
};

const flagTests: Record<string, (item: LedgerItem, status: ItemStatus) => boolean> = {
  ready: (_item, status) => status === 'ready',
  blocked: (_item, status) => status === 'blocked',
  pick: item => item.pick !== '',
  discuss: item => item.discuss,
  owed: item => item.liveOwed,
  uncommitted: item => item.uncommitted,
  notdone: item => item.kind !== 'done',
};

const outstandingFlagLabels: [string, string][] = [
  ['ready', 'ready to start'],
  ['blocked', 'blocked'],
  ['pick', 'top pick'],
  ['discuss', 'to discuss first'],
];

const doneFlagLabels: [string, string][] = [
  ['owed', 'live check owed'],
  ['uncommitted', 'left uncommitted'],
  ['notdone', 'dropped, folded or split'],
];

export function buildLedgerHash(params: Record<string, string>): string {
  return `#/ledger?${new URLSearchParams(params).toString()}`;
}

export function statusOf(item: LedgerItem): ItemStatus {
  if (item.list === 'done') {
    if (item.kind === 'dropped' || item.kind === 'folded' || item.kind === 'split') {
      return item.kind;
    }

    return item.liveOwed ? 'owed' : 'done';
  }

  return item.blockedBy.length > 0 ? 'blocked' : 'ready';
}

export function matches(item: LedgerItem, state: FilterState): boolean {
  if (item.list !== state.list) {
    return false;
  }

  if (state.cats.size > 0 && !state.cats.has(item.category)) {
    return false;
  }

  if (state.tags.size > 0 && ![...state.tags].some(tag => item.tag.includes(tag))) {
    return false;
  }

  if (state.sizes.size > 0 && !state.sizes.has(item.size)) {
    return false;
  }

  const status = statusOf(item);
  for (const flag of state.flags) {
    if (!flagTests[flag](item, status)) {
      return false;
    }
  }

  if (state.query !== '') {
    const haystack = `${item.id} ${item.text} ${item.source} ${item.section}`.toLowerCase();
    return state.query.split(/\s+/).every(word => haystack.includes(word));
  }

  return true;
}

function countWhere(pool: LedgerItem[], test: (item: LedgerItem) => boolean): number {
  return pool.filter(test).length;
}

export function countChips(pool: LedgerItem[], list: LedgerList, categoryNames: Record<string, string>): ChipCounts {
  const flagLabels = list === 'outstanding' ? outstandingFlagLabels : doneFlagLabels;
  const flags = flagLabels.map(([flag, label]) => ({
    value: flag,
    label,
    count: countWhere(pool, item => flagTests[flag](item, statusOf(item))),
  }));
  const bars = Object.keys(categoryNames)
    .map(category => {
      const sizeCounts: Record<string, number> = {};
      for (const size of sizeOrder) {
        sizeCounts[size] = countWhere(pool, item => item.category === category && item.size === size);
      }

      return { category, name: categoryNames[category], total: countWhere(pool, item => item.category === category), sizeCounts };
    })
    .filter(bar => bar.total > 0);
  const cats = bars.map(bar => ({ value: bar.category, label: `${bar.category} · ${bar.name}`, count: bar.total }));
  const tags = [
    { value: 'P', label: 'performance', count: countWhere(pool, item => item.tag.includes('P')) },
    { value: 'E', label: 'effectiveness', count: countWhere(pool, item => item.tag.includes('E')) },
  ];
  const sizes = sizeOrder
    .map(size => ({ value: size, label: `${size} · ${sizeWords[size]}`, count: countWhere(pool, item => item.size === size) }))
    .filter(chip => chip.count > 0);
  return { flags, cats, tags, sizes, bars, largestBarTotal: Math.max(0, ...bars.map(bar => bar.total)) };
}

export function groupSections(items: LedgerItem[], sectionOrder: string[], state: FilterState): SectionGroup[] {
  const itemsBySection = new Map<string, LedgerItem[]>();
  for (const item of items.filter(candidate => matches(candidate, state))) {
    const sectionItems = itemsBySection.get(item.section) ?? [];
    sectionItems.push(item);
    itemsBySection.set(item.section, sectionItems);
  }

  const titles = state.list === 'done' ? [...sectionOrder].reverse() : sectionOrder;
  return titles
    .filter(title => itemsBySection.has(title))
    .map(title => {
      const sectionItems = itemsBySection.get(title)!;
      if (state.list === 'outstanding') {
        sectionItems.sort((leftItem, rightItem) => Number(statusOf(leftItem) !== 'ready') - Number(statusOf(rightItem) !== 'ready'));
      }

      return { title, items: sectionItems };
    });
}

export interface ReadyLaneGroup {
  size: string;
  items: LedgerItem[];
}

export function groupReadyLane(items: LedgerItem[]): ReadyLaneGroup[] {
  const readyItems = items.filter(item => item.list === 'outstanding' && statusOf(item) === 'ready');
  const knownGroups = sizeOrder.map(size => ({ size, items: readyItems.filter(item => item.size === size) }));
  const unsizedItems = readyItems.filter(item => !sizeOrder.includes(item.size));
  return [...knownGroups, { size: '', items: unsizedItems }].filter(group => group.items.length > 0);
}

export function findItem(items: LedgerItem[], id: string, preferList: LedgerList): LedgerItem | undefined {
  return items.find(item => item.id === id && item.list === preferList) ?? items.find(item => item.id === id);
}

export function summarise(items: LedgerItem[], categoryNames: Record<string, string>): LedgerSummary {
  const outstanding = items.filter(item => item.list === 'outstanding');
  const done = items.filter(item => item.list === 'done');
  const outstandingSizeCounts: Record<string, number> = {};
  for (const size of sizeOrder) {
    outstandingSizeCounts[size] = countWhere(outstanding, item => item.size === size);
  }

  const categoryCounts = new Map<string, number>();
  for (const item of outstanding) {
    categoryCounts.set(item.category, (categoryCounts.get(item.category) ?? 0) + 1);
  }

  const largestEntry = [...categoryCounts.entries()].sort((leftEntry, rightEntry) => rightEntry[1] - leftEntry[1])[0];
  const doneDates = done.map(item => item.date).filter(date => date !== '').sort();
  return {
    outstandingCount: outstanding.length,
    readyCount: countWhere(outstanding, item => statusOf(item) === 'ready'),
    blockedCount: countWhere(outstanding, item => statusOf(item) === 'blocked'),
    pickCount: countWhere(outstanding, item => item.pick !== ''),
    doneCount: done.length,
    owedCount: countWhere(items, item => item.liveOwed),
    outstandingSizeCounts,
    largestCategory: largestEntry === undefined ? undefined : { name: categoryNames[largestEntry[0]] ?? 'Other', count: largestEntry[1] },
    earliestDoneDate: doneDates[0] ?? '',
    notBuiltCount: countWhere(done, item => item.kind !== 'done'),
  };
}
