import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { shouldCopyEntry } from '../scripts/snapshot-copy.ts';

test('shouldCopyEntry_WithLinkUnderScratch_SkipsOnlyTheLink', () => {
  const sourceFolder = realpathSync.native(mkdtempSync(join(tmpdir(), 'aihub-snapshot-copy-test-')));
  try {
    const scratchFolder = join(sourceFolder, '.scratch');
    const realFolder = join(scratchFolder, 'real');
    const linkPath = join(scratchFolder, 'link');
    mkdirSync(realFolder, { recursive: true });
    writeFileSync(join(realFolder, 'note.md'), 'kept');
    symlinkSync(realFolder, linkPath, 'junction');
    const skippedTopLevelEntries = ['node_modules'];

    assert.equal(shouldCopyEntry(sourceFolder, linkPath, skippedTopLevelEntries), false);
    assert.equal(shouldCopyEntry(sourceFolder, realFolder, skippedTopLevelEntries), true);
    assert.equal(shouldCopyEntry(sourceFolder, join(realFolder, 'note.md'), skippedTopLevelEntries), true);
    assert.equal(shouldCopyEntry(sourceFolder, join(sourceFolder, 'node_modules'), skippedTopLevelEntries), false);
  } finally {
    rmSync(sourceFolder, { recursive: true, force: true });
  }
});
