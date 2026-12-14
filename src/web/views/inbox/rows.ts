import type { HubItemRow, HubTaskRow } from '../../shared/hubApi.ts';

export type InboxKindChip = 'ask' | 'meeting' | 'tracker' | 'fyi' | 'noise';

interface InboxFilter {
  kind: InboxKindChip | undefined;
  isNoiseShown: boolean;
}

export function createRowKey(row: { source: string; externalId: string }): string {
  return `${row.source}\n${row.externalId}`;
}

export function filterInboxRows(rows: HubItemRow[], filter: InboxFilter): HubItemRow[] {
  return rows.filter(row => {
    if (filter.kind !== undefined) {
      return row.shownKind === filter.kind;
    }

    return filter.isNoiseShown || row.shownKind !== 'noise';
  });
}

export function attachAsks(rows: HubItemRow[], tasks: HubTaskRow[]): Map<string, HubTaskRow[]> {
  const asksByKey = new Map<string, HubTaskRow[]>();
  for (const task of tasks) {
    if (task.origin !== 'model' || task.source === null || task.externalId === null) {
      continue;
    }

    const taskKey = createRowKey({ source: task.source, externalId: task.externalId });
    asksByKey.set(taskKey, [...(asksByKey.get(taskKey) ?? []), task]);
  }

  const asksByRow = new Map<string, HubTaskRow[]>();
  for (const row of rows) {
    const rowKey = createRowKey(row);
    asksByRow.set(rowKey, asksByKey.get(rowKey) ?? []);
  }

  return asksByRow;
}

export function moveCursor(ids: string[], currentId: string | undefined, delta: number): string | undefined {
  if (ids.length === 0) {
    return undefined;
  }

  const currentIndex = currentId === undefined ? -1 : ids.indexOf(currentId);
  if (currentIndex === -1) {
    return delta > 0 ? ids[0] : ids[ids.length - 1];
  }

  return ids[Math.min(ids.length - 1, Math.max(0, currentIndex + delta))];
}
