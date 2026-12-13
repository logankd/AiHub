import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HubItemRow } from '../src/server/hubStore.ts';
import { buildNewAsks } from '../src/server/todaySummary.ts';

function buildRow(index: number): HubItemRow {
  return {
    source: 'slack:sample',
    externalId: `sample-${index}`,
    threadId: null,
    title: `Sample ask ${index}`,
    sender: 'Sample Sender',
    time: `2026-12-11T0${index}:00:00.000Z`,
    text: null,
    url: null,
    kind: 'ask',
    summary: null,
    state: 'new',
    profile: null,
    fetchedAt: '2026-12-11T08:00:00.000Z',
    kindOverride: null,
    snoozeUntil: null,
    shownKind: 'ask',
    endAt: null,
    details: null,
  };
}

test('buildNewAsks_SevenAsksInOneSource_ReturnsCountSevenAndFiveNewest', () => {
  const rows = [7, 6, 5, 4, 3, 2, 1].map(buildRow);

  const groups = buildNewAsks({
    countNewAsks: () => [{ source: 'slack:sample', count: 7 }],
    listNewAsks: (_source, limit) => rows.slice(0, limit),
  });

  assert.equal(groups.length, 1);
  assert.equal(groups[0].count, 7);
  assert.deepEqual(groups[0].items.map(item => item.title), ['Sample ask 7', 'Sample ask 6', 'Sample ask 5', 'Sample ask 4', 'Sample ask 3']);
});
