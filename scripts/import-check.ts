import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

interface MissingImport {
  importer: string;
  specifier: string;
  resolved: string;
}

interface ImportCheckResult {
  scannedFiles: number;
  missing: MissingImport[];
  missingEntries: string[];
}

const usage = 'Usage: node scripts/import-check.ts <folder> [--entry <relative path>]...';
export const defaultEntryFiles = ['src/server/main.ts', 'scripts/run-agent.ts'];
const commentOrStringPattern = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g;
const fromImportPattern = /\b(?:import|export)\s+(type\s+)?[\w$*\s,{}]+?\s*from\s*(['"])([^'"\n]+)\2/g;
const sideEffectImportPattern = /\bimport\s*(['"])([^'"\n]+)\1/g;
const dynamicImportPattern = /(?<!typeof\s+)\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g;

function toRelativePath(rootFolder: string, absolutePath: string): string {
  return relative(rootFolder, absolutePath).split('\\').join('/');
}

function stripComments(source: string): string {
  return source.replace(commentOrStringPattern, match => {
    return match.startsWith('/') ? ' ' : match;
  });
}

function readRelativeSpecifiers(source: string): string[] {
  const code = stripComments(source);
  const specifiers: string[] = [];
  for (const match of code.matchAll(fromImportPattern)) {
    if (match[1] === undefined) {
      specifiers.push(match[3]);
    }
  }

  for (const match of code.matchAll(sideEffectImportPattern)) {
    specifiers.push(match[2]);
  }

  for (const match of code.matchAll(dynamicImportPattern)) {
    specifiers.push(match[2]);
  }

  return specifiers.filter(specifier => specifier.startsWith('./') || specifier.startsWith('../'));
}

function buildCandidates(basePath: string): string[] {
  if (/\.(?:ts|mts|json)$/.test(basePath)) {
    return [basePath];
  }

  if (basePath.endsWith('.js')) {
    return [basePath, `${basePath.slice(0, -3)}.ts`];
  }

  return [`${basePath}.ts`, `${basePath}/index.ts`, basePath];
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

export function findMissingImports(rootFolder: string, entryFiles: string[]): ImportCheckResult {
  const root = resolve(rootFolder);
  const visited = new Set<string>();
  const missing: MissingImport[] = [];
  const missingEntries: string[] = [];
  const pending: string[] = [];

  for (const entryFile of entryFiles) {
    const entryPath = resolve(root, entryFile);
    if (isFile(entryPath)) {
      pending.push(entryPath);
    } else {
      missingEntries.push(toRelativePath(root, entryPath));
    }
  }

  while (pending.length > 0) {
    const filePath = pending.pop() as string;
    if (visited.has(filePath)) {
      continue;
    }

    visited.add(filePath);
    if (!/\.m?ts$/.test(filePath)) {
      continue;
    }

    for (const specifier of readRelativeSpecifiers(readFileSync(filePath, 'utf8'))) {
      const basePath = resolve(dirname(filePath), specifier);
      const candidates = buildCandidates(basePath);
      const found = candidates.find(candidate => isFile(candidate));
      if (found === undefined) {
        missing.push({ importer: toRelativePath(root, filePath), specifier, resolved: toRelativePath(root, candidates[0]) });
      } else if (!visited.has(found)) {
        pending.push(found);
      }
    }
  }

  return { scannedFiles: visited.size, missing, missingEntries };
}

function runAsScript(): void {
  const args = process.argv.slice(2);
  const entries: string[] = [];
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--entry') {
      const value = args[index + 1];
      if (value === undefined) {
        console.error(usage);
        process.exit(1);
      }

      entries.push(value);
      index += 1;
    } else {
      positional.push(args[index]);
    }
  }

  if (positional.length !== 1) {
    console.error(usage);
    process.exit(1);
  }

  const result = findMissingImports(positional[0], entries.length > 0 ? entries : defaultEntryFiles);
  console.log(JSON.stringify(result));
  process.exit(result.missing.length === 0 && result.missingEntries.length === 0 ? 0 : 3);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  runAsScript();
}
