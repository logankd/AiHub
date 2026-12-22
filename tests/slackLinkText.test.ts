import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitSlackText } from '../src/web/views/slack/threads.ts';

test('splitSlackText_LabelledLink_ReturnsTextAndLinkParts', () => {
  assert.deepEqual(splitSlackText('see <https://example.com/a|the doc> now'), [
    { kind: 'text', text: 'see ' },
    { kind: 'link', url: 'https://example.com/a', label: 'the doc' },
    { kind: 'text', text: ' now' },
  ]);
});

test('splitSlackText_BareLink_UsesUrlAsLabel', () => {
  assert.deepEqual(splitSlackText('<https://example.com/a>'), [{ kind: 'link', url: 'https://example.com/a', label: 'https://example.com/a' }]);
});

test('splitSlackText_AmpersandEntityInUrl_DecodesUrlAndLabel', () => {
  assert.deepEqual(splitSlackText('<https://x/?a=1&amp;b=2|a &amp; b>'), [{ kind: 'link', url: 'https://x/?a=1&b=2', label: 'a & b' }]);
});

test('splitSlackText_Mention_StaysTextWithName', () => {
  assert.deepEqual(splitSlackText('hi <@U123ABC|anna>'), [{ kind: 'text', text: 'hi @anna' }]);
});
