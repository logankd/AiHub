import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dedupeLinks, normaliseLinkTarget } from '../src/web/shared/linkDedup.ts';

function buildLink(targetId: string, status: string, targetKind = 'pr'): { targetKind: string; targetId: string; status: string } {
  return { targetKind, targetId, status };
}

test('normaliseLinkTarget_SlackWrappedUrl_ReturnsPlainUrl', () => {
  assert.equal(normaliseLinkTarget('<https://Example.com/org/repo/pull/7/|label>'), 'https://example.com/org/repo/pull/7');
});

test('normaliseLinkTarget_ItemId_ReturnsTrimmedText', () => {
  assert.equal(normaliseLinkTarget(' slack:alias|1700000000.123 '), 'slack:alias|1700000000.123');
});

test('normaliseLinkTarget_UrlWithPathCase_KeepsPathCaseAndQuery', () => {
  assert.equal(normaliseLinkTarget('HTTPS://Host.com/Org/Pull/7?x=Y'), 'https://host.com/Org/Pull/7?x=Y');
});

test('dedupeLinks_SamePrInThreeForms_ReturnsOneGroup', () => {
  const groups = dedupeLinks([
    buildLink('https://example.com/o/r/pull/7', 'suggested'),
    buildLink('https://example.com/o/r/pull/7/', 'suggested'),
    buildLink('<https://EXAMPLE.com/o/r/pull/7|PR>', 'suggested'),
  ]);

  assert.equal(groups.length, 1);
  assert.equal(groups[0].duplicates.length, 2);
});

test('dedupeLinks_ConfirmedAmongSuggested_ShowsConfirmed', () => {
  const groups = dedupeLinks([buildLink('https://example.com/pr/1', 'suggested'), buildLink('https://example.com/pr/1/', 'confirmed')]);

  assert.equal(groups[0].link.status, 'confirmed');
});

test('dedupeLinks_RejectedLink_IsLeftOut', () => {
  assert.deepEqual(dedupeLinks([buildLink('https://example.com/pr/1', 'rejected')]), []);
});

test('dedupeLinks_SameIdDifferentKind_KeepsBothGroups', () => {
  assert.equal(dedupeLinks([buildLink('x', 'suggested', 'pr'), buildLink('x', 'suggested', 'branch')]).length, 2);
});
