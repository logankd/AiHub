// Stages read context for a headless agy run (D3). Agy in plan mode can only read files, so it cannot list a repo
// or search it. This script does both ahead of time, into files agy can read:
//   tree.txt   every tracked file of each repo, as an absolute path
//   usages.md  git grep hits for the identifiers the diff declares or changes
// and appends both files, plus every file with a hit, to the folder's manifest.txt (skipping paths already there).
// It prints a JSON summary for the clerk to report. It writes only inside the staged folder.
//
// Usage: node scripts/stage-agy-context.ts <stagedFolder> --repo <path> [--repo <path> ...] [--diff <diffFile>]

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const maxIdentifiers = 40;
const maxHitsPerIdentifier = 25;
const maxHitCharacters = 200;
const minIdentifierLength = 4;
const gitMaxBufferBytes = 256 * 1024 * 1024;
// Words a declaration pattern can catch that are not names worth searching for.
const ignoredWords = new Set([
  'async', 'await', 'class', 'const', 'default', 'export', 'function', 'interface', 'internal', 'override', 'private',
  'protected', 'public', 'readonly', 'record', 'return', 'static', 'string', 'struct', 'this', 'virtual', 'void',
  'Task', 'bool', 'true', 'false', 'null', 'undefined', 'number', 'object', 'Promise', 'List', 'IEnumerable', 'var',
  'else', 'switch', 'case', 'catch', 'throw', 'while', 'foreach', 'using', 'namespace', 'import', 'from', 'type',
]);
// Declarations in the languages the stories touch: C#, TypeScript, SQL.
const declarationPatterns = [
  /\b(?:class|interface|record|struct|enum|type|namespace)\s+([A-Za-z_]\w*)/g,
  /\bfunction\s+([A-Za-z_]\w*)/g,
  /\b(?:const|let|var)\s+([A-Za-z_]\w*)\s*[=:]/g,
  /\b(?:public|private|protected|internal)\b[^=;(){}]*?\s([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\(/g,
  /\b(?:public|private|protected|internal)\b[^=;(){}]*?\s([A-Za-z_]\w*)\s*\{\s*get\b/g,
  /^\s*(?:(?:public|private|protected|readonly|static|async|override)\s+)*([a-z_]\w*)\s*\([^)]*\)\s*(?::[^{]*)?\{/g,
  /\bCREATE\s+(?:OR\s+ALTER\s+)?(?:PROCEDURE|FUNCTION|VIEW|TABLE|TRIGGER)\s+(?:\[?\w+\]?\.)?\[?([A-Za-z_]\w*)\]?/gi,
];

interface Arguments {
  stagedFolder: string;
  repoFolders: string[];
  diffPath: string | undefined;
}

interface Hit {
  filePath: string;
  lineNumber: string;
  text: string;
}

function parseArguments(argv: string[]): Arguments {
  const [stagedFolder, ...rest] = argv;
  const repoFolders: string[] = [];
  let diffPath: string | undefined;
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (value === undefined) {
      throw new Error(`${flag} needs a value`);
    }

    if (flag === '--repo') {
      repoFolders.push(resolve(value));
    } else if (flag === '--diff') {
      diffPath = resolve(value);
    } else {
      throw new Error(`unknown flag ${flag}`);
    }
  }

  if (stagedFolder === undefined || repoFolders.length === 0) {
    throw new Error('Usage: node scripts/stage-agy-context.ts <stagedFolder> --repo <path> [--repo <path> ...] [--diff <diffFile>]');
  }

  return { stagedFolder: resolve(stagedFolder), repoFolders, diffPath };
}

function runGit(repoFolder: string, gitArguments: string[]): string {
  return execFileSync('git', ['-C', repoFolder, ...gitArguments], { encoding: 'utf8', maxBuffer: gitMaxBufferBytes });
}

function listTrackedFiles(repoFolder: string): string[] {
  return runGit(repoFolder, ['ls-files', '-z']).split('\0').filter(relativePath => relativePath !== '').map(relativePath => resolve(repoFolder, relativePath));
}

// The changed lines of a unified diff, without the +++/--- file headers.
function readChangedLines(diffPath: string): string[] {
  return readFileSync(diffPath, 'utf8')
    .split('\n')
    .filter(line => (line.startsWith('+') || line.startsWith('-')) && !line.startsWith('+++') && !line.startsWith('---'))
    .map(line => line.slice(1));
}

// Names in the order they first appear, so the cap keeps the earliest (usually the most central) ones.
function findIdentifiers(changedLines: string[]): string[] {
  const identifiers: string[] = [];
  const seen = new Set<string>();
  for (const line of changedLines) {
    for (const pattern of declarationPatterns) {
      for (const match of line.matchAll(pattern)) {
        const identifier = match[1];
        if (identifier.length < minIdentifierLength || ignoredWords.has(identifier) || seen.has(identifier)) {
          continue;
        }

        seen.add(identifier);
        identifiers.push(identifier);
      }
    }
  }

  return identifiers;
}

function grepIdentifier(repoFolders: string[], identifier: string): { hits: Hit[]; totalHitCount: number } {
  const hits: Hit[] = [];
  let totalHitCount = 0;
  for (const repoFolder of repoFolders) {
    let output: string;
    try {
      output = runGit(repoFolder, ['grep', '-n', '-z', '-I', '-w', '-F', '--no-color', '-e', identifier]);
    } catch (error) {
      // git grep exits 1 when nothing matches.
      if ((error as { status?: number }).status === 1) {
        continue;
      }

      throw error;
    }

    for (const line of output.split('\n')) {
      const [relativePath, lineNumber, text] = line.split('\0');
      if (text === undefined) {
        continue;
      }

      totalHitCount += 1;
      if (hits.length < maxHitsPerIdentifier) {
        hits.push({ filePath: resolve(repoFolder, relativePath), lineNumber, text: text.trim().slice(0, maxHitCharacters) });
      }
    }
  }

  return { hits, totalHitCount };
}

const startedAt = performance.now();
const { stagedFolder, repoFolders, diffPath } = parseArguments(process.argv.slice(2));
if (!existsSync(stagedFolder)) {
  throw new Error(`staged folder ${stagedFolder} does not exist; stage it first`);
}

const treePath = resolve(stagedFolder, 'tree.txt');
const treeSections: string[] = [];
const fileCountByRepo: Record<string, number> = {};
for (const repoFolder of repoFolders) {
  const trackedFiles = listTrackedFiles(repoFolder);
  fileCountByRepo[repoFolder] = trackedFiles.length;
  treeSections.push(`# ${repoFolder} (${trackedFiles.length} tracked files)\n${trackedFiles.join('\n')}`);
}

writeFileSync(treePath, `${treeSections.join('\n\n')}\n`);

const manifestAdditions = [treePath];
const identifierSummaries: { identifier: string; totalHitCount: number; shownHitCount: number }[] = [];
let skippedIdentifiers: string[] = [];
let usagesPath: string | undefined;
if (diffPath !== undefined) {
  const identifiers = findIdentifiers(readChangedLines(diffPath));
  skippedIdentifiers = identifiers.slice(maxIdentifiers);
  usagesPath = resolve(stagedFolder, 'usages.md');
  const usageSections = [
    '# Usages of the identifiers the diff declares or changes',
    '',
    `From \`git grep -w -F\` over the story's repos, at most ${maxHitsPerIdentifier} hits per identifier. Each hit's file is in manifest.txt, so you can read it.`,
  ];
  for (const identifier of identifiers.slice(0, maxIdentifiers)) {
    const { hits, totalHitCount } = grepIdentifier(repoFolders, identifier);
    identifierSummaries.push({ identifier, totalHitCount, shownHitCount: hits.length });
    usageSections.push('', `## ${identifier} (${totalHitCount} hits${totalHitCount > hits.length ? `, first ${hits.length} shown` : ''})`, '');
    for (const hit of hits) {
      usageSections.push(`- ${hit.filePath}:${hit.lineNumber}: \`${hit.text.replaceAll('`', "'")}\``);
      manifestAdditions.push(hit.filePath);
    }
  }

  if (skippedIdentifiers.length > 0) {
    usageSections.push('', `## Not searched (over the ${maxIdentifiers}-identifier cap)`, '', skippedIdentifiers.join(', '));
  }

  writeFileSync(usagesPath, `${usageSections.join('\n')}\n`);
  manifestAdditions.splice(1, 0, usagesPath);
}

const manifestPath = resolve(stagedFolder, 'manifest.txt');
const existingManifestPaths = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8').split(/\r?\n/).filter(line => line !== '') : [];
const knownPaths = new Set(existingManifestPaths.map(path => path.toLowerCase()));
const addedPaths: string[] = [];
for (const path of manifestAdditions) {
  if (!knownPaths.has(path.toLowerCase())) {
    knownPaths.add(path.toLowerCase());
    addedPaths.push(path);
  }
}

if (addedPaths.length > 0) {
  const separator = existsSync(manifestPath) && !readFileSync(manifestPath, 'utf8').endsWith('\n') ? '\n' : '';
  appendFileSync(manifestPath, `${separator}${addedPaths.join('\n')}\n`);
}

console.log(JSON.stringify({
  stagedFolder,
  treePath,
  fileCountByRepo,
  usagesPath: usagesPath ?? 'not written (no --diff)',
  identifiers: identifierSummaries,
  skippedIdentifiers,
  manifestPath,
  manifestPathsBefore: existingManifestPaths.length,
  manifestPathsAdded: addedPaths.length,
  milliseconds: Math.round(performance.now() - startedAt),
}, null, 2));
