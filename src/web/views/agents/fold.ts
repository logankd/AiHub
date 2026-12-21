import type { RunEvent, TranscriptView } from '../../shared/types.ts';

type TranscriptEntry = TranscriptView['entries'][number];

export interface FoldGroup<Item> {
  key: string;
  count: number;
  first: Item;
  items: Item[];
}

function foldConsecutive<Item>(items: Item[], readKey: (item: Item) => string): FoldGroup<Item>[] {
  const groups: FoldGroup<Item>[] = [];
  for (const item of items) {
    const key = readKey(item);
    const lastGroup = groups.at(-1);
    if (lastGroup !== undefined && lastGroup.key === key) {
      lastGroup.items.push(item);
      lastGroup.count += 1;
    } else {
      groups.push({ key, count: 1, first: item, items: [item] });
    }
  }

  return groups;
}

export function readToolName(entryText: string): string {
  return entryText.split(' ')[0];
}

function pairToolCalls(entries: TranscriptEntry[]): TranscriptEntry[][] {
  const units: TranscriptEntry[][] = [];
  for (const entry of entries) {
    const lastUnit = units.at(-1);
    if (entry.kind === 'tool_result' && lastUnit !== undefined && lastUnit.length === 1 && lastUnit[0].kind === 'tool_use') {
      lastUnit.push(entry);
    } else {
      units.push([entry]);
    }
  }

  return units;
}

function readUnitKey(unit: TranscriptEntry[]): string {
  const firstEntry = unit[0];
  if (firstEntry.kind === 'tool_use') {
    return `${firstEntry.role}|tool_use|${readToolName(firstEntry.text)}`;
  }

  return `${firstEntry.role}|${firstEntry.kind}|${firstEntry.text}`;
}

export function foldTranscriptEntries(entries: TranscriptEntry[]): FoldGroup<TranscriptEntry>[] {
  const unitGroups = foldConsecutive(pairToolCalls(entries), readUnitKey);
  return unitGroups.flatMap(unitGroup => {
    const groupEntries = unitGroup.items.flat();
    if (unitGroup.count === 1) {
      return groupEntries.map(entry => ({ key: unitGroup.key, count: 1, first: entry, items: [entry] }));
    }

    return [{ key: unitGroup.key, count: unitGroup.count, first: groupEntries[0], items: groupEntries }];
  });
}

export function foldRunEvents(events: RunEvent[]): FoldGroup<RunEvent>[] {
  return foldConsecutive(events, event => `${event.kind}|${event.source}`);
}
