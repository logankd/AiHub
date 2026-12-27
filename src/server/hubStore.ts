import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as diagnostics from './diagnostics.ts';
import { migrateHubDatabase } from './hubMigrations.ts';
import { createSearchIndex, retentionCutoff } from './searchIndex.ts';
import type { SearchIndex } from './searchIndex.ts';

const busyTimeoutMilliseconds = 2000;
const millisecondsPerDay = 24 * 60 * 60 * 1000;
export const calendarSource = 'calendar';
export const notesSource = 'notes';
export const meetingSources = [calendarSource, notesSource];
export const minimumMeetingRetentionDays = 30;
const storyLinksLimit = 500;

// The one retention rule: a row is kept whole until its item time (end time for an event) is older than its
// source's retention, then the row and its links are deleted. Meetings keep at least 30 days; every other source
// keeps the configured retention.
export function retentionDaysForSource(source: string, retentionDays: number): number {
  return meetingSources.includes(source) ? Math.max(retentionDays, minimumMeetingRetentionDays) : retentionDays;
}

export interface HubItemInput {
  source: string;
  externalId: string;
  threadId?: string;
  title: string;
  sender?: string;
  time?: string;
  text?: string;
  url?: string;
  kind: string;
  fetchedAt: string;
  endAt?: string;
  details?: Record<string, unknown>;
}

export interface HubItemRow {
  source: string;
  externalId: string;
  threadId: string | null;
  title: string;
  sender: string | null;
  time: string;
  text: string | null;
  url: string | null;
  kind: string;
  summary: string | null;
  state: string;
  profile: string | null;
  fetchedAt: string;
  kindOverride: string | null;
  snoozeUntil: string | null;
  shownKind: string;
  endAt: string | null;
  details: Record<string, unknown> | null;
  firstSeenAt?: string | null;
}

export interface ListItemsQuery {
  source?: string;
  since?: string;
  until?: string;
  state?: string;
  kind?: string;
  limit: number;
}

export interface UpsertRetention {
  now: Date;
  retentionDays: number;
}

export interface ThreadDetailInput {
  externalId: string;
  time?: string;
  text?: string;
}

export interface ReplaceWindow {
  source: string;
  fromTime: string;
  untilTime: string;
}

interface DeletedItemId {
  source: string;
  externalId: string;
}

export interface PatchItemInput {
  state?: string;
  snoozeUntil?: string | null;
  kindOverride?: string | null;
}

export interface ThreadSummary {
  externalId: string;
  kind: string;
  summary: string;
  asks: { text: string; due?: string }[];
  links: { targetKind: string; targetId: string }[];
}

export interface ApplySummariesInput {
  source: string;
  cutoff: string;
  now: string;
  summaries: ThreadSummary[];
}

export interface HubLinkRow {
  source: string;
  externalId: string;
  targetKind: string;
  targetId: string;
  origin: string;
  status: string;
  rule: string | null;
  createdAt: string;
  targetTitle?: string | null;
  targetTime?: string | null;
}

export interface RuleLinkInput {
  source: string;
  externalId: string;
  targetKind: string;
  targetId: string;
  rule: string;
}

export interface NextStepsInput {
  source: string;
  externalId: string;
  texts: string[];
}

export interface DerivedInput {
  links: RuleLinkInput[];
  nextSteps?: NextStepsInput[];
}

export interface LinkKey {
  source: string;
  externalId: string;
  targetKind: string;
  targetId: string;
}

export interface StoryLinkRow extends HubLinkRow {
  title: string | null;
  url: string | null;
  sender: string | null;
  time: string | null;
}

export interface StoryLinkCount {
  storyId: string;
  count: number;
}

export interface HubTaskRow {
  id: string;
  text: string;
  due: string | null;
  state: string;
  origin: string;
  source: string | null;
  externalId: string | null;
  profile: string | null;
  createdAt: string;
  snoozeUntil?: string | null;
  estimateMinutes?: number | null;
  plannedFor?: string | null;
}

export interface HubTaskWithItemRow extends HubTaskRow {
  snoozeUntil: string | null;
  estimateMinutes: number | null;
  plannedFor: string | null;
  itemTitle: string | null;
  itemUrl: string | null;
}

export interface ManualTaskInput {
  text: string;
  due: string | null;
  now: Date;
}

export interface PatchTaskInput {
  state: string;
  snoozeUntil: string | null;
}

export interface PatchTaskPlanInput {
  estimateMinutes?: number | null;
  plannedFor?: string | null;
}

export interface StartRunInput {
  id: string;
  trigger: string;
  sources: string[];
  startedAt: string;
  attempt: number;
}

export interface FinishRunInput {
  id: string;
  status: 'success' | 'partial' | 'failed';
  endedAt: string;
  attempt: number;
  costUsd?: number;
  durationMs?: number;
  itemCounts: Record<string, number>;
  error?: HubRunFailure[];
}

export interface HubRunFailure {
  source: string;
  failure: string;
  callId?: string;
  after?: string;
  before?: string;
  failCount?: number;
}

export interface HubRunRow {
  id: string;
  trigger: string;
  sources: string[];
  startedAt: string;
  endedAt: string | null;
  status: string;
  attempt: number;
  costUsd: number | null;
  durationMs: number | null;
  itemCounts: Record<string, number>;
  error: HubRunFailure[] | null;
}

export interface AcquireLockInput {
  runId: string;
  pid: number;
  port: number;
  leaseMilliseconds: number;
  now: Date;
}

