import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterCommands, resolveLink, toSearchRows } from '../src/web/search.ts';
import type { SearchResponse } from '../src/web/search.ts';

function buildResult(title: string, link: string): SearchResponse['groups'][number]['results'][number] {
  return { kind: 'item', ref: title, title, snippet: `snippet of ${title}`, link, time: '2026-12-10T08:00:00.000Z' };
}

test('toSearchRows_TwoGroups_HeadingOnFirstRowOfEach', () => {
  const response: SearchResponse = {
    query: 'sample',
    groups: [
      { group: 'Hub items', profile: 'work', results: [buildResult('first', '#/inbox'), buildResult('second', '#/inbox')] },
      { group: 'Story files', profile: null, results: [buildResult('third', '#/stories?story=sample')] },
    ],
  };

  const rows = toSearchRows(response);

  assert.deepEqual(rows.map(row => row.heading), ['Hub items · work', undefined, 'Story files']);
});

test('toSearchRows_MoreThanTwentyResults_KeepsTwenty', () => {
  const results = Array.from({ length: 25 }, (_, resultIndex) => buildResult(`result ${resultIndex}`, '#/inbox'));
  const response: SearchResponse = { query: 'result', groups: [{ group: 'Hub items', profile: null, results }] };

  const rows = toSearchRows(response);

  assert.equal(rows.length, 20);
});

test('toSearchRows_UndefinedResponse_ReturnsNoRows', () => {
  const rows = toSearchRows(undefined);

  assert.deepEqual(rows, []);
});

test('filterCommands_MixedCase_MatchesSubstring', () => {
  const items = [{ label: 'Go to Inbox' }, { label: 'New chat' }];

  const matches = filterCommands(items, ' INBOX ');

  assert.deepEqual(matches, [{ label: 'Go to Inbox' }]);
});

test('resolveLink_HashRoute_ReturnsRoute', () => {
  const resolved = resolveLink('#/slack');

  assert.deepEqual(resolved, { kind: 'route', hash: '#/slack' });
});

test('resolveLink_HttpUrl_ReturnsUndefined', () => {
  const resolved = resolveLink('http://example.test/page');

  assert.equal(resolved, undefined);
});
