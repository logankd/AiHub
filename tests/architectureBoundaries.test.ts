import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { defaultEntryFiles, findMissingImports } from '../scripts/import-check.ts';

const repoRoot = resolve(import.meta.dirname, '..');
const serverRoot = join(repoRoot, 'src', 'server');
const webRoot = join(repoRoot, 'src', 'web');
const tokenLayerStart = '@layer tokens {';
const colourLiteralPattern = /#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?\b|\b(?:rgba?|hsl)\((?!var\(--agent-hue\))/;
const commentPattern = new RegExp(['/', '\\*[\\s\\S]*?\\*', '/'].join(''), 'g');
const syncFsPattern = /\b(?:readFileSync|writeFileSync|appendFileSync|existsSync|statSync|lstatSync|realpathSync|readdirSync|mkdirSync|rmSync|rmdirSync|unlinkSync|renameSync|copyFileSync|openSync|closeSync|readSync|writeSync|accessSync|mkdtempSync)\b/;

const frozenServerSyncFsBaseline = [
  'agentCommsFile.ts',
  'agentProfiles.ts',
  'answerRun.ts',
  'briefScheduler.ts',
  'connectorRun.ts',
  'cost.ts',
  'deviceStore.ts',
  'diagnostics.ts',
  'headlessRun.ts',
  'hubActionRoutes.ts',
  'hubLaunch.ts',
  'hubStore.ts',
  'issueFile.ts',
  'main.ts',
  'needsStore.ts',
  'notificationStore.ts',
  'pushSender.ts',
  'pushStore.ts',
  'seededChat.ts',
  'slackSender.ts',
  'sources/agySource.ts',
  'sources/claudeSource.ts',
  'storyLaunch.ts',
  'todaySummary.ts',
  'webClient.ts',
];

function collectFilesByExtension(rootFolder: string, extension: string): string[] {
  const results: string[] = [];
  const pendingFolders = [rootFolder];
  while (pendingFolders.length > 0) {
    const currentFolder = pendingFolders.pop() as string;
    for (const entry of readdirSync(currentFolder, { withFileTypes: true })) {
      const fullPath = join(currentFolder, entry.name);
      if (entry.isDirectory()) {
        pendingFolders.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(extension)) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
}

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
  return text.replace(commentPattern, (match) => match.replace(/[^\n]/g, ''));
}

test('architectureBoundaries_ImportGraphTwentyFiveFileSyncFsBaselineAndSixCssFiles_Clean', () => {
  const importResult = findMissingImports(repoRoot, defaultEntryFiles);
  assert.deepEqual(importResult.missingEntries, [], `missing entry files: ${importResult.missingEntries.join(', ')}`);
  assert.deepEqual(importResult.missing, [], `missing imports: ${JSON.stringify(importResult.missing)}`);
  assert.ok(importResult.scannedFiles > 0);

  const serverFiles = collectFilesByExtension(serverRoot, '.ts');
  const syncFsFiles = serverFiles
    .filter((filePath) => syncFsPattern.test(readFileSync(filePath, 'utf8')))
    .map((filePath) => relative(serverRoot, filePath).split('\\').join('/'))
    .sort();
  assert.equal(frozenServerSyncFsBaseline.length, 25);
  assert.deepEqual(
    syncFsFiles,
    frozenServerSyncFsBaseline,
    `src/server/ sync fs baseline changed; found:\n${syncFsFiles.join('\n')}`,
  );

  const cssFiles = collectFilesByExtension(webRoot, '.css')
    .map((filePath) => relative(webRoot, filePath).split('\\').join('/'))
    .sort();
  assert.equal(cssFiles.length, 6, `expected 6 CSS files under src/web/, found ${cssFiles.length}: ${cssFiles.join(', ')}`);
  assert.ok(cssFiles.includes('y-attention.css'));

  const colourViolations: string[] = [];
  for (const cssFile of cssFiles) {
    const content = readFileSync(join(webRoot, cssFile), 'utf8');
    const lines = removeComments(removeTokenLayers(content)).split('\n');
    lines.forEach((line, index) => {
      if (colourLiteralPattern.test(line)) {
        colourViolations.push(`${cssFile}:${index + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(colourViolations, [], `CSS colour literals outside @layer tokens:\n${colourViolations.join('\n')}`);
});
