import { lstatSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';

const skippedStoryFolders = ['snapshots', 'builds', 'packs', 'git', 'scratchpad'];

export function shouldCopyEntry(sourceFolder: string, sourcePath: string, skippedTopLevelEntries: string[]): boolean {
  const isTopLevel = resolve(sourcePath, '..') === sourceFolder;
  if (isTopLevel && skippedTopLevelEntries.includes(basename(sourcePath))) {
    return false;
  }

  const scratchFolder = join(sourceFolder, '.scratch');
  const isUnderScratch = sourcePath.startsWith(`${scratchFolder}${sep}`);
  if (isUnderScratch) {
    const parts = relative(scratchFolder, sourcePath).split(sep);
    if (parts.length >= 2 && skippedStoryFolders.includes(parts[1])) {
      return false;
    }
  }

  return !(isUnderScratch && lstatSync(sourcePath).isSymbolicLink());
}
