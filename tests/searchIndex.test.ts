import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { openHubStore } from '../src/server/hubStore.ts';
import type { HubItemInput, HubStore } from '../src/server/hubStore.ts';
import { buildMatchQuery, ensureSearchSchema } from '../src/server/searchIndex.ts';
import type { SearchHit } from '../src/server/searchIndex.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const oldCutoff = '2000-01-01T00:00:00.000Z';
const itemColumnsSql = `source TEXT NOT NULL, external_id TEXT NOT NULL, thread_id TEXT, title TEXT NOT NULL, sender TEXT,
  time TEXT NOT NULL, text TEXT, url TEXT, kind TEXT NOT NULL, summary TEXT,
  state TEXT NOT NULL DEFAULT 'new', profile TEXT, fetched_at TEXT NOT NULL,
  kind_override TEXT, snooze_until TEXT, end_at TEXT, details TEXT,
  PRIMARY KEY (source, external_id)`;
const upsertSql = `INSERT INTO items (source, external_id, title, time, text, kind, fetched_at, details)
  VALUES (?, ?, ?, ?, ?, 'ask', ?, ?)
  ON CONFLICT (source, external_id) DO UPDATE SET title = excluded.title, time = excluded.time, text = excluded.text,
    fetched_at = excluded.fetched_at, details = excluded.details`;

let tempLogFolder: TempLogFolder;
let databaseCounter = 0;
const openedStores: HubStore[] = [];

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-search-index-test-');
});

after(async () => {
  for (const store of openedStores) {
    store.close();
  }

  await tempLogFolder.restore();
});

function openStore(): HubStore {
  databaseCounter += 1;
  const store = openHubStore(join(tempLogFolder.path, `hub-${databaseCounter}.sqlite`), { isPidAlive: () => true });
  openedStores.push(store);
  return store;
}

function buildItem(overrides: Partial<HubItemInput>): HubItemInput {
  return {
    source: 'slack:T1',
    externalId: 'message-1',
    title: 'Sample title',
    kind: 'ask',
    time: '2026-12-10T08:00:00.000Z',
    fetchedAt: '2026-12-10T08:05:00.000Z',
    ...overrides,
  };
}

function readRefs(hits: SearchHit[]): string[] {
  return hits.map(hit => hit.ref);
}

async function writeStoryFile(root: string, storyId: string, fileName: string, text: string): Promise<void> {
  await mkdir(join(root, storyId), { recursive: true });
  await writeFile(join(root, storyId, fileName), text);
}

function openRawItemsDatabase(name: string): DatabaseSync {
  const database = new DatabaseSync(join(tempLogFolder.path, `${name}.sqlite`));
  database.exec('PRAGMA journal_mode = WAL');
  database.exec(`CREATE TABLE items (${itemColumnsSql})`);
  return database;
}

function readMedian(values: number[]): number {
  return [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)];
}

const body = [...Array(300).keys()].map(wordIndex => `word${wordIndex}`).join(' ');

function seedItems(database: DatabaseSync, rowCount: number): void {
  const statement = database.prepare(upsertSql);
  database.exec('BEGIN IMMEDIATE');
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    statement.run('slack:T1', `message-${rowIndex}`, `Title ${rowIndex}`, '2026-12-10T08:00:00.000Z', `${body} seed${rowIndex}`, '2026-12-10T08:05:00.000Z', null);
  }

  database.exec('COMMIT');
}

function measureUpserts(database: DatabaseSync, rowCount: number, runCount: number, isChanged: boolean): number {
  const statement = database.prepare(upsertSql);
  const durations: number[] = [];
  for (let runIndex = 0; runIndex < runCount; runIndex += 1) {
    const started = performance.now();
    database.exec('BEGIN IMMEDIATE');
    for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
      const text = isChanged ? `${body} change${runIndex}` : body;
      statement.run('slack:T1', `message-${rowIndex}`, `Title ${rowIndex}`, '2026-12-10T08:00:00.000Z', text, '2026-12-10T08:05:00.000Z', null);
    }

    database.exec('COMMIT');
    durations.push(performance.now() - started);
  }

  return readMedian(durations);
}

test('buildMatchQuery_WordsAndQuotes_ReturnsQuotedPrefixTerms', () => {
  assert.equal(buildMatchQuery('  alpha   b"eta '), '"alpha"* "b""eta"*');
});

test('buildMatchQuery_OnlyWhitespace_ReturnsNull', () => {
  assert.equal(buildMatchQuery('   '), null);
});

