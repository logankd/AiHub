import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LedgerItem } from '../src/server/ledger.ts';
import { countChips, findItem, groupReadyLane, groupSections, matches } from '../src/web/views/ledger/filter.ts';
import type { FilterState } from '../src/web/views/ledger/filter.ts';
import { tokenizeInline } from '../src/web/views/ledger/inline.ts';

function createItem(overrides: Partial<LedgerItem>): LedgerItem {
  return {
    key: 'outstanding:A1',
    id: 'A1',
    list: 'outstanding',
    section: 'First section',
    category: 'A',
    categoryName: 'Alpha',
    title: 'Sample title',
    text: 'Sample text',
    tag: 'P',
    size: 'S',
    source: 'sample source',
    date: '',
    needs: [],
    pick: '',
    discuss: false,
    uncommitted: false,
    liveOwed: false,
    kind: 'open',
    blockedBy: [],
    neededBy: [],
    ...overrides,
  };
}

function createState(overrides: Partial<FilterState>): FilterState {
  return { list: 'outstanding', query: '', cats: new Set(), tags: new Set(), sizes: new Set(), flags: new Set(), ...overrides };
}

test('matches_TwoSearchWords_NeedsBoth', () => {
  const item = createItem({ text: 'widget caching layer', source: 'notes' });
  assert.equal(matches(item, createState({ query: 'widget layer' })), true);
  assert.equal(matches(item, createState({ query: 'widget database' })), false);
});

test('matches_TwoSizesAndOneFlag_AnyOfWithinGroupAllAcrossGroups', () => {
  const smallReady = createItem({ id: 'A1', size: 'S' });
  const mediumReady = createItem({ id: 'A2', size: 'M' });
  const largeReady = createItem({ id: 'A3', size: 'L' });
  const smallBlocked = createItem({ id: 'A4', size: 'S', blockedBy: ['A9'] });
  const state = createState({ sizes: new Set(['S', 'M']), flags: new Set(['ready']) });
  assert.equal(matches(smallReady, state), true);
  assert.equal(matches(mediumReady, state), true);
  assert.equal(matches(largeReady, state), false);
  assert.equal(matches(smallBlocked, state), false);
});

test('matches_TagChip_UsesIncludes', () => {
  const bothTags = createItem({ tag: 'PE' });
  const effectOnly = createItem({ tag: 'E' });
  const state = createState({ tags: new Set(['P']) });
  assert.equal(matches(bothTags, state), true);
  assert.equal(matches(effectOnly, state), false);
});

test('groupSections_Outstanding_ReadyBeforeBlocked', () => {
  const items = [
    createItem({ id: 'A1', key: 'outstanding:A1', blockedBy: ['A9'] }),
    createItem({ id: 'A2', key: 'outstanding:A2' }),
    createItem({ id: 'A3', key: 'outstanding:A3', blockedBy: ['A9'] }),
    createItem({ id: 'A4', key: 'outstanding:A4' }),
    createItem({ id: 'B1', key: 'outstanding:B1', section: 'Empty after filter', category: 'B' }),
  ];
  const sections = groupSections(items, ['First section', 'Second section'], createState({ cats: new Set(['A']) }));
  assert.equal(sections.length, 1);
  assert.deepEqual(sections[0].items.map(item => item.id), ['A2', 'A4', 'A1', 'A3']);
});

test('groupSections_Done_NewestSectionFirst', () => {
  const items = [
    createItem({ id: 'A1', key: 'done:A1', list: 'done', section: 'Finished 2026-12-01', kind: 'done' }),
    createItem({ id: 'A2', key: 'done:A2', list: 'done', section: 'Finished 2026-12-09', kind: 'done' }),
  ];
  const sections = groupSections(items, ['Finished 2026-12-01', 'Finished 2026-12-09'], createState({ list: 'done' }));
  assert.deepEqual(sections.map(section => section.title), ['Finished 2026-12-09', 'Finished 2026-12-01']);
});

test('countChips_Pool_CountsPerChip', () => {
  const pool = [
    createItem({ id: 'A1', size: 'S', tag: 'P', pick: 'first pick' }),
    createItem({ id: 'A2', size: 'S', tag: 'PE', blockedBy: ['A9'] }),
    createItem({ id: 'B1', category: 'B', size: 'M', tag: 'E', discuss: true }),
  ];
  const counts = countChips(pool, 'outstanding', { A: 'Alpha', B: 'Beta', C: 'Gamma' });
  const countOf = (chips: { value: string; count: number }[], value: string): number => chips.find(chip => chip.value === value)!.count;
  assert.equal(countOf(counts.flags, 'ready'), 2);
  assert.equal(countOf(counts.flags, 'blocked'), 1);
  assert.equal(countOf(counts.flags, 'pick'), 1);
  assert.equal(countOf(counts.flags, 'discuss'), 1);
  assert.equal(countOf(counts.tags, 'P'), 2);
  assert.equal(countOf(counts.tags, 'E'), 2);
  assert.equal(countOf(counts.sizes, 'S'), 2);
  assert.equal(countOf(counts.cats, 'A'), 2);
  assert.deepEqual(counts.cats.map(chip => chip.value), ['A', 'B']);
  assert.deepEqual(counts.sizes.map(chip => chip.value), ['S', 'M']);
});

test('findItem_IdInBothLists_PrefersGivenList', () => {
  const outstandingItem = createItem({ id: 'A1', key: 'outstanding:A1' });
  const doneItem = createItem({ id: 'A1', key: 'done:A1', list: 'done' });
  const items = [outstandingItem, doneItem];
  assert.equal(findItem(items, 'A1', 'done'), doneItem);
  assert.equal(findItem(items, 'A1', 'outstanding'), outstandingItem);
  assert.equal(findItem([doneItem], 'A1', 'outstanding'), doneItem);
});

test('tokenizeInline_CodeStrongAndRef_SplitsTokens', () => {
  const tokens = tokenizeInline('Run `npm test` then **ship it** after V7.');
  assert.deepEqual(tokens, [
    { kind: 'text', text: 'Run ' },
    { kind: 'code', text: 'npm test' },
    { kind: 'text', text: ' then ' },
    { kind: 'strong', text: 'ship it' },
    { kind: 'text', text: ' after ' },
    { kind: 'ref', text: 'V7' },
    { kind: 'text', text: '.' },
  ]);
});

test('groupReadyLane_MixedSizes_GroupsSmallestFirstAndSkipsBlocked', () => {
  const items = [
    createItem({ id: 'A1', size: 'M' }),
    createItem({ id: 'A2', size: 'XS' }),
    createItem({ id: 'A3', size: 'S', blockedBy: ['A9'] }),
    createItem({ id: 'A4', size: 'M' }),
    createItem({ id: 'A5', size: 'S', list: 'done', kind: 'done' }),
    createItem({ id: 'A6', size: 'S' }),
  ];
  const groups = groupReadyLane(items);
  assert.deepEqual(groups.map(group => group.size), ['XS', 'S', 'M']);
  assert.deepEqual(groups.map(group => group.items.map(item => item.id)), [['A2'], ['A6'], ['A1', 'A4']]);
});
