import type { Stats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import * as diagnostics from './diagnostics.ts';
import { notesSource } from './hubStore.ts';
import { slackSourcePrefix } from './slackAdapter.ts';
import { parseProfile } from './spendReport.ts';
import { isStoryId } from './stories.ts';

const millisecondsPerDay = 24 * 60 * 60 * 1000;
const storyDocOffset = 2 ** 40;
const maximumFileBytes = 1024 * 1024;
const storyFileNames = ['spec.md', 'decisions.md', 'findings.md', 'retro.md'];
const stateFileName = 'state.md';
export const storyFileKind = 'story-file';
export const itemKind = 'item';
export const noteKind = 'note';

const scopeConditionSql: Record<string, string> = {
  mail: "items.source LIKE 'gmail:%'",
  slack: `items.source LIKE '${slackSourcePrefix}%'`,
  stories: `search_docs.kind = '${storyFileKind}'`,
};
export const searchScopes = Object.keys(scopeConditionSql);

export interface SearchHit {
  kind: string;
  ref: string;
  profile: string | null;
  time: string;
  title: string;
  snippet: string;
  source: string | null;
  url: string | null;
}

export interface SearchIndex {
  syncStoryFiles(storyRoots: string[]): Promise<void>;
  search(queryText: string, options: { limit: number; itemCutoff: string; scope?: string }): SearchHit[];
  // Drains the dirty item rows in small batches off the request path; a call while one runs is folded into it.
  drainInBackground(trigger: string): void;
}

interface CollectedDoc {
  text: string;
  profile: string | null;
  title: string;
  ref: string;
  time: string;
}

interface CollectedFile {
  path: string;
  mtime: number;
  size: number;
  story: string;
  doc: CollectedDoc | undefined;
}

interface KnownFile {
  id: number;
  path: string;
  mtime: number;
  size: number;
  story: string;
}

const searchDocsSql = `CREATE VIRTUAL TABLE search_docs USING fts5(kind UNINDEXED, ref UNINDEXED, profile UNINDEXED, time UNINDEXED, title, body, tokenize='unicode61 remove_diacritics 2')`;
const searchFilesSql = 'CREATE TABLE search_files (id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, mtime REAL NOT NULL, size INTEGER NOT NULL, story TEXT NOT NULL)';

function docValuesSql(rowPrefix: string): string {
  const detailsText = `${rowPrefix}details`;
  const detailsSummary = `CASE WHEN json_valid(${detailsText}) THEN json_extract(${detailsText}, '$.summary') END`;
  const detailsNextSteps = `CASE WHEN json_valid(${detailsText}) THEN json_extract(${detailsText}, '$.nextSteps') END`;
  return `${rowPrefix}rowid,
    CASE WHEN ${rowPrefix}source = '${notesSource}' THEN '${noteKind}' ELSE '${itemKind}' END,
    ${rowPrefix}source || '/' || ${rowPrefix}external_id,
    ${rowPrefix}profile,
    ${rowPrefix}time,
    ${rowPrefix}title,
    COALESCE(${rowPrefix}text, '') || char(10) || COALESCE(${rowPrefix}summary, '') || char(10) || COALESCE(${detailsSummary}, '') || char(10) || COALESCE(${detailsNextSteps}, '')`;
}

const searchDirtySql = 'CREATE TABLE search_dirty (rowid INTEGER PRIMARY KEY)';
const docColumnsSql = 'rowid, kind, ref, profile, time, title, body';

const itemTriggerSql: Record<string, string> = {
  search_items_insert: `CREATE TRIGGER search_items_insert AFTER INSERT ON items BEGIN
    INSERT INTO search_dirty(rowid) VALUES (new.rowid) ON CONFLICT DO NOTHING;
  END`,
  search_items_update: `CREATE TRIGGER search_items_update AFTER UPDATE ON items
  WHEN old.title IS NOT new.title OR old.text IS NOT new.text OR old.summary IS NOT new.summary OR old.details IS NOT new.details OR old.time IS NOT new.time OR old.source IS NOT new.source OR old.external_id IS NOT new.external_id BEGIN
    INSERT INTO search_dirty(rowid) VALUES (old.rowid) ON CONFLICT DO NOTHING;
    INSERT INTO search_dirty(rowid) VALUES (new.rowid) ON CONFLICT DO NOTHING;
  END`,
  search_items_delete: `CREATE TRIGGER search_items_delete AFTER DELETE ON items BEGIN
    INSERT INTO search_dirty(rowid) VALUES (old.rowid) ON CONFLICT DO NOTHING;
  END`,
};

// SQLite reads LIMIT -1 as no limit, so one statement set serves both the full drain and a batch.
const noRowLimit = -1;
const backgroundDrainBatchSize = 250;

function countSearchDirty(database: DatabaseSync): number {
  return (database.prepare('SELECT COUNT(*) AS dirty_count FROM search_dirty').get() as { dirty_count: number }).dirty_count;
}

// Rewrites up to rowLimit dirty item rows (the lowest rowids first) into search_docs in one transaction and returns how many it took.
function drainDirtyRows(database: DatabaseSync, rowLimit: number): number {
  const batchSql = 'SELECT rowid FROM search_dirty ORDER BY rowid LIMIT ?';
  const isOwnTransaction = !database.isTransaction;
  if (isOwnTransaction) {
    database.exec('BEGIN IMMEDIATE');
  }

  try {
    database.prepare(`DELETE FROM search_docs WHERE rowid IN (${batchSql})`).run(rowLimit);
    database.prepare(`INSERT INTO search_docs(${docColumnsSql}) SELECT ${docValuesSql('')} FROM items WHERE rowid IN (${batchSql})`).run(rowLimit);
    const drainedCount = Number(database.prepare(`DELETE FROM search_dirty WHERE rowid IN (${batchSql})`).run(rowLimit).changes);
    if (isOwnTransaction) {
      database.exec('COMMIT');
    }

    return drainedCount;
  } catch (error) {
    if (isOwnTransaction && database.isTransaction) {
      database.exec('ROLLBACK');
    }

    throw error;
  }
}

// The search path drains whatever the background drain has not reached yet, so a hit never points at a deleted
// row or matches text that retention already removed. After a background drain this is a COUNT and nothing else.
function drainSearchDirty(database: DatabaseSync): void {
  const dirtyCount = countSearchDirty(database);
  if (dirtyCount === 0) {
    return;
  }

  const startedAt = performance.now();
  const drainedCount = drainDirtyRows(database, noRowLimit);
  diagnostics.log('search_dirty_drained', {
    trigger: 'search',
    dirtyCount,
    drainedCount,
    milliseconds: Math.round(performance.now() - startedAt),
    meaning: 'item rows changed after the last background drain were rewritten into the search index inside this search; a large count here means the background drain did not run or fell behind',
  });
}

export function retentionCutoff(now: Date, retentionDays: number): string {
  return new Date(now.getTime() - retentionDays * millisecondsPerDay).toISOString();
}

export function buildMatchQuery(queryText: string): string | null {
  const tokens = queryText.split(/\s+/).filter(token => token !== '');
  if (tokens.length === 0) {
    return null;
  }

  return tokens.map(token => `"${token.replaceAll('"', '""')}"*`).join(' ');
}

export function ensureSearchSchema(database: DatabaseSync): void {
  try {
    const expectedSql: Record<string, string> = { search_docs: searchDocsSql, search_files: searchFilesSql, search_dirty: searchDirtySql, ...itemTriggerSql };
    const placeholders = Object.keys(expectedSql).map(() => '?').join(', ');
    const storedRows = database.prepare(`SELECT name, sql FROM sqlite_master WHERE name IN (${placeholders})`).all(...Object.keys(expectedSql)) as { name: string; sql: string }[];
    const storedSql = new Map(storedRows.map(row => [row.name, row.sql]));
    const isSchemaCurrent = Object.entries(expectedSql).every(([name, sql]) => storedSql.get(name) === sql);
    if (isSchemaCurrent) {
      // Dirty rows are left for the background drain; the sync check compares only the rows that are not dirty.
      const dirtyCount = countSearchDirty(database);
      const docCount = (database.prepare('SELECT COUNT(*) AS doc_count FROM search_docs WHERE rowid < ? AND rowid NOT IN (SELECT rowid FROM search_dirty)').get(storyDocOffset) as { doc_count: number }).doc_count;
      const itemCount = (database.prepare('SELECT COUNT(*) AS item_count FROM items WHERE rowid NOT IN (SELECT rowid FROM search_dirty)').get() as { item_count: number }).item_count;
      if (docCount === itemCount) {
        if (dirtyCount > 0) {
          diagnostics.log('search_dirty_deferred', { dirtyCount, meaning: 'the search index is in step apart from these changed rows; the background drain after startup rewrites them instead of the startup path' });
        }

        return;
      }

      diagnostics.log('search_index_out_of_step', { dirtyCount, docCount, itemCount, action: 'the search index is rebuilt from the items table now' });
    }

    database.exec('BEGIN IMMEDIATE');
    for (const triggerName of Object.keys(itemTriggerSql)) {
      database.exec(`DROP TRIGGER IF EXISTS ${triggerName}`);
    }

    database.exec('DROP TABLE IF EXISTS search_docs');
    database.exec('DROP TABLE IF EXISTS search_files');
    database.exec('DROP TABLE IF EXISTS search_dirty');
    database.exec(searchDocsSql);
    database.exec(searchFilesSql);
    database.exec(searchDirtySql);
    database.exec(`INSERT INTO search_docs(${docColumnsSql}) SELECT ${docValuesSql('')} FROM items`);
    for (const triggerSql of Object.values(itemTriggerSql)) {
      database.exec(triggerSql);
    }

    database.exec('COMMIT');
    diagnostics.log('search_schema_rebuilt', { wasSchemaCurrent: isSchemaCurrent });
  } catch (error) {
    if (database.isTransaction) {
      database.exec('ROLLBACK');
    }

    diagnostics.log('search_schema_failed', { error: String(error), stack: error instanceof Error ? error.stack : undefined });
  }
}

function readProfile(text: string): string | null {
  const profile = parseProfile(text);
  return profile === 'none' ? null : profile;
}

async function readFirstBytes(path: string, fileSize: number): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const readLength = Math.min(fileSize, maximumFileBytes);
    const buffer = Buffer.alloc(readLength);
    const { bytesRead } = await handle.read(buffer, 0, readLength, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function statContainedFile(path: string, realRoot: string, reportedPaths: Set<string>): Promise<{ mtime: number; size: number } | undefined> {
  let fileStat: Stats;
  try {
    fileStat = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }

    throw error;
  }

  const isPlainFile = fileStat.isFile() && fileStat.nlink === 1;
  const isInsideRoot = isPlainFile && (await realpath(path)).startsWith(`${realRoot}${sep}`);
  if (!isInsideRoot) {
    if (reportedPaths.has(path)) {
      return undefined;
    }

    reportedPaths.add(path);
    diagnostics.log('search_file_refused', {
      path,
      realRoot,
      isFile: fileStat.isFile(),
      isSymbolicLink: fileStat.isSymbolicLink(),
      linkCount: fileStat.nlink,
      meaning: 'the story file is a link, has more than one hard link or resolves outside its story root, so it is treated as absent and never read or indexed',
    });
    return undefined;
  }

  return { mtime: fileStat.mtimeMs, size: fileStat.size };
}

export function createSearchIndex(database: DatabaseSync): SearchIndex {
  const reportedSkippedPaths = new Set<string>();
  let inFlightSync: Promise<void> | undefined;
  let backgroundDrain: { triggers: string[] } | undefined;

  async function runBackgroundDrain(state: { triggers: string[] }): Promise<void> {
    const startedAt = performance.now();
    let drainedCount = 0;
    let batchCount = 0;
    let longestBatchMilliseconds = 0;
    while (database.isOpen) {
      const batchStartedAt = performance.now();
      const batchDrainedCount = drainDirtyRows(database, backgroundDrainBatchSize);
      longestBatchMilliseconds = Math.max(longestBatchMilliseconds, performance.now() - batchStartedAt);
      if (batchDrainedCount === 0) {
        break;
      }

      drainedCount += batchDrainedCount;
      batchCount += 1;
      await new Promise<void>(resolveYield => setImmediate(resolveYield));
    }

    if (drainedCount > 0) {
      diagnostics.log('search_dirty_background_drained', {
        triggers: state.triggers,
        drainedCount,
        batchCount,
        batchSize: backgroundDrainBatchSize,
        longestBatchMilliseconds: Math.round(longestBatchMilliseconds),
        milliseconds: Math.round(performance.now() - startedAt),
        isDatabaseOpen: database.isOpen,
        meaning: 'changed item rows were rewritten into the search index in batches between requests, so the next search does not pay for them',
      });
    }
  }

  function drainInBackground(trigger: string): void {
    if (backgroundDrain !== undefined) {
      backgroundDrain.triggers.push(trigger);
      return;
    }

    const state = { triggers: [trigger] };
    backgroundDrain = state;
    setImmediate(() => {
      runBackgroundDrain(state)
        .catch(error => {
          diagnostics.warn('search_dirty_background_failed', {
            triggers: state.triggers,
            errorName: error instanceof Error ? error.name : 'unknown',
            error: String(error),
            action: 'the rows left stay dirty; the next search drains them inline and the next tick or refresh tries the background drain again',
          });
        })
        .finally(() => {
          backgroundDrain = undefined;
        });
    });
  }

  async function collectStory(storyRoot: string, realRoot: string, storyId: string, knownByPath: Map<string, KnownFile>, seenPaths: Set<string>, collected: CollectedFile[]): Promise<void> {
    const storyFolder = join(storyRoot, storyId);
    const statePath = join(storyFolder, stateFileName);
    const stateStat = await statContainedFile(statePath, realRoot, reportedSkippedPaths);
    const knownState = knownByPath.get(statePath);
    const hasStateChanged = stateStat === undefined
      ? knownState !== undefined
      : knownState === undefined || knownState.mtime !== stateStat.mtime || knownState.size !== stateStat.size;

    const presentFiles: { fileName: string; path: string; mtime: number; size: number }[] = [];
    for (const fileName of storyFileNames) {
      const path = join(storyFolder, fileName);
      const fileStat = await statContainedFile(path, realRoot, reportedSkippedPaths);
      if (fileStat !== undefined) {
        presentFiles.push({ fileName, path, ...fileStat });
      }
    }

    if (presentFiles.length === 0) {
      return;
    }

    if (stateStat !== undefined) {
      seenPaths.add(statePath);
    }

    const changedFiles = presentFiles.filter(file => {
      const known = knownByPath.get(file.path);
      return hasStateChanged || known === undefined || known.mtime !== file.mtime || known.size !== file.size;
    });
    for (const file of presentFiles) {
      seenPaths.add(file.path);
    }

    if (changedFiles.length === 0) {
      return;
    }

    const profile = stateStat === undefined ? null : readProfile(await readFirstBytes(statePath, stateStat.size));
    if (stateStat !== undefined && hasStateChanged) {
      collected.push({ path: statePath, mtime: stateStat.mtime, size: stateStat.size, story: storyId, doc: undefined });
    }

    for (const file of changedFiles) {
      try {
        const text = await readFirstBytes(file.path, file.size);
        collected.push({
          path: file.path,
          mtime: file.mtime,
          size: file.size,
          story: storyId,
          doc: { text, profile, title: `${storyId} / ${file.fileName}`, ref: `${storyId}/${file.fileName}`, time: new Date(file.mtime).toISOString() },
        });
      } catch (error) {
        logSkippedFile(file.path, error);
      }
    }
  }

  function logSkippedFile(path: string, error: unknown): void {
    if (reportedSkippedPaths.has(path)) {
      return;
    }

    reportedSkippedPaths.add(path);
    diagnostics.log('search_file_skipped', { path, error: String(error), meaning: 'the file could not be read, so its old index entry (if any) is kept and it is retried on the next search' });
  }

  async function runSync(storyRoots: string[]): Promise<void> {
    const knownRows = database.prepare('SELECT id, path, mtime, size, story FROM search_files').all() as unknown as KnownFile[];
    const knownByPath = new Map(knownRows.map(row => [row.path, row]));
    const seenPaths = new Set<string>();
    const configuredRoots = storyRoots.map(configuredRoot => resolve(configuredRoot));
    const listedRoots: string[] = [];
    const collected: CollectedFile[] = [];

    for (const configuredRoot of storyRoots) {
      const storyRoot = resolve(configuredRoot);
      let entryNames: string[];
      let realRoot: string;
      try {
        realRoot = await realpath(storyRoot);
        const entries = await readdir(storyRoot, { withFileTypes: true });
        entryNames = entries.filter(entry => entry.isDirectory() && isStoryId(entry.name)).map(entry => entry.name);
      } catch (error) {
        diagnostics.log('search_root_unreadable', { storyRoot, error: String(error), meaning: 'this root is skipped and none of its indexed files are removed' });
        continue;
      }

      listedRoots.push(storyRoot);
      for (const storyId of entryNames) {
        try {
          const realStoryFolder = await realpath(join(storyRoot, storyId));
          if (!realStoryFolder.startsWith(`${realRoot}${sep}`)) {
            continue;
          }

          await collectStory(storyRoot, realRoot, storyId, knownByPath, seenPaths, collected);
        } catch (error) {
          logSkippedFile(join(storyRoot, storyId), error);
          for (const known of knownRows) {
            if (known.path.startsWith(join(storyRoot, storyId) + sep)) {
              seenPaths.add(known.path);
            }
          }
        }
      }
    }

    const upsertFileStatement = database.prepare(`INSERT INTO search_files (path, mtime, size, story) VALUES (?, ?, ?, ?)
      ON CONFLICT (path) DO UPDATE SET mtime = excluded.mtime, size = excluded.size, story = excluded.story RETURNING id`);
    const deleteDocStatement = database.prepare('DELETE FROM search_docs WHERE rowid = ?');
    const insertDocStatement = database.prepare(`INSERT INTO search_docs(${docColumnsSql}) VALUES (?, '${storyFileKind}', ?, ?, ?, ?, ?)`);
    const deleteFileStatement = database.prepare('DELETE FROM search_files WHERE id = ?');
    const vanishedRows = knownRows.filter(row => !seenPaths.has(row.path) && (listedRoots.some(listedRoot => row.path.startsWith(listedRoot + sep)) || !configuredRoots.some(configuredRoot => row.path.startsWith(configuredRoot + sep))));

    database.exec('BEGIN IMMEDIATE');
    try {
      for (const file of collected) {
        const fileId = (upsertFileStatement.get(file.path, file.mtime, file.size, file.story) as { id: number }).id;
        if (file.doc !== undefined) {
          deleteDocStatement.run(storyDocOffset + fileId);
          insertDocStatement.run(storyDocOffset + fileId, file.doc.ref, file.doc.profile, file.doc.time, file.doc.title, file.doc.text);
        }
      }

      for (const row of vanishedRows) {
        deleteDocStatement.run(storyDocOffset + row.id);
        deleteFileStatement.run(row.id);
      }

      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }

    diagnostics.log('search_story_files_synced', { rootCount: storyRoots.length, listedRootCount: listedRoots.length, reindexedCount: collected.length, removedCount: vanishedRows.length });
  }

  return {
    syncStoryFiles(storyRoots) {
      if (inFlightSync === undefined) {
        inFlightSync = runSync(storyRoots).finally(() => {
          inFlightSync = undefined;
        });
      }

      return inFlightSync;
    },

    drainInBackground,

    search(queryText, options) {
      const matchText = buildMatchQuery(queryText);
      if (matchText === null) {
        return [];
      }

      drainSearchDirty(database);
      const scopeCondition = options.scope === undefined ? '1 = 1' : (scopeConditionSql[options.scope] ?? '1 = 0');
      return database.prepare(`SELECT search_docs.kind AS kind, search_docs.ref AS ref, search_docs.profile AS profile, search_docs.time AS time, search_docs.title AS title,
          snippet(search_docs, 5, '', '', '...', 12) AS snippet, items.source AS source, items.url AS url
        FROM search_docs
        LEFT JOIN items ON items.rowid = search_docs.rowid AND search_docs.kind <> '${storyFileKind}'
        WHERE search_docs MATCH ? AND (search_docs.kind = '${storyFileKind}' OR search_docs.time >= ?) AND ${scopeCondition}
        ORDER BY bm25(search_docs, 0, 0, 0, 0, 10.0, 1.0)
        LIMIT ?`).all(matchText, options.itemCutoff, options.limit) as unknown as SearchHit[];
    },
  };
}
