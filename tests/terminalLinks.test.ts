import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  findLinksInText,
  isLinkActivationClick,
  isSafeHttpUrl,
  openTerminalLink,
  provideTerminalLinks,
  type LinkBuffer,
} from '../src/web/terminalLinks.ts';

function makeBuffer(rows: Array<{ text: string; isWrapped?: boolean }>): LinkBuffer {
  return {
    length: rows.length,
    getLine: (y: number) => {
      const row = rows[y];
      if (row === undefined) {
        return undefined;
      }

      return {
        isWrapped: row.isWrapped ?? false,
        translateToString: (trimRight?: boolean) => (trimRight ? row.text.trimEnd() : row.text),
      };
    },
  };
}

test('isLinkActivationClick_RequiresCtrlAndLeftButton', () => {
  assert.equal(isLinkActivationClick({ ctrlKey: true, button: 0 }), true);
  assert.equal(isLinkActivationClick({ ctrlKey: false, button: 0 }), false);
  assert.equal(isLinkActivationClick({ ctrlKey: true, button: 1 }), false);
  assert.equal(isLinkActivationClick({ ctrlKey: true, button: 2 }), false);
});

test('isSafeHttpUrl_AllowsOnlyHttpAndHttps', () => {
  assert.equal(isSafeHttpUrl('https://example.com/path?a=1#hash'), true);
  assert.equal(isSafeHttpUrl('http://localhost:3000'), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpUrl('file:///C:/Windows/System32'), false);
  assert.equal(isSafeHttpUrl('not a url'), false);
});

test('findLinksInText_TrimsTrailingPunctuationAndKeepsBalancedParens', () => {
  const matches = findLinksInText('See (https://en.wikipedia.org/wiki/Foo_(bar)), and http://localhost:8080/test.');
  assert.deepEqual(
    matches.map(match => match.url),
    ['https://en.wikipedia.org/wiki/Foo_(bar)', 'http://localhost:8080/test'],
  );
});

test('provideTerminalLinks_SingleLineAndWrappedUrl_ComputesOneBasedRanges', () => {
  const buffer = makeBuffer([
    { text: 'Visit https://example.com/a', isWrapped: false },
    { text: '/b/c now   ', isWrapped: true },
  ]);

  const links = provideTerminalLinks(buffer, 1, () => {});
  assert.equal(links.length, 1);
  assert.equal(links[0].text, 'https://example.com/a/b/c');
  assert.deepEqual(links[0].range, {
    start: { x: 7, y: 1 },
    end: { x: 4, y: 2 },
  });
});

test('openTerminalLink_OpensOnlyOnCtrlLeftClickWithSafeUrl', () => {
  const opened: Array<{ url: string; target: string; features: string }> = [];
  const fakeOpen = (url: string, target: string, features: string) => {
    opened.push({ url, target, features });
  };

  assert.equal(openTerminalLink({ ctrlKey: false, button: 0 }, 'https://example.com', fakeOpen), false);
  assert.equal(openTerminalLink({ ctrlKey: true, button: 2 }, 'https://example.com', fakeOpen), false);
  assert.equal(openTerminalLink({ ctrlKey: true, button: 0 }, 'javascript:alert(1)', fakeOpen), false);
  assert.equal(openTerminalLink({ ctrlKey: true, button: 0 }, 'https://example.com', fakeOpen), true);
  assert.deepEqual(opened, [{ url: 'https://example.com', target: '_blank', features: 'noopener,noreferrer' }]);
});
