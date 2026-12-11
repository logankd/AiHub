import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlToPlainText } from '../src/server/plainText.ts';

test('htmlToPlainText_HtmlDescription_ReturnsTextWithoutTags', () => {
  const html = '<p>Agenda &amp; notes</p><ul><li>First&nbsp;point</li><li>Second</li></ul>Line<br>Next <a href="https://example.test/x">link</a><script>alert(1)</script>';

  const text = htmlToPlainText(html);

  assert.equal(text, 'Agenda & notes\nFirst point\nSecond\nLine\nNext link');
});
