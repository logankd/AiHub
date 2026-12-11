import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { migrateHubDatabase } from '../src/server/hubMigrations.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

let tempLogFolder: TempLogFolder;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-hub-migrations-test-');
});

after(async () => {
  await tempLogFolder.restore();
});

function openVersionZeroDatabase(name: string, extraColumns: string[]): DatabaseSync {
  const database = new DatabaseSync(join(tempLogFolder.path, `${name}.sqlite`));
  database.exec(`CREATE TABLE items (
    source TEXT NOT NULL, external_id TEXT NOT NULL, thread_id TEXT, title TEXT NOT NULL, sender TEXT,
    time TEXT NOT NULL, text TEXT, url TEXT, kind TEXT NOT NULL, summary TEXT,
    state TEXT NOT NULL DEFAULT 'new', profile TEXT, fetched_at TEXT NOT NULL,
    PRIMARY KEY (source, external_id))`);
  for (const columnName of extraColumns) {
    database.exec(`ALTER TABLE items ADD COLUMN ${columnName} TEXT`);
  }

  database.exec("INSERT INTO items (source, external_id, title, time, kind, fetched_at) VALUES ('calendar', 'event-1', 'Sample meeting', '2026-12-11T08:00:00.000Z', 'event', '2026-12-11T08:05:00.000Z')");
  return database;
}

function readColumnNames(database: DatabaseSync): string[] {
  return (database.prepare('PRAGMA table_info(items)').all() as { name: string }[]).map(column => column.name);
}

test('migrate_VersionZeroDatabaseWithRows_AddsColumnsKeepsRows', () => {
  const database = openVersionZeroDatabase('version-zero', []);

  const addedColumns = migrateHubDatabase(database);

  const rows = database.prepare('SELECT external_id, end_at, details FROM items').all() as { external_id: string; end_at: string | null; details: string | null }[];
  database.close();
  assert.deepEqual(addedColumns, ['kind_override', 'snooze_until', 'end_at', 'details']);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].external_id, 'event-1');
  assert.equal(rows[0].end_at, null);
  assert.equal(rows[0].details, null);
});

test('migrate_RunTwice_ChangesNothing', () => {
  const database = openVersionZeroDatabase('run-twice', []);
  migrateHubDatabase(database);
  const columnsAfterFirstRun = readColumnNames(database);

  const addedColumns = migrateHubDatabase(database);

  const columnsAfterSecondRun = readColumnNames(database);
  database.close();
  assert.deepEqual(addedColumns, []);
  assert.deepEqual(columnsAfterSecondRun, columnsAfterFirstRun);
});

test('migrate_SomeColumnsPresent_AddsOnlyMissing', () => {
  const database = openVersionZeroDatabase('some-present', ['kind_override', 'end_at']);

  const addedColumns = migrateHubDatabase(database);

  database.close();
  assert.deepEqual(addedColumns, ['snooze_until', 'details']);
});