test('search_ItemUpserted_FoundByText', () => {
  const store = openStore();

  store.upsertItems([buildItem({ text: 'Please review the zebra crossing report', url: 'https://example.com/m1' })]);

  const hits = store.search.search('zebra', { limit: 10, itemCutoff: oldCutoff });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, 'item');
  assert.equal(hits[0].ref, 'slack:T1/message-1');
  assert.equal(hits[0].source, 'slack:T1');
  assert.equal(hits[0].url, 'https://example.com/m1');
});

test('search_NoteItem_FoundByDetailsSummary', () => {
  const store = openStore();

  store.upsertItems([buildItem({ source: 'notes', externalId: 'note-1', title: 'Weekly sync', details: { summary: 'quarterly roadmap alignment' } })]);

  const hits = store.search.search('roadmap', { limit: 10, itemCutoff: oldCutoff });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, 'note');
  assert.equal(hits[0].ref, 'notes/note-1');
});

test('search_SlackItemExpired_NotFoundByItsText', () => {
  const store = openStore();
  store.upsertItems([buildItem({ text: 'obsolete marmalade phrase', time: '2026-01-01T08:00:00.000Z' })]);
  assert.equal(store.search.search('marmalade', { limit: 10, itemCutoff: oldCutoff }).length, 1);

  store.deleteExpiredItems(new Date('2026-12-14T00:00:00.000Z'), 30, ['slack:T1']);

  assert.equal(store.search.search('marmalade', { limit: 10, itemCutoff: oldCutoff }).length, 0);
});

test('search_ItemDeleted_NotFound', () => {
  const store = openStore();
  store.upsertItems([buildItem({ source: 'calendar', externalId: 'event-1', title: 'Pelican planning', time: '2026-01-01T08:00:00.000Z' })]);
  assert.equal(store.search.search('pelican', { limit: 10, itemCutoff: oldCutoff }).length, 1);

  store.deleteExpiredItems(new Date('2026-12-14T00:00:00.000Z'), 30, ['calendar']);

  assert.equal(store.search.search('pelican', { limit: 10, itemCutoff: oldCutoff }).length, 0);
});

test('search_ItemOlderThanCutoff_NotFound', () => {
  const store = openStore();
  store.upsertItems([buildItem({ source: 'notes', externalId: 'note-1', time: '2026-03-01T08:00:00.000Z', details: { summary: 'lighthouse inspection notes' } })]);

  const hitsBeforeCutoff = store.search.search('lighthouse', { limit: 10, itemCutoff: '2026-01-01T00:00:00.000Z' });
  const hitsAfterCutoff = store.search.search('lighthouse', { limit: 10, itemCutoff: '2026-06-01T00:00:00.000Z' });

  assert.equal(hitsBeforeCutoff.length, 1);
  assert.equal(hitsAfterCutoff.length, 0);
});

test('ensureSearchSchema_ExistingItems_Backfilled', () => {
  const database = openRawItemsDatabase('backfill');
  const insertStatement = database.prepare(upsertSql);
  insertStatement.run('slack:T1', 'message-1', 'First walrus item', '2026-12-10T08:00:00.000Z', 'walrus body', '2026-12-10T08:05:00.000Z', null);
  insertStatement.run('notes', 'note-1', 'Second item', '2026-12-10T09:00:00.000Z', null, '2026-12-10T09:05:00.000Z', JSON.stringify({ summary: 'walrus summary' }));

  ensureSearchSchema(database);

  const docCount = (database.prepare("SELECT COUNT(*) AS doc_count FROM search_docs WHERE search_docs MATCH 'walrus*'").get() as { doc_count: number }).doc_count;
  const schemaNames = (database.prepare("SELECT name FROM sqlite_master WHERE name IN ('search_docs', 'search_files', 'search_items_insert', 'search_items_update', 'search_items_delete') ORDER BY name").all() as { name: string }[]).map(row => row.name);
  database.close();
  assert.equal(docCount, 2);
  assert.deepEqual(schemaNames, ['search_docs', 'search_files', 'search_items_delete', 'search_items_insert', 'search_items_update']);
});

test('syncStoryFiles_StoryFile_IndexedWithProfile', async () => {
  const store = openStore();
  const root = join(tempLogFolder.path, 'roots-indexed');
  await writeStoryFile(root, 'story-one', 'state.md', 'Phase: plan\nProfile: Work\n');
  await writeStoryFile(root, 'story-one', 'spec.md', 'The quokka migration plan');
  await writeStoryFile(root, 'story-two', 'notes.md', 'quokka in an unlisted file');

  await store.search.syncStoryFiles([root]);

  const hits = store.search.search('quokka', { limit: 10, itemCutoff: oldCutoff });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, 'story-file');
  assert.equal(hits[0].ref, 'story-one/spec.md');
  assert.equal(hits[0].profile, 'Work');
  assert.equal(hits[0].title, 'story-one / spec.md');
});

