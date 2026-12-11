import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as diagnostics from './diagnostics.ts';

const busyTimeoutMilliseconds = 2000;
const millisecondsPerDay = 24 * 60 * 60 * 1000;

export interface HubItemInput {
  source: string;
  externalId: string;
  threadId?: string;
  title: string;
  sender?: string;
  time: string;
  text?: string;
  url?: string;
  kind: string;
  fetchedAt: string;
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
}

export interface ListItemsQuery {
  source?: string;
  since?: string;
  limit: number;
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
  error?: { source: string; failure: string }[];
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
  error: { source: string; failure: string }[] | null;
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
  upsertItems(items: HubItemInput[]): void;
  listItems(query: ListItemsQuery): HubItemRow[];
  startRun(input: StartRunInput): void;
  finishRun(input: FinishRunInput): boolean;
  listRuns(limit: number): HubRunRow[];
  readRun(id: string): HubRunRow | undefined;
  readLastSuccess(): HubRunRow | undefined;
  tryAcquireLock(input: AcquireLockInput): AcquireLockResult;
  releaseLock(runId: string): void;
  closeStaleRuns(now: Date): number;
  clearExpiredText(now: Date, retentionDays: number): number;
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
  database.exec(`CREATE TABLE IF NOT EXISTS fetchRuns (
    id TEXT PRIMARY KEY, trigger TEXT NOT NULL, sources TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT,
    status TEXT NOT NULL, attempt INTEGER NOT NULL, cost_usd REAL, duration_ms INTEGER,
    item_counts TEXT NOT NULL, error TEXT)`);
  database.exec(`CREATE TABLE IF NOT EXISTS runLock (
    id INTEGER PRIMARY KEY CHECK (id = 1), run_id TEXT NOT NULL, owner_pid INTEGER NOT NULL,
    owner_port INTEGER NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL)`);

  const upsertStatement = database.prepare(`INSERT INTO items (source, external_id, thread_id, title, sender, time, text, url, kind, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (source, external_id) DO UPDATE SET
      thread_id = excluded.thread_id, title = excluded.title, sender = excluded.sender, time = excluded.time,
      text = excluded.text, url = excluded.url, kind = excluded.kind, fetched_at = excluded.fetched_at`);
  const startRunStatement = database.prepare(`INSERT INTO fetchRuns (id, trigger, sources, started_at, status, attempt, item_counts)
    VALUES (?, ?, ?, ?, 'running', ?, '{}')`);
  const finishRunStatement = database.prepare(`UPDATE fetchRuns
    SET status = ?, ended_at = ?, attempt = ?, cost_usd = ?, duration_ms = ?, item_counts = ?, error = ?
    WHERE id = ? AND status = 'running'`);
  const readLockStatement = database.prepare('SELECT run_id, owner_pid, owner_port, expires_at FROM runLock WHERE id = 1');
  const writeLockStatement = database.prepare(`INSERT OR REPLACE INTO runLock (id, run_id, owner_pid, owner_port, acquired_at, expires_at)
    VALUES (1, ?, ?, ?, ?, ?)`);
  const listItemsStatement = database.prepare('SELECT * FROM items WHERE (? IS NULL OR source = ?) AND (? IS NULL OR time >= ?) ORDER BY time DESC LIMIT ?');
  const listRunsStatement = database.prepare('SELECT * FROM fetchRuns ORDER BY started_at DESC LIMIT ?');
  const readRunStatement = database.prepare('SELECT * FROM fetchRuns WHERE id = ?');
  const readLastSuccessStatement = database.prepare("SELECT * FROM fetchRuns WHERE status = 'success' ORDER BY ended_at DESC LIMIT 1");
  const releaseLockStatement = database.prepare('DELETE FROM runLock WHERE id = 1 AND run_id = ?');
  const closeStaleRunsStatement = database.prepare(`UPDATE fetchRuns SET status = 'failed', ended_at = ?, error = ? WHERE status = 'running' AND (? IS NULL OR id <> ?)`);
  const clearExpiredTextStatement = database.prepare('UPDATE items SET text = NULL WHERE text IS NOT NULL AND time < ?');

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
      error: row.error === null ? null : (JSON.parse(row.error as string) as { source: string; failure: string }[]),
    };
  }

  function isLockLive(lock: Record<string, unknown>, now: Date): boolean {
    return new Date(lock.expires_at as string).getTime() > now.getTime() && options.isPidAlive(lock.owner_pid as number);
  }

  return {
    upsertItems(items) {
      runInTransaction(() => {
        for (const item of items) {
          upsertStatement.run(
            item.source,
            item.externalId,
            item.threadId ?? null,
            item.title,
            item.sender ?? null,
            item.time,
            item.text ?? null,
            item.url ?? null,
            item.kind,
            item.fetchedAt,
          );
        }
      });
    },

    listItems(query) {
      const rows = listItemsStatement.all(query.source ?? null, query.source ?? null, query.since ?? null, query.since ?? null, query.limit) as Record<string, unknown>[];
      return rows.map(row => ({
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
      }));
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
      return result.changes > 0;
    },

    listRuns(limit) {
      const rows = listRunsStatement.all(limit) as Record<string, unknown>[];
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

    clearExpiredText(now, retentionDays) {
      const cutoff = new Date(now.getTime() - retentionDays * millisecondsPerDay).toISOString();
      const result = clearExpiredTextStatement.run(cutoff);
      return Number(result.changes);
    },

    close() {
      database.close();
    },
  };
}