export type AcquireLockResult = { isAcquired: true } | { isAcquired: false; holderRunId: string };

export interface HubStore {
  upsertItems(items: HubItemInput[], retention?: UpsertRetention, replaceWindows?: ReplaceWindow[], derived?: DerivedInput): { deletedIds: DeletedItemId[] };
  deleteExpiredItems(now: Date, retentionDays: number, sources: string[]): number;
  listItems(query: ListItemsQuery): HubItemRow[];
  readItem(source: string, externalId: string): HubItemRow | undefined;
  readNextItem(source: string, afterIso: string): HubItemRow | undefined;
  patchItem(source: string, externalId: string, patch: PatchItemInput): HubItemRow | undefined;
  patchThread(source: string, threadId: string, patch: { state: string; snoozeUntil: string | null }, untilTime: string): number;
  countNewAsks(): { source: string; count: number }[];
  countNewItems(source: string, excludedKind?: string): number;
  countItemsSince(source: string, sinceIso: string): number;
  countTasksSince(sinceIso: string): number;
  readChangeStamp(): number;
  wakeSnoozedItems(now: Date): number;
  readLastFetchedAt(source: string): Date | undefined;
  countInsertedEligible(query: { source: string; seenAt: string }): number;
  listItemsWithoutDetails(query: { source: string; fetchedSince: string; limit: number }): HubItemRow[];
  setThreadDetails(source: string, details: ThreadDetailInput[], retention: UpsertRetention, links?: RuleLinkInput[]): number;
  listUnsummarisedThreads(query: { source: string; cutoff: string; limit: number }): HubItemRow[];
  listUnsummarisedSlackThreads(query: { source: string; cutoff: string; limit: number }): HubItemRow[];
  listThreadTexts(source: string, threadId: string, limit: number): HubItemRow[];
  applySummaries(input: ApplySummariesInput): number;
  listLinks(source: string, externalId: string): HubLinkRow[];
  patchLink(key: LinkKey, status: 'confirmed' | 'rejected'): HubLinkRow | undefined | 'refused';
  listLinksBySource(source: string, status: string | undefined, limit: number): HubLinkRow[];
  countStoryLinks(): StoryLinkCount[];
  listStoryLinks(storyId: string): StoryLinkRow[];
  findSlackItem(externalId: string): HubItemRow | undefined;
  listTasks(query: { state?: string; limit: number }): HubTaskRow[];
  listTasksWithItems(query: { state?: string; limit: number }): HubTaskWithItemRow[];
  insertManualTask(input: ManualTaskInput): HubTaskWithItemRow;
  patchTask(id: string, patch: PatchTaskInput): HubTaskWithItemRow | undefined;
  patchTaskPlan(id: string, patch: PatchTaskPlanInput): HubTaskWithItemRow | undefined;
  planTasks(ids: string[], plannedFor: string): number;
  wakeSnoozedTasks(now: Date): number;
  startRun(input: StartRunInput): void;
  finishRun(input: FinishRunInput): boolean;
  listRuns(limit: number): HubRunRow[];
  listRunsWithSourceSince(source: string, sinceIso: string): HubRunRow[];
  readRun(id: string): HubRunRow | undefined;
  readLastSuccess(): HubRunRow | undefined;
  tryAcquireLock(input: AcquireLockInput): AcquireLockResult;
  releaseLock(runId: string): void;
  closeStaleRuns(now: Date): number;
  listItemSources(): string[];
  search: SearchIndex;
  close(): void;
}

