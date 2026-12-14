import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchBranch, matchInvite, matchLinks, matchNotesEvent, matchPrUrl, matchSlackPermalink, matchStoryId } from '../src/server/linkMatch.ts';
import type { LinkMatchContext, LinkMatchItem } from '../src/server/linkMatch.ts';

const mailItem: LinkMatchItem = { source: 'gmail:d2d', externalId: 'sample-thread-1', title: 'Sample subject', time: '2026-12-14T08:00:00.000Z' };

function buildContext(overrides: Partial<LinkMatchContext> = {}): LinkMatchContext {
  return {
    storyIdPattern: /sample-\d+/gi,
    knownStoryIds: ['sample-12-first-story'],
    calendarItems: [],
    referenceTime: new Date('2026-12-14T08:00:00.000Z'),
    findSlackItem: () => undefined,
    ...overrides,
  };
}

test('matchStoryId_KnownIdInText_ReturnsStoryLink', () => {
  const matches = matchStoryId(['Please look at sample-12 today'], buildContext());
  assert.deepEqual(matches, [{ targetKind: 'story', targetId: 'sample-12-first-story', rule: 'storyId' }]);
});

test('matchStoryId_UnknownId_ReturnsNothing', () => {
  assert.deepEqual(matchStoryId(['Please look at sample-99 today'], buildContext()), []);
});

test('matchStoryId_MoreThanFiftyMatches_StopsAtFifty', () => {
  const manyIds = Array.from({ length: 60 }, () => 'sample-12').join(' ');
  assert.equal(matchStoryId([manyIds], buildContext()).length, 50);
});

test('matchPrUrl_ThreeHosts_ReturnsUrlsWithoutQuery', () => {
  const text = [
    'https://github.com/sample-owner/sample-repo/pull/12?diff=split',
    'https://dev.azure.com/sample-org/sample-project/_git/sample-repo/pullrequest/34#discussion',
    'https://sample-org.visualstudio.com/sample-project/_git/sample-repo/pullrequest/56',
  ].join(' ');
  assert.deepEqual(
    matchPrUrl([text]).map(match => match.targetId),
    [
      'https://github.com/sample-owner/sample-repo/pull/12',
      'https://dev.azure.com/sample-org/sample-project/_git/sample-repo/pullrequest/34',
      'https://sample-org.visualstudio.com/sample-project/_git/sample-repo/pullrequest/56',
    ],
  );
});

test('matchBranch_FeatureBranchInText_ReturnsBranchLink', () => {
  assert.deepEqual(matchBranch(['Pushed to feature/1234-sample-change.']), [{ targetKind: 'branch', targetId: 'feature/1234-sample-change', rule: 'branch' }]);
});

test('matchBranch_BranchInsideUrl_ReturnsNothing', () => {
  assert.deepEqual(matchBranch(['https://example.com/sample-repo/tree/feature/1234-sample-change']), []);
});

test('matchNotesEvent_NotesItemWithThread_ReturnsMeetingLink', () => {
  const matches = matchNotesEvent({ source: 'notes', externalId: 'sample-doc-1', threadId: 'sample-event-1', title: 'Sample notes' });
  assert.deepEqual(matches, [{ targetKind: 'meeting', targetId: 'sample-event-1', rule: 'notesEvent' }]);
});

test('matchInvite_OneEventWithTitle_ReturnsMeetingLink', () => {
  const context = buildContext({ calendarItems: [{ externalId: 'sample-event-1', title: 'Sample sync', time: '2026-12-16T09:00:00.000Z' }] });
  const matches = matchInvite({ ...mailItem, title: 'Invitation: Sample sync @ Wed Dec 16, 2026 9am (GMT)' }, context);
  assert.deepEqual(matches, [{ targetKind: 'meeting', targetId: 'sample-event-1', rule: 'invite' }]);
});

test('matchInvite_TwoEventsWithTitle_ReturnsNothing', () => {
  const context = buildContext({
    calendarItems: [
      { externalId: 'sample-event-1', title: 'Sample sync', time: '2026-12-16T09:00:00.000Z' },
      { externalId: 'sample-event-2', title: 'Sample sync', time: '2026-12-17T09:00:00.000Z' },
    ],
  });
  assert.deepEqual(matchInvite({ ...mailItem, title: 'Updated invitation: Sample sync @ Wed Dec 16, 2026 9am (GMT)' }, context), []);
});

test('matchSlackPermalink_StoredMessage_ReturnsItemLink', () => {
  const context = buildContext({ findSlackItem: externalId => (externalId === 'C0SAMPLE1:1765700000.123456' ? { source: 'slack:d2d', externalId } : undefined) });
  const matches = matchSlackPermalink(mailItem, ['See https://sample.slack.com/archives/C0SAMPLE1/p1765700000123456'], context);
  assert.deepEqual(matches, [{ targetKind: 'item', targetId: 'slack:d2d|C0SAMPLE1:1765700000.123456', rule: 'slackPermalink' }]);
});

test('matchSlackPermalink_LinkToItself_ReturnsNothing', () => {
  const slackItem: LinkMatchItem = { source: 'slack:d2d', externalId: 'C0SAMPLE1:1765700000.123456', title: 'Sample message' };
  const context = buildContext({ findSlackItem: externalId => ({ source: 'slack:d2d', externalId }) });
  assert.deepEqual(matchSlackPermalink(slackItem, ['https://sample.slack.com/archives/C0SAMPLE1/p1765700000123456'], context), []);
});

test('matchLinks_SameTargetInTitleAndText_ReturnsOneLink', () => {
  const item = { ...mailItem, title: 'Review sample-12', text: 'About sample-12' };
  assert.equal(matchLinks(item, buildContext()).length, 1);
});