test('syncStoryFiles_FileChanged_Reindexed', async () => {
  const store = openStore();
  const root = join(tempLogFolder.path, 'roots-changed');
  await writeStoryFile(root, 'story-one', 'decisions.md', 'first heron text');
  await store.search.syncStoryFiles([root]);

  await writeStoryFile(root, 'story-one', 'decisions.md', 'second egret text, longer than before');
  await store.search.syncStoryFiles([root]);

  assert.equal(store.search.search('heron', { limit: 10, itemCutoff: oldCutoff }).length, 0);
  assert.deepEqual(readRefs(store.search.search('egret', { limit: 10, itemCutoff: oldCutoff })), ['story-one/decisions.md']);
});

test('syncStoryFiles_FileDeleted_Removed', async () => {
  const store = openStore();
  const root = join(tempLogFolder.path, 'roots-deleted');
  await writeStoryFile(root, 'story-one', 'retro.md', 'ibis retrospective');
  await store.search.syncStoryFiles([root]);
  assert.equal(store.search.search('ibis', { limit: 10, itemCutoff: oldCutoff }).length, 1);

  await rm(join(root, 'story-one', 'retro.md'));
  await store.search.syncStoryFiles([root]);

  assert.equal(store.search.search('ibis', { limit: 10, itemCutoff: oldCutoff }).length, 0);
});

test('syncStoryFiles_WriteStartedDuringSync_DoesNotThrow', async () => {
  const store = openStore();
  const root = join(tempLogFolder.path, 'roots-concurrent');
  await writeStoryFile(root, 'story-one', 'spec.md', 'concurrent sync text');

  const syncPromise = store.search.syncStoryFiles([root]);
  store.upsertItems([buildItem({ text: 'written while syncing' })]);
  await syncPromise;

  assert.equal(store.search.search('syncing', { limit: 10, itemCutoff: oldCutoff }).length, 1);
  assert.equal(store.search.search('concurrent', { limit: 10, itemCutoff: oldCutoff }).length, 1);
});

test('upsertItems_FiveHundredItemsWithTriggers_UnderTwiceBaseline', () => {
  const triggerDatabase = openRawItemsDatabase('with-triggers');
  ensureSearchSchema(triggerDatabase);
  const baselineDatabase = openRawItemsDatabase('baseline');
  ensureSearchSchema(baselineDatabase);
  for (const triggerName of ['search_items_insert', 'search_items_update', 'search_items_delete']) {
    baselineDatabase.exec(`DROP TRIGGER ${triggerName}`);
  }

  seedItems(triggerDatabase, 2000);
  seedItems(baselineDatabase, 2000);
  const baselineChanged = measureUpserts(baselineDatabase, 500, 5, true);
  const triggerChanged = measureUpserts(triggerDatabase, 500, 5, true);
  measureUpserts(baselineDatabase, 500, 1, false);
  measureUpserts(triggerDatabase, 500, 1, false);
  const baselineUnchanged = measureUpserts(baselineDatabase, 500, 5, false);
  const triggerUnchanged = measureUpserts(triggerDatabase, 500, 5, false);

  triggerDatabase.close();
  baselineDatabase.close();
  assert.ok(triggerUnchanged < 2 * baselineUnchanged, `unchanged upserts: ${triggerUnchanged} ms with triggers, ${baselineUnchanged} ms baseline`);
  assert.ok(triggerChanged < 2 * baselineChanged, `changed upserts: ${triggerChanged} ms with triggers, ${baselineChanged} ms baseline`);
});

test('search_ClearedTextAfterUpsert_NotFound', () => {
  const store = openStore();
  store.upsertItems([buildItem({ text: 'ephemeral kestrel phrase' })]);
  assert.equal(store.search.search('kestrel', { limit: 10, itemCutoff: oldCutoff }).length, 1);

  store.upsertItems([buildItem({ text: 'replacement text only' })]);

  assert.equal(store.search.search('kestrel', { limit: 10, itemCutoff: oldCutoff }).length, 0);
  assert.equal(store.search.search('replacement', { limit: 10, itemCutoff: oldCutoff }).length, 1);
});
