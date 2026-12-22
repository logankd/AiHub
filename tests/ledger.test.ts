import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';
import { buildLedger, createLedgerReader, parseList, splitRow } from '../src/server/ledger.ts';

let tempLogFolder: TempLogFolder;
let ledgerFolder: string;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-ledger-test-');
  ledgerFolder = await mkdtemp(join(tmpdir(), 'aihub-ledger-files-'));
});

after(async () => {
  await rm(ledgerFolder, { recursive: true, force: true });
  await tempLogFolder.restore();
});

const outstandingText = [
  '# Outstanding',
  'Intro line',
  '',
  '## TL;DR top picks',
  '| # | Item | Tag | Size | Source |',
  '|---|---|---|---|---|',
  '| A2 | Second sample item | tag | S | pick reason |',
  '| A9 | Only in picks | tag | S | lone reason |',
  '',
  '## Section one',
  '| A1 | First sample item: details | tag | S | src |',
  '| A2 | Second sample item needs A1 and D7 | tag | M | src |',
  '| A3 | Third sample item needs A1 | tag | L | src |',
  '',
].join('\n');

const doneText = [
  '# Done',
  '',
  '## Shipped 2026-12-01',
  '| D7 | Dropped for a sample reason | tag | S | src |',
  '| D8 | Live check still owed for this sample | tag | S | src |',
  '| D9 | Folded into D7 | tag | S | src |',
  '',
].join('\n');

test('parseList_HeaderAndSeparatorLines_AreSkipped', () => {
  const parsed = parseList(outstandingText, 'outstanding');

  assert.deepEqual(
    parsed.sections.map(section => section.items.map(item => item.id)),
    [['A2', 'A9'], ['A1', 'A2', 'A3']],
  );
});

test('splitRow_ExtraPipeCells_JoinIntoText', () => {
  const cells = splitRow('| A1 | left | right | tag | S | src |');

  assert.deepEqual(cells, ['A1', 'left | right', 'tag', 'S', 'src']);
});

test('buildLedger_NeedsOpenAndDoneIds_SetsBlockedByAndNeededBy', () => {
  const built = buildLedger(outstandingText, doneText);

  const secondItem = built.items.find(item => item.key === 'outstanding:A2')!;
  const firstItem = built.items.find(item => item.key === 'outstanding:A1')!;
  assert.deepEqual(secondItem.needs, ['A1', 'D7']);
  assert.deepEqual(secondItem.blockedBy, ['A1']);
  assert.deepEqual(firstItem.neededBy, ['A2', 'A3']);
});

test('buildLedger_TldrSection_MergesPicksAndKeepsOnlyThereRows', () => {
  const built = buildLedger(outstandingText, doneText);

  assert.deepEqual(built.sectionOrder.outstanding, ['Top picks', 'Section one']);
  assert.deepEqual(
    built.items.filter(item => item.section === 'Top picks').map(item => item.id),
    ['A9'],
  );
  assert.equal(built.items.find(item => item.key === 'outstanding:A2')!.pick, 'pick reason');
});

test('buildLedger_DoneRows_SetKindAndLiveOwed', () => {
  const built = buildLedger(outstandingText, doneText);

  const kinds = built.items.filter(item => item.list === 'done').map(item => [item.id, item.kind, item.liveOwed, item.date]);
  assert.deepEqual(kinds, [
    ['D7', 'dropped', false, '2026-12-01'],
    ['D8', 'done', true, '2026-12-01'],
    ['D9', 'folded', false, '2026-12-01'],
  ]);
});

test('buildLedger_Edges_BuildTwoDiagramsSplitOnProfileIds', () => {
  const profileText = ['# Outstanding', '## Section', '| V1 | Profile root | tag | S | src |', '| V5 | Profile child needs V1 | tag | S | src |', '| A1 | Hub root | tag | S | src |', '| A2 | Hub child needs A1 | tag | S | src |'].join('\n');

  const built = buildLedger(profileText, '');

  assert.deepEqual(
    built.diagrams.map(diagram => diagram.title),
    ['Project profiles', 'Personal dev hub'],
  );
  assert.ok(built.diagrams[0].code.includes('V1 --> V5'));
  assert.ok(built.diagrams[0].code.startsWith('%%{init:'));
  assert.ok(built.diagrams[1].code.includes('A1 --> A2'));
  assert.ok(!built.diagrams[1].code.includes('V1 --> V5'));
});

async function writeLedgerFiles(outstanding: string, done: string, mtimeSeconds: number): Promise<void> {
  const modified = new Date(mtimeSeconds * 1000);
  for (const [name, text] of [['outstanding_features.md', outstanding], ['features.md', done]]) {
    await writeFile(join(ledgerFolder, name), text);
    await utimes(join(ledgerFolder, name), modified, modified);
  }
}

test('read_FileChangedMtime_ParsesAgain', async () => {
  await writeLedgerFiles(outstandingText, doneText, 1_800_000_000);
  const reader = createLedgerReader();
  const first = await reader.read(ledgerFolder);

  await writeLedgerFiles(`${outstandingText}| A4 | Added sample item | tag | S | src |\n`, doneText, 1_800_000_100);
  const second = await reader.read(ledgerFolder);

  assert.notEqual(second, first);
  assert.equal(second.items.filter(item => item.list === 'outstanding').length, first.items.filter(item => item.list === 'outstanding').length + 1);
});

test('read_UnchangedFiles_ReturnsSameObject', async () => {
  await writeLedgerFiles(outstandingText, doneText, 1_800_000_000);
  const reader = createLedgerReader();

  const first = await reader.read(ledgerFolder);
  const second = await reader.read(ledgerFolder);

  assert.equal(second, first);
});

test('read_MissingFile_IsPresentFalse', async () => {
  const emptyFolder = await mkdtemp(join(tmpdir(), 'aihub-ledger-empty-'));
  await writeFile(join(emptyFolder, 'outstanding_features.md'), outstandingText);
  try {
    const data = await createLedgerReader().read(emptyFolder);

    assert.deepEqual(
      data.files.map(file => [file.name, file.isPresent]),
      [['outstanding_features.md', true], ['features.md', false]],
    );
    assert.equal(data.items.filter(item => item.list === 'done').length, 0);
  } finally {
    await rm(emptyFolder, { recursive: true, force: true });
  }
});

test('read_MissingFile_IsNotReadFailed', async () => {
  const emptyFolder = await mkdtemp(join(tmpdir(), 'aihub-ledger-missing-'));
  await writeFile(join(emptyFolder, 'outstanding_features.md'), outstandingText);
  try {
    const data = await createLedgerReader().read(emptyFolder);

    assert.deepEqual(
      data.files.map(file => [file.name, file.isReadFailed]),
      [['outstanding_features.md', false], ['features.md', false]],
    );
  } finally {
    await rm(emptyFolder, { recursive: true, force: true });
  }
});
