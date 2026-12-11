import type { DatabaseSync } from 'node:sqlite';
import * as diagnostics from './diagnostics.ts';

const itemColumnNames = ['kind_override', 'snooze_until', 'end_at', 'details'];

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

    database.exec('COMMIT');
    if (addedColumns.length > 0) {
      diagnostics.log('hub_store_migrated', { addedColumns });
    }

    return addedColumns;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
