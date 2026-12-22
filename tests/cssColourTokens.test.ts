import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const webFolder = join(import.meta.dirname, '..', 'src', 'web');
const cssFiles = ['styles.css', 'polish.css', 'phone.css', 'u1-attention-core.css', join('views', 'ledger', 'ledger.css')];
const tokenLayerStart = '@layer tokens {';
const colourLiteral = /#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?\b|\b(?:rgba?|hsl)\((?!var\(--agent-hue\))/;

const commentPattern = new RegExp(['/', '\\*[\\s\\S]*?\\*', '/'].join(''), 'g');

function removeTokenLayers(text: string): string {
  let remaining = text;
  let startIndex = remaining.indexOf(tokenLayerStart);
  while (startIndex !== -1) {
    let depth = 0;
    let endIndex = startIndex + tokenLayerStart.length - 1;
    for (; endIndex < remaining.length; endIndex += 1) {
      if (remaining[endIndex] === '{') {
        depth += 1;
      } else if (remaining[endIndex] === '}') {
        depth -= 1;
        if (depth === 0) {
          break;
        }
      }
    }

    const blankedLines = remaining.slice(startIndex, endIndex + 1).replace(/[^\n]/g, '');
    remaining = remaining.slice(0, startIndex) + blankedLines + remaining.slice(endIndex + 1);
    startIndex = remaining.indexOf(tokenLayerStart);
  }

  return remaining;
}

function removeComments(text: string): string {
  return text.replace(commentPattern, match => match.replace(/[^\n]/g, ''));
}

test('cssFiles_OutsideTokenLayer_HaveNoColourLiterals', () => {
  const found: string[] = [];
  for (const file of cssFiles) {
    const lines = removeComments(removeTokenLayers(readFileSync(join(webFolder, file), 'utf8'))).split('\n');
    lines.forEach((line, index) => {
      if (colourLiteral.test(line)) {
        found.push(`${file}:${index + 1}: ${line.trim()}`);
      }
    });
  }

  assert.deepEqual(found, [], `colour literals outside the token layer:\n${found.join('\n')}`);
});
