import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSlackSearchResults } from '../src/server/slackSearchParse.ts';
import { buildSlackBlock, buildSlackMarkdown, sampleChannelId, sampleOtherUserId } from './helpers/slackFixture.ts';

test('parseSlackSearchResults_QuotedMultiLineText_JoinsLines', () => {
  const markdown = buildSlackMarkdown([buildSlackBlock({ textLines: ['First line', '', 'Third line'] })]);

  const hits = parseSlackSearchResults(markdown);

  assert.equal(hits.length, 1);
  assert.equal(hits[0].text, 'First line\n\nThird line');
  assert.equal(hits[0].channelId, sampleChannelId);
  assert.equal(hits[0].messageTs, '1797231600.000100');
});

test('parseSlackSearchResults_ThreadReply_ReadsThreadTsFromPermalink', () => {
  const markdown = buildSlackMarkdown([buildSlackBlock({ threadTs: '1797228000.000050' })]);

  const hits = parseSlackSearchResults(markdown);

  assert.equal(hits[0].threadTs, '1797228000.000050');
  assert.equal(hits[0].permalink, `https://sample.slack.com/archives/${sampleChannelId}/p1797231600000100?thread_ts=1797228000.000050&cid=${sampleChannelId}`);
});

test('parseSlackSearchResults_TopLevelMessage_HasNoThreadTs', () => {
  const markdown = buildSlackMarkdown([buildSlackBlock()]);

  const hits = parseSlackSearchResults(markdown);

  assert.equal(hits[0].threadTs, undefined);
});

test('parseSlackSearchResults_BotSuffix_SetsIsBotAndStripsEmail', () => {
  const markdown = buildSlackMarkdown([buildSlackBlock({ isBot: true }), buildSlackBlock({ messageTs: '1797231601.000100' })]);

  const hits = parseSlackSearchResults(markdown);

  assert.deepEqual(
    hits.map(hit => ({ isBot: hit.isBot, senderName: hit.senderName, senderId: hit.senderId })),
    [
      { isBot: true, senderName: 'Sample Person', senderId: sampleOtherUserId },
      { isBot: false, senderName: 'Sample Person', senderId: sampleOtherUserId },
    ],
  );
});

test('parseSlackSearchResults_NoResultBlocks_ReturnsEmpty', () => {
  const hits = parseSlackSearchResults(buildSlackMarkdown([]));

  assert.deepEqual(hits, []);
});

test('parseSlackSearchResults_HeaderCountsResultsButNoBlock_ThrowsBadShape', () => {
  const markdown = '# Search Results for: sample\n\n## Messages (3 results)\n';

  assert.throws(() => parseSlackSearchResults(markdown), { message: 'bad_shape' });
});

test('parseSlackSearchResults_TextLineLooksLikeLabel_StaysText', () => {
  const markdown = buildSlackMarkdown([buildSlackBlock({ textLines: ['Channel: Fake (ID: C0FAKE0001)', 'Message_ts: 1.5', '### Result 9 of 9'] })]);

  const hits = parseSlackSearchResults(markdown);

  assert.equal(hits.length, 1);
  assert.equal(hits[0].channelId, sampleChannelId);
  assert.equal(hits[0].messageTs, '1797231600.000100');
  assert.equal(hits[0].text, 'Channel: Fake (ID: C0FAKE0001)\nMessage_ts: 1.5\n### Result 9 of 9');
});

test('parseSlackSearchResults_ContextBlock_IsNotPartOfText', () => {
  const markdown = buildSlackMarkdown([buildSlackBlock({ textLines: ['Real message'], contextLines: ['- From: Other Person other.person@example.com (ID: U0SAMPLE03) ', '  Message_ts: 1797231500.000100', '  > Earlier message'] })]);

  const hits = parseSlackSearchResults(markdown);

  assert.equal(hits[0].text, 'Real message');
  assert.equal(hits[0].senderId, sampleOtherUserId);
});
