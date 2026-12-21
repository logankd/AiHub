import type { DatabaseSync } from 'node:sqlite';
import * as diagnostics from './diagnostics.ts';
import { ensureSearchSchema } from './searchIndex.ts';

const itemColumnNames = ['kind_override', 'snooze_until', 'end_at', 'details', 'first_seen_at'];

export function migrateHubDatabase(database: DatabaseSync): string[] {
  database.exec('BEGIN IMMEDIATE');
  try {
    const existingColumns = (database.prepare('PRAGMA table_info(items)').all() as { name: string }[]).map(column => column.name);
    const addedColumns: string[] = [];
    for (const columnName of itemColumnNames) {
      if (!existingColumns.includes(columnName)) {
        database.exec(`ALTER TABLE items ADD COLUMN ${columnName} TEXT`);
        addedColumns.push(columnName);
      }
    }

    const existingTaskColumns = (database.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map(column => column.name);
    if (existingTaskColumns.length > 0) {
      if (!existingTaskColumns.includes('snooze_until')) {
        database.exec('ALTER TABLE tasks ADD COLUMN snooze_until TEXT');
        addedColumns.push('tasks.snooze_until');
      }

      if (!existingTaskColumns.includes('estimate_minutes')) {
        database.exec('ALTER TABLE tasks ADD COLUMN estimate_minutes INTEGER');
        addedColumns.push('tasks.estimate_minutes');
      }

      if (!existingTaskColumns.includes('planned_for')) {
        database.exec('ALTER TABLE tasks ADD COLUMN planned_for TEXT');
        addedColumns.push('tasks.planned_for');
      }

      database.exec("CREATE UNIQUE INDEX IF NOT EXISTS tasks_next_step ON tasks (source, external_id, text) WHERE origin = 'notes'");
    }

    database.exec('UPDATE items SET first_seen_at = time WHERE first_seen_at IS NULL');
    database.exec('COMMIT');
    ensureSearchSchema(database);
    if (addedColumns.length > 0) {
      diagnostics.log('hub_store_migrated', { addedColumns });
    }

    return addedColumns;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
