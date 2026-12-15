import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { findMissingImports } from '../scripts/import-check.ts';

function buildTree(files: Record<string, string>): string {
  const rootFolder = mkdtempSync(join(tmpdir(), 'aihub-import-check-test-'));
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = join(rootFolder, relativePath);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content);
  }

  return rootFolder;
}

test('findMissingImports_WithCompleteTree_ReturnsNothingMissing', () => {
  const rootFolder = buildTree({
    'src/main.ts': "import { a } from './a.ts';\nimport './side';\n",
    'src/a.ts': "export const a = 1;\nexport * from './nested/index.ts';\n",
    'src/side.ts': 'export {};\n',
    'src/nested/index.ts': 'export const b = 2;\n'
  });
  try {
    const result = findMissingImports(rootFolder, ['src/main.ts']);

    assert.deepEqual(result.missing, []);
    assert.deepEqual(result.missingEntries, []);
    assert.equal(result.scannedFiles, 4);
  } finally {
    rmSync(rootFolder, { recursive: true, force: true });
  }
});

test('findMissingImports_WithMissingFileTwoLevelsDown_ReportsImporter', () => {
  const rootFolder = buildTree({
    'src/main.ts': "import { a } from './a.ts';\n",
    'src/a.ts': "import { b } from './deep/b.ts';\n",
    'src/deep/b.ts': "import { c } from '../gone.ts';\n"
  });
  try {
    const result = findMissingImports(rootFolder, ['src/main.ts']);

    assert.deepEqual(result.missing, [{ importer: 'src/deep/b.ts', specifier: '../gone.ts', resolved: 'src/gone.ts' }]);
  } finally {
    rmSync(rootFolder, { recursive: true, force: true });
  }
});

test('findMissingImports_WithMissingFileOnlyInTypeImport_ReportsNothing', () => {
  const rootFolder = buildTree({
    'src/main.ts': "import type { Shape } from './shapes.ts';\nexport type { Other } from './other.ts';\nlet value: typeof import('./typeless.ts');\n// import { z } from './commented.ts';\n"
  });
  try {
    const result = findMissingImports(rootFolder, ['src/main.ts']);

    assert.deepEqual(result.missing, []);
  } finally {
    rmSync(rootFolder, { recursive: true, force: true });
  }
});

test('findMissingImports_WithMultiLineImport_FollowsTheFile', () => {
  const rootFolder = buildTree({
    'src/main.ts': "import { a,\n  b } from './x.ts';\n",
    'src/x.ts': "export { a, b } from './y.js';\n"
  });
  try {
    const result = findMissingImports(rootFolder, ['src/main.ts']);

    assert.deepEqual(result.missing, [{ importer: 'src/x.ts', specifier: './y.js', resolved: 'src/y.js' }]);
    assert.equal(result.scannedFiles, 2);
  } finally {
    rmSync(rootFolder, { recursive: true, force: true });
  }
});

test('findMissingImports_WithMissingEntry_ReportsEntry', () => {
  const rootFolder = buildTree({ 'src/other.ts': 'export {};\n' });
  try {
    const result = findMissingImports(rootFolder, ['src/main.ts']);

    assert.deepEqual(result.missingEntries, ['src/main.ts']);
  } finally {
    rmSync(rootFolder, { recursive: true, force: true });
  }
});