export function openHubStore(path: string, options: { isPidAlive: (pid: number) => boolean }): HubStore {
  mkdirSync(dirname(path), { recursive: true });
  const database = new DatabaseSync(path, { timeout: busyTimeoutMilliseconds });
  database.exec('PRAGMA journal_mode = WAL');
  database.exec(`CREATE TABLE IF NOT EXISTS items (
    source TEXT NOT NULL, external_id TEXT NOT NULL, thread_id TEXT, title TEXT NOT NULL, sender TEXT,
    time TEXT NOT NULL, text TEXT, url TEXT, kind TEXT NOT NULL, summary TEXT,
    state TEXT NOT NULL DEFAULT 'new', profile TEXT, fetched_at TEXT NOT NULL,
    PRIMARY KEY (source, external_id))`);
  database.exec('CREATE INDEX IF NOT EXISTS items_time ON items (time)');
  database.exec(`CREATE TABLE IF NOT EXISTS links (
    source TEXT NOT NULL, external_id TEXT NOT NULL, target_kind TEXT NOT NULL, target_id TEXT NOT NULL,
    origin TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'suggested', rule TEXT, created_at TEXT NOT NULL,
    PRIMARY KEY (source, external_id, target_kind, target_id))`);
  database.exec(`CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, text TEXT NOT NULL, due TEXT, state TEXT NOT NULL DEFAULT 'open', origin TEXT NOT NULL,
    source TEXT, external_id TEXT, profile TEXT, created_at TEXT NOT NULL)`);
  database.exec('CREATE INDEX IF NOT EXISTS tasks_item ON tasks (source, external_id)');
  database.exec(`CREATE TABLE IF NOT EXISTS fetchRuns (
    id TEXT PRIMARY KEY, trigger TEXT NOT NULL, sources TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT,
    status TEXT NOT NULL, attempt INTEGER NOT NULL, cost_usd REAL, duration_ms INTEGER,
    item_counts TEXT NOT NULL, error TEXT)`);
  database.exec(`CREATE TABLE IF NOT EXISTS runLock (
    id INTEGER PRIMARY KEY CHECK (id = 1), run_id TEXT NOT NULL, owner_pid INTEGER NOT NULL,
    owner_port INTEGER NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL)`);
  migrateHubDatabase(database);

  const upsertStatement = database.prepare(`INSERT INTO items (source, external_id, thread_id, title, sender, time, text, url, kind, fetched_at, end_at, details, first_seen_at)
    VALUES ($p1, $p2, $p3, $p4, $p5, COALESCE($p6, $p10), CASE WHEN $p11 IS NOT NULL AND COALESCE($p6, $p10) < $p11 THEN NULL ELSE $p7 END, $p8, $p9, $p10, $p12, $p13, $p10)
    ON CONFLICT (source, external_id) DO UPDATE SET
      thread_id = excluded.thread_id, title = excluded.title, sender = excluded.sender, time = COALESCE($p6, items.time),
      text = CASE WHEN $p11 IS NOT NULL AND COALESCE($p6, items.time) < $p11 THEN NULL ELSE excluded.text END,
      summary = CASE WHEN $p11 IS NOT NULL AND COALESCE($p6, items.time) < $p11 THEN NULL ELSE items.summary END,
      url = excluded.url, kind = excluded.kind, fetched_at = excluded.fetched_at,
      end_at = excluded.end_at, details = excluded.details`);
  const listWindowItemsStatement = database.prepare('SELECT external_id FROM items WHERE source = ? AND time >= ? AND time < ?');
  const deleteItemStatement = database.prepare('DELETE FROM items WHERE source = ? AND external_id = ?');
  const deleteItemLinksStatement = database.prepare('DELETE FROM links WHERE source = ? AND external_id = ?');
  const startRunStatement = database.prepare(`INSERT INTO fetchRuns (id, trigger, sources, started_at, status, attempt, item_counts)
    VALUES (?, ?, ?, ?, 'running', ?, '{}')`);
  const finishRunStatement = database.prepare(`UPDATE fetchRuns
    SET status = ?, ended_at = ?, attempt = ?, cost_usd = ?, duration_ms = ?, item_counts = ?, error = ?
    WHERE id = ? AND status = 'running'`);
  const readLockStatement = database.prepare('SELECT run_id, owner_pid, owner_port, expires_at FROM runLock WHERE id = 1');
  const writeLockStatement = database.prepare(`INSERT OR REPLACE INTO runLock (id, run_id, owner_pid, owner_port, acquired_at, expires_at)
    VALUES (1, ?, ?, ?, ?, ?)`);
  const listItemsStatement = database.prepare(`SELECT * FROM items
    WHERE (? IS NULL OR source = ?) AND (? IS NULL OR time >= ?) AND (? IS NULL OR time <= ?)
      AND (? IS NULL OR state = ?) AND (? IS NULL OR COALESCE(kind_override, kind) = ?)
    ORDER BY time DESC LIMIT ?`);
  const readItemStatement = database.prepare('SELECT * FROM items WHERE source = ? AND external_id = ?');
  const readNextItemStatement = database.prepare('SELECT * FROM items WHERE source = ? AND time > ? ORDER BY time ASC LIMIT 1');
  const patchItemStatement = database.prepare('UPDATE items SET state = ?, snooze_until = ?, kind_override = ? WHERE source = ? AND external_id = ?');
  const patchThreadStatement = database.prepare("UPDATE items SET state = ?, snooze_until = ? WHERE source = ? AND thread_id = ? AND time <= ? AND (? = 0 OR state <> 'done')");
  const countNewAsksStatement = database.prepare("SELECT source, COUNT(*) AS ask_count FROM items WHERE state = 'new' AND COALESCE(kind_override, kind) = 'ask' GROUP BY source ORDER BY source");
  const countNewItemsStatement = database.prepare("SELECT COUNT(*) AS item_count FROM items WHERE source = $p1 AND state = 'new' AND ($p2 IS NULL OR COALESCE(kind_override, kind) <> $p2)");
  const countItemsSinceStatement = database.prepare('SELECT COUNT(*) AS item_count FROM items WHERE source = ? AND first_seen_at > ?');
  const countTasksSinceStatement = database.prepare('SELECT COUNT(*) AS task_count FROM tasks WHERE created_at > ?');
  const readChangeStampStatement = database.prepare('SELECT total_changes() AS changes');
  const wakeSnoozedStatement = database.prepare("UPDATE items SET state = 'new', snooze_until = NULL WHERE state = 'snoozed' AND snooze_until IS NOT NULL AND snooze_until <= ?");
  const readLastFetchedAtStatement = database.prepare('SELECT MAX(fetched_at) AS last_fetched_at FROM items WHERE source = ?');
  const eligibleKindsSql = "COALESCE(kind_override, kind) IN ('ask', 'meeting', 'fyi')";
  const countInsertedEligibleStatement = database.prepare(`SELECT COUNT(*) AS inserted_count FROM items WHERE source = ? AND first_seen_at = ? AND fetched_at = ? AND ${eligibleKindsSql}`);
  const listItemsWithoutDetailsStatement = database.prepare(`SELECT * FROM items
    WHERE source = ? AND details IS NULL AND fetched_at >= ?
    ORDER BY fetched_at DESC, first_seen_at DESC, length(external_id) DESC, external_id DESC LIMIT ?`);
  const setThreadDetailsStatement = database.prepare(`UPDATE items SET time = COALESCE($p1, time),
      text = CASE WHEN $p2 IS NOT NULL AND COALESCE($p1, time) < $p2 THEN NULL ELSE $p3 END, details = $p4
    WHERE source = $p5 AND external_id = $p6`);
  const listUnsummarisedStatement = database.prepare(`SELECT * FROM items
    WHERE source = ? AND state = 'new' AND summary IS NULL AND ${eligibleKindsSql} AND time >= ?
    ORDER BY time DESC LIMIT ?`);
  const listUnsummarisedSlackStatement = database.prepare(`SELECT * FROM items AS candidate
    WHERE candidate.source = $p1 AND candidate.state = 'new' AND candidate.time >= $p2
      AND COALESCE(candidate.kind_override, candidate.kind) IN ('ask', 'meeting', 'fyi')
      AND NOT EXISTS (SELECT 1 FROM items AS sibling
        WHERE sibling.source = candidate.source AND COALESCE(sibling.thread_id, sibling.external_id) = COALESCE(candidate.thread_id, candidate.external_id) AND sibling.summary IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM items AS newer
        WHERE newer.source = candidate.source AND COALESCE(newer.thread_id, newer.external_id) = COALESCE(candidate.thread_id, candidate.external_id)
          AND newer.state = 'new' AND newer.time >= $p2 AND COALESCE(newer.kind_override, newer.kind) IN ('ask', 'meeting', 'fyi')
          AND (newer.time > candidate.time OR (newer.time = candidate.time AND newer.external_id > candidate.external_id)))
    ORDER BY candidate.time DESC LIMIT $p3`);
  const listThreadTextsStatement = database.prepare(`SELECT * FROM items
    WHERE source = ? AND COALESCE(thread_id, external_id) = ?
    ORDER BY time DESC, external_id DESC LIMIT ?`);
  const applySummaryStatement = database.prepare(`UPDATE items SET summary = $p1,
      kind_override = CASE WHEN $p2 <> kind THEN COALESCE(kind_override, $p2) ELSE kind_override END
    WHERE source = $p3 AND external_id = $p4 AND summary IS NULL AND time >= $p5`);
  const insertTaskStatement = database.prepare('INSERT INTO tasks (id, text, due, state, origin, source, external_id, profile, created_at) VALUES (?, ?, ?, \'open\', \'model\', ?, ?, NULL, ?)');
  const insertLinkStatement = database.prepare('INSERT OR IGNORE INTO links (source, external_id, target_kind, target_id, origin, status, rule, created_at) VALUES (?, ?, ?, ?, \'model\', \'suggested\', NULL, ?)');
  const upsertRuleLinkStatement = database.prepare(`INSERT INTO links (source, external_id, target_kind, target_id, origin, status, rule, created_at)
    VALUES (?, ?, ?, ?, 'rule', 'confirmed', ?, ?)
    ON CONFLICT (source, external_id, target_kind, target_id) DO UPDATE SET status = 'confirmed', origin = 'rule', rule = excluded.rule
    WHERE links.status = 'suggested'`);
  const readLinkStatement = database.prepare('SELECT * FROM links WHERE source = ? AND external_id = ? AND target_kind = ? AND target_id = ?');
  const patchLinkStatement = database.prepare('UPDATE links SET status = ? WHERE source = ? AND external_id = ? AND target_kind = ? AND target_id = ?');
  // Meeting and item targets are stored by id only; look up the target item so chips can show its name instead of a raw id.
  const linkTargetSql = `SELECT links.*, target.title AS target_title, target.time AS target_time
    FROM links LEFT JOIN items AS target ON links.target_kind IN ('meeting', 'item')
      AND (target.external_id = links.target_id OR target.source || '|' || target.external_id = links.target_id)`;
  const listLinksBySourceStatement = database.prepare(`${linkTargetSql} WHERE links.source = ? AND (? IS NULL OR links.status = ?) GROUP BY links.source, links.external_id, links.target_kind, links.target_id ORDER BY links.created_at DESC, links.external_id, links.target_kind, links.target_id LIMIT ?`);
  const countStoryLinksStatement = database.prepare("SELECT target_id, COUNT(*) AS link_count FROM links WHERE target_kind = 'story' AND status = 'confirmed' GROUP BY target_id ORDER BY target_id");
  const listStoryLinksStatement = database.prepare(`SELECT links.*, items.title AS item_title, items.url AS item_url, items.sender AS item_sender, items.time AS item_time
    FROM links LEFT JOIN items ON items.source = links.source AND items.external_id = links.external_id
    WHERE links.target_kind = 'story' AND links.target_id = ? AND links.status IN ('confirmed', 'suggested')
    ORDER BY items.time DESC, links.external_id LIMIT ?`);
  const findSlackItemStatement = database.prepare("SELECT * FROM items WHERE source LIKE 'slack:%' AND external_id = ? LIMIT 1");
  const listLinksStatement = database.prepare(`${linkTargetSql} WHERE links.source = ? AND links.external_id = ? GROUP BY links.source, links.external_id, links.target_kind, links.target_id ORDER BY links.created_at, links.target_kind, links.target_id`);
  const listTasksStatement = database.prepare('SELECT * FROM tasks WHERE (? IS NULL OR state = ?) ORDER BY created_at DESC LIMIT ?');
  const taskWithItemSql = `SELECT tasks.*, items.title AS item_title, items.url AS item_url
    FROM tasks LEFT JOIN items ON items.source = tasks.source AND items.external_id = tasks.external_id`;
  const listTasksWithItemsStatement = database.prepare(`${taskWithItemSql} WHERE (? IS NULL OR tasks.state = ?) ORDER BY tasks.created_at DESC LIMIT ?`);
  const readTaskWithItemStatement = database.prepare(`${taskWithItemSql} WHERE tasks.id = ?`);
  const insertManualTaskStatement = database.prepare("INSERT INTO tasks (id, text, due, state, origin, created_at) VALUES (?, ?, ?, 'open', 'manual', ?)");
  const patchTaskStatement = database.prepare('UPDATE tasks SET state = ?, snooze_until = ? WHERE id = ?');
  const planTasksStatement = database.prepare("UPDATE tasks SET planned_for = ? WHERE id IN (SELECT value FROM json_each(?)) AND state = 'open'");
  const wakeSnoozedTasksStatement = database.prepare("UPDATE tasks SET state = 'open', snooze_until = NULL WHERE state = 'snoozed' AND snooze_until IS NOT NULL AND snooze_until <= ?");
  const insertNextStepStatement = database.prepare("INSERT OR IGNORE INTO tasks (id, text, due, state, origin, source, external_id, created_at) VALUES (?, ?, NULL, 'open', 'notes', ?, ?, ?)");
  const deleteDroppedNextStepsStatement = database.prepare("DELETE FROM tasks WHERE source = ? AND external_id = ? AND origin = 'notes' AND state = 'open' AND text NOT IN (SELECT value FROM json_each(?))");
  const listRunsStatement = database.prepare('SELECT * FROM fetchRuns ORDER BY started_at DESC LIMIT ?');
  const listRunsWithSourceSinceStatement = database.prepare(`SELECT * FROM fetchRuns
    WHERE (started_at > ? OR ended_at > ?) AND EXISTS (SELECT 1 FROM json_each(fetchRuns.sources) WHERE json_each.value = ?)
    ORDER BY started_at DESC`);
  const readRunStatement = database.prepare('SELECT * FROM fetchRuns WHERE id = ?');
  const readLastSuccessStatement = database.prepare("SELECT * FROM fetchRuns WHERE status = 'success' ORDER BY ended_at DESC LIMIT 1");
  const releaseLockStatement = database.prepare('DELETE FROM runLock WHERE id = 1 AND run_id = ?');
  const closeStaleRunsStatement = database.prepare(`UPDATE fetchRuns SET status = 'failed', ended_at = ?, error = ? WHERE status = 'running' AND (? IS NULL OR id <> ?)`);
  const listItemSourcesStatement = database.prepare('SELECT DISTINCT source FROM items ORDER BY source');
  const search = createSearchIndex(database);

  function runInTransaction<Result>(callback: () => Result): Result {
    database.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      database.exec('COMMIT');
      return result;
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }

  function toRunRow(row: Record<string, unknown>): HubRunRow {
    return {
      id: row.id as string,
      trigger: row.trigger as string,
      sources: JSON.parse(row.sources as string) as string[],
      startedAt: row.started_at as string,
      endedAt: row.ended_at as string | null,
      status: row.status as string,
      attempt: row.attempt as number,
      costUsd: row.cost_usd as number | null,
      durationMs: row.duration_ms as number | null,
      itemCounts: JSON.parse(row.item_counts as string) as Record<string, number>,
      error: row.error === null ? null : (JSON.parse(row.error as string) as HubRunFailure[]),
    };
  }

  function parseDetails(detailsText: string | null): Record<string, unknown> | null {
    if (detailsText === null) {
      return null;
    }

    return JSON.parse(detailsText) as Record<string, unknown>;
  }

  function toItemRow(row: Record<string, unknown>): HubItemRow {
    return {
      source: row.source as string,
      externalId: row.external_id as string,
      threadId: row.thread_id as string | null,
      title: row.title as string,
      sender: row.sender as string | null,
      time: row.time as string,
      text: row.text as string | null,
      url: row.url as string | null,
      kind: row.kind as string,
      summary: row.summary as string | null,
      state: row.state as string,
      profile: row.profile as string | null,
      fetchedAt: row.fetched_at as string,
      kindOverride: row.kind_override as string | null,
      snoozeUntil: row.snooze_until as string | null,
      shownKind: (row.kind_override ?? row.kind) as string,
      endAt: row.end_at as string | null,
      details: parseDetails(row.details as string | null),
      firstSeenAt: row.first_seen_at as string | null,
    };
  }

  function toLinkRow(row: Record<string, unknown>): HubLinkRow {
    return {
      source: row.source as string,
      externalId: row.external_id as string,
      targetKind: row.target_kind as string,
      targetId: row.target_id as string,
      origin: row.origin as string,
      status: row.status as string,
      rule: row.rule as string | null,
      createdAt: row.created_at as string,
      ...(row.target_title === undefined ? {} : { targetTitle: row.target_title as string | null, targetTime: row.target_time as string | null }),
    };
  }

  function toTaskWithItemRow(row: Record<string, unknown>): HubTaskWithItemRow {
    return {
      id: row.id as string,
      text: row.text as string,
      due: row.due as string | null,
      state: row.state as string,
      origin: row.origin as string,
      source: row.source as string | null,
      externalId: row.external_id as string | null,
      profile: row.profile as string | null,
      createdAt: row.created_at as string,
      snoozeUntil: row.snooze_until as string | null,
      estimateMinutes: row.estimate_minutes as number | null,
      plannedFor: row.planned_for as string | null,
      itemTitle: row.item_title as string | null,
      itemUrl: row.item_url as string | null,
    };
  }

  function writeRuleLinks(links: RuleLinkInput[], createdAt: string): void {
    for (const link of links) {
      upsertRuleLinkStatement.run(link.source, link.externalId, link.targetKind, link.targetId, link.rule, createdAt);
    }
  }

  function isLockLive(lock: Record<string, unknown>, now: Date): boolean {
    return new Date(lock.expires_at as string).getTime() > now.getTime() && options.isPidAlive(lock.owner_pid as number);
  }

  return {
    upsertItems(items, retention, replaceWindows, derived) {
      const cutoff = retention === undefined ? null : new Date(retention.now.getTime() - retention.retentionDays * millisecondsPerDay).toISOString();
      return runInTransaction(() => {
        for (const item of items) {
          upsertStatement.run({
            $p1: item.source,
            $p2: item.externalId,
            $p3: item.threadId ?? null,
            $p4: item.title,
            $p5: item.sender ?? null,
            $p6: item.time ?? null,
            $p7: item.text ?? null,
            $p8: item.url ?? null,
            $p9: item.kind,
            $p10: item.fetchedAt,
            $p11: cutoff,
            $p12: item.endAt ?? null,
            $p13: item.details === undefined ? null : JSON.stringify(item.details),
          });
        }

        const derivedAt = (retention?.now ?? new Date()).toISOString();
        writeRuleLinks(derived?.links ?? [], derivedAt);
        for (const nextSteps of derived?.nextSteps ?? []) {
          for (const stepText of nextSteps.texts) {
            insertNextStepStatement.run(randomUUID(), stepText, nextSteps.source, nextSteps.externalId, derivedAt);
          }

          deleteDroppedNextStepsStatement.run(nextSteps.source, nextSteps.externalId, JSON.stringify(nextSteps.texts));
        }

        const deletedIds: DeletedItemId[] = [];
        for (const replaceWindow of replaceWindows ?? []) {
          const upsertedIds = new Set(items.filter(item => item.source === replaceWindow.source).map(item => item.externalId));
          const windowRows = listWindowItemsStatement.all(replaceWindow.source, replaceWindow.fromTime, replaceWindow.untilTime) as { external_id: string }[];
          for (const windowRow of windowRows) {
            if (!upsertedIds.has(windowRow.external_id)) {
              deleteItemLinksStatement.run(replaceWindow.source, windowRow.external_id);
              deleteItemStatement.run(replaceWindow.source, windowRow.external_id);
              deletedIds.push({ source: replaceWindow.source, externalId: windowRow.external_id });
            }
          }
        }

        return { deletedIds };
      });
    },

    deleteExpiredItems(now, retentionDays, sources) {
      const cutoff = new Date(now.getTime() - retentionDays * millisecondsPerDay).toISOString();
      const placeholders = sources.map(() => '?').join(', ');
      return runInTransaction(() => {
        database.prepare(`DELETE FROM links WHERE (source, external_id) IN (SELECT source, external_id FROM items WHERE source IN (${placeholders}) AND COALESCE(end_at, time) < ?)`).run(...sources, cutoff);
        const result = database.prepare(`DELETE FROM items WHERE source IN (${placeholders}) AND COALESCE(end_at, time) < ?`).run(...sources, cutoff);
        return Number(result.changes);
      });
    },

    listItems(query) {
      const rows = listItemsStatement.all(
        query.source ?? null,
        query.source ?? null,
        query.since ?? null,
        query.since ?? null,
        query.until ?? null,
        query.until ?? null,
        query.state ?? null,
        query.state ?? null,
        query.kind ?? null,
        query.kind ?? null,
        query.limit,
      ) as Record<string, unknown>[];
      return rows.map(toItemRow);
    },

    readItem(source, externalId) {
      const row = readItemStatement.get(source, externalId) as Record<string, unknown> | undefined;
      return row === undefined ? undefined : toItemRow(row);
    },

    readNextItem(source, afterIso) {
      const row = readNextItemStatement.get(source, afterIso) as Record<string, unknown> | undefined;
      return row === undefined ? undefined : toItemRow(row);
    },

    patchItem(source, externalId, patch) {
      return runInTransaction(() => {
        const row = readItemStatement.get(source, externalId) as Record<string, unknown> | undefined;
        if (row === undefined) {
          return undefined;
        }

        const item = toItemRow(row);
        patchItemStatement.run(
          patch.state ?? item.state,
          patch.snoozeUntil === undefined ? item.snoozeUntil : patch.snoozeUntil,
          patch.kindOverride === undefined ? item.kindOverride : patch.kindOverride,
          source,
          externalId,
        );
        return toItemRow(readItemStatement.get(source, externalId) as Record<string, unknown>);
      });
    },

    patchThread(source, threadId, patch, untilTime) {
      const isSnooze = patch.state === 'snoozed' ? 1 : 0;
      const result = patchThreadStatement.run(patch.state, patch.snoozeUntil, source, threadId, untilTime, isSnooze);
      return Number(result.changes);
    },

    countNewAsks() {
      const rows = countNewAsksStatement.all() as { source: string; ask_count: number }[];
      return rows.map(row => ({ source: row.source, count: row.ask_count }));
    },

    countNewItems(source, excludedKind) {
      const row = countNewItemsStatement.get({ $p1: source, $p2: excludedKind ?? null }) as { item_count: number | bigint };
      return Number(row.item_count);
    },

    countItemsSince(source, sinceIso) {
      const row = countItemsSinceStatement.get(source, sinceIso) as { item_count: number | bigint };
      return Number(row.item_count);
    },

    countTasksSince(sinceIso) {
      const row = countTasksSinceStatement.get(sinceIso) as { task_count: number | bigint };
      return Number(row.task_count);
    },

    readChangeStamp() {
      const row = readChangeStampStatement.get() as { changes: number | bigint };
      return Number(row.changes);
    },

    wakeSnoozedItems(now) {
      const result = wakeSnoozedStatement.run(now.toISOString());
      return Number(result.changes);
    },

    readLastFetchedAt(source) {
      const row = readLastFetchedAtStatement.get(source) as { last_fetched_at: string | null };
      return row.last_fetched_at === null ? undefined : new Date(row.last_fetched_at);
    },

    countInsertedEligible(query) {
      const row = countInsertedEligibleStatement.get(query.source, query.seenAt, query.seenAt) as { inserted_count: number };
      return row.inserted_count;
    },

    listItemsWithoutDetails(query) {
      const rows = listItemsWithoutDetailsStatement.all(query.source, query.fetchedSince, query.limit) as Record<string, unknown>[];
      return rows.map(toItemRow);
    },

    setThreadDetails(source, details, retention, links) {
      const cutoff = retentionCutoff(retention.now, retention.retentionDays);
      const detailsText = JSON.stringify({ detailAt: retention.now.toISOString() });
      return runInTransaction(() => {
        let changedCount = 0;
        for (const detail of details) {
          const result = setThreadDetailsStatement.run({
            $p1: detail.time ?? null,
            $p2: cutoff,
            $p3: detail.text ?? null,
            $p4: detailsText,
            $p5: source,
            $p6: detail.externalId,
          });
          changedCount += Number(result.changes);
        }

        writeRuleLinks(links ?? [], retention.now.toISOString());
        return changedCount;
      });
    },

    listUnsummarisedThreads(query) {
      const rows = listUnsummarisedStatement.all(query.source, query.cutoff, query.limit) as Record<string, unknown>[];
      return rows.map(toItemRow);
    },

    listUnsummarisedSlackThreads(query) {
      const rows = listUnsummarisedSlackStatement.all({ $p1: query.source, $p2: query.cutoff, $p3: query.limit }) as Record<string, unknown>[];
      return rows.map(toItemRow);
    },

    listThreadTexts(source, threadId, limit) {
      const rows = listThreadTextsStatement.all(source, threadId, limit) as Record<string, unknown>[];
      return rows.map(toItemRow);
    },

    applySummaries(input) {
      return runInTransaction(() => {
        let appliedCount = 0;
        for (const thread of input.summaries) {
          const result = applySummaryStatement.run({
            $p1: thread.summary,
            $p2: thread.kind,
            $p3: input.source,
            $p4: thread.externalId,
            $p5: input.cutoff,
          });
          if (result.changes === 0) {
            continue;
          }

          appliedCount += 1;
          for (const ask of thread.asks) {
            insertTaskStatement.run(randomUUID(), ask.text, ask.due ?? null, input.source, thread.externalId, input.now);
          }

          for (const link of thread.links) {
            insertLinkStatement.run(input.source, thread.externalId, link.targetKind, link.targetId, input.now);
          }
        }

        return appliedCount;
      });
    },

    listLinks(source, externalId) {
      const rows = listLinksStatement.all(source, externalId) as Record<string, unknown>[];
      return rows.map(toLinkRow);
    },

    patchLink(key, status) {
      return runInTransaction(() => {
        const row = readLinkStatement.get(key.source, key.externalId, key.targetKind, key.targetId) as Record<string, unknown> | undefined;
        if (row === undefined) {
          return undefined;
        }

        const link = toLinkRow(row);
        if (link.status === status) {
          return link;
        }

        if (link.status === 'rejected') {
          return 'refused';
        }

        patchLinkStatement.run(status, key.source, key.externalId, key.targetKind, key.targetId);
        return toLinkRow(readLinkStatement.get(key.source, key.externalId, key.targetKind, key.targetId) as Record<string, unknown>);
      });
    },

    listLinksBySource(source, status, limit) {
      const rows = listLinksBySourceStatement.all(source, status ?? null, status ?? null, limit) as Record<string, unknown>[];
      return rows.map(toLinkRow);
    },

    countStoryLinks() {
      const rows = countStoryLinksStatement.all() as { target_id: string; link_count: number }[];
      return rows.map(row => ({ storyId: row.target_id, count: row.link_count }));
    },

    listStoryLinks(storyId) {
      const rows = listStoryLinksStatement.all(storyId, storyLinksLimit) as Record<string, unknown>[];
      return rows.map(row => ({
        ...toLinkRow(row),
        title: row.item_title as string | null,
        url: row.item_url as string | null,
        sender: row.item_sender as string | null,
        time: row.item_time as string | null,
      }));
    },

    findSlackItem(externalId) {
      const row = findSlackItemStatement.get(externalId) as Record<string, unknown> | undefined;
      return row === undefined ? undefined : toItemRow(row);
    },

    listTasks(query) {
      const rows = listTasksStatement.all(query.state ?? null, query.state ?? null, query.limit) as Record<string, unknown>[];
      return rows.map(row => ({
        id: row.id as string,
        text: row.text as string,
        due: row.due as string | null,
        state: row.state as string,
        origin: row.origin as string,
        source: row.source as string | null,
        externalId: row.external_id as string | null,
        profile: row.profile as string | null,
        createdAt: row.created_at as string,
      }));
    },

    listTasksWithItems(query) {
      const rows = listTasksWithItemsStatement.all(query.state ?? null, query.state ?? null, query.limit) as Record<string, unknown>[];
      return rows.map(toTaskWithItemRow);
    },

    insertManualTask(input) {
      const id = randomUUID();
      insertManualTaskStatement.run(id, input.text, input.due, input.now.toISOString());
      return toTaskWithItemRow(readTaskWithItemStatement.get(id) as Record<string, unknown>);
    },

    patchTask(id, patch) {
      return runInTransaction(() => {
        const row = readTaskWithItemStatement.get(id) as Record<string, unknown> | undefined;
        if (row === undefined) {
          return undefined;
        }

        patchTaskStatement.run(patch.state, patch.snoozeUntil, id);
        return toTaskWithItemRow(readTaskWithItemStatement.get(id) as Record<string, unknown>);
      });
    },

    patchTaskPlan(id, patch) {
      return runInTransaction(() => {
        const row = readTaskWithItemStatement.get(id) as Record<string, unknown> | undefined;
        if (row === undefined) {
          return undefined;
        }

        const assignments: string[] = [];
        const values: (string | number | null)[] = [];
        if (patch.estimateMinutes !== undefined) {
          assignments.push('estimate_minutes = ?');
          values.push(patch.estimateMinutes);
        }

        if (patch.plannedFor !== undefined) {
          assignments.push('planned_for = ?');
          values.push(patch.plannedFor);
        }

        if (assignments.length > 0) {
          database.prepare(`UPDATE tasks SET ${assignments.join(', ')} WHERE id = ?`).run(...values, id);
        }

        return toTaskWithItemRow(readTaskWithItemStatement.get(id) as Record<string, unknown>);
      });
    },

    planTasks(ids, plannedFor) {
      return runInTransaction(() => Number(planTasksStatement.run(plannedFor, JSON.stringify(ids)).changes));
    },

    wakeSnoozedTasks(now) {
      const result = wakeSnoozedTasksStatement.run(now.toISOString());
      return Number(result.changes);
    },

    startRun(input) {
      startRunStatement.run(input.id, input.trigger, JSON.stringify(input.sources), input.startedAt, input.attempt);
    },

    finishRun(input) {
      const result = finishRunStatement.run(
        input.status,
        input.endedAt,
        input.attempt,
        input.costUsd ?? null,
        input.durationMs ?? null,
        JSON.stringify(input.itemCounts),
        input.error === undefined ? null : JSON.stringify(input.error),
        input.id,
      );
      search.drainInBackground('refresh');
      return result.changes > 0;
    },

    listRuns(limit) {
      const rows = listRunsStatement.all(limit) as Record<string, unknown>[];
      return rows.map(toRunRow);
    },

    listRunsWithSourceSince(source, sinceIso) {
      const rows = listRunsWithSourceSinceStatement.all(sinceIso, sinceIso, source) as Record<string, unknown>[];
      return rows.map(toRunRow);
    },

    readRun(id) {
      const row = readRunStatement.get(id) as Record<string, unknown> | undefined;
      return row === undefined ? undefined : toRunRow(row);
    },

    readLastSuccess() {
      const row = readLastSuccessStatement.get() as Record<string, unknown> | undefined;
      return row === undefined ? undefined : toRunRow(row);
    },

    tryAcquireLock(input) {
      return runInTransaction((): AcquireLockResult => {
        const lock = readLockStatement.get() as Record<string, unknown> | undefined;
        if (lock !== undefined) {
          const isOwnPortRestart = lock.owner_port === input.port && lock.owner_pid !== input.pid;
          if (!isOwnPortRestart && isLockLive(lock, input.now)) {
            return { isAcquired: false, holderRunId: lock.run_id as string };
          }

          const isLeaseExpired = new Date(lock.expires_at as string).getTime() <= input.now.getTime();
          const isPreviousPidAlive = options.isPidAlive(lock.owner_pid as number);
          diagnostics.log('hub_lock_taken_over', {
            runId: input.runId,
            previousRunId: lock.run_id,
            previousPid: lock.owner_pid,
            previousPort: lock.owner_port,
            expiresAt: lock.expires_at,
            reason: isOwnPortRestart ? 'own_port_restart' : isLeaseExpired ? 'lease_expired' : 'pid_dead',
            isPreviousPidAlive,
            meaning: isOwnPortRestart && isPreviousPidAlive && !isLeaseExpired ? 'the previous holder pid is alive on this port: either pid reuse after a restart or a holder still finishing a run' : 'the previous holder is gone or its lease ended',
          });
        }

        const expiresAt = new Date(input.now.getTime() + input.leaseMilliseconds).toISOString();
        writeLockStatement.run(input.runId, input.pid, input.port, input.now.toISOString(), expiresAt);
        return { isAcquired: true };
      });
    },

    releaseLock(runId) {
      releaseLockStatement.run(runId);
    },

    closeStaleRuns(now) {
      return runInTransaction(() => {
        const lock = readLockStatement.get() as Record<string, unknown> | undefined;
        const liveRunId = lock !== undefined && isLockLive(lock, now) ? (lock.run_id as string) : null;
        const result = closeStaleRunsStatement.run(now.toISOString(), JSON.stringify([{ source: 'all', failure: 'interrupted' }]), liveRunId, liveRunId);
        return Number(result.changes);
      });
    },

    listItemSources() {
      const rows = listItemSourcesStatement.all() as { source: string }[];
      return rows.map(row => row.source);
    },

    search,

    close() {
      database.close();
    },
  };
}
