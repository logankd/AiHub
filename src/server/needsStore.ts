import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as diagnostics from './diagnostics.ts';

interface NeedsFile {
  firstSeenAt: Record<string, string>;
  seen: Record<string, string>;
  inboxOpenedAt?: string;
  sectionSeenAt?: Record<string, string>;
  ledgerSeenIds?: string[];
  agentSeenIds?: string[];
  theme?: ThemeSetting;
}

export type SeenIdsKind = 'ledger' | 'agents';

export type ThemeSetting = 'system' | 'light' | 'dark';

export function isThemeSetting(value: unknown): value is ThemeSetting {
  return value === 'system' || value === 'light' || value === 'dark';
}

function readThemeField(value: unknown): ThemeSetting | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!isThemeSetting(value)) {
    diagnostics.detail('needs_store_field_ignored', { field: 'theme', found: JSON.stringify(value), expected: 'system, light or dark', action: 'the theme reads as system' });
    return undefined;
  }

  return value;
}

function readSectionSeenAtField(value: unknown): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    diagnostics.detail('needs_store_field_ignored', { field: 'sectionSeenAt', found: Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value, expected: 'an object of ISO times', action: 'the field reads as empty, so the next counts read stores a new baseline' });
    return undefined;
  }

  const sections: Record<string, string> = {};
  for (const [section, seenAt] of Object.entries(value)) {
    if (typeof seenAt !== 'string') {
      diagnostics.detail('needs_store_field_ignored', { field: `sectionSeenAt.${section}`, found: typeof seenAt, expected: 'an ISO time string', action: 'this section reads as never opened, so the next counts read stores a new baseline' });
      continue;
    }

    sections[section] = seenAt;
  }

  return sections;
}

function readSeenIdsField(field: string, value: unknown): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
    diagnostics.detail('needs_store_field_ignored', { field, found: Array.isArray(value) ? 'array with a non-string entry' : value === null ? 'null' : typeof value, expected: 'an array of strings', action: 'the field reads as empty, so the next counts read stores a new baseline' });
    return undefined;
  }

  return value as string[];
}

export interface NeedsStoreOptions {
  dataFolder: string;
  port: number;
}

export interface NeedsStore {
  touch(candidateIds: ReadonlySet<string>, keptKinds: ReadonlySet<string>, nowIso: string): Promise<void>;
  readFirstSeenAt(id: string): string | undefined;
  isSeen(id: string): boolean;
  markSeen(id: string, nowIso: string): Promise<void>;
  readInboxOpenedAt(): string | undefined;
  markInboxOpened(nowIso: string): Promise<void>;
  readSectionSeenAt(section: string): string | undefined;
  markSectionSeen(section: string, nowIso: string): Promise<void>;
  readSeenIds(kind: SeenIdsKind): string[] | undefined;
  writeSeenIds(kind: SeenIdsKind, ids: string[]): Promise<void>;
  readTheme(): ThemeSetting;
  setTheme(value: ThemeSetting): Promise<void>;
}

export function readKind(id: string): string {
  const colonIndex = id.indexOf(':');
  return colonIndex === -1 ? '' : id.slice(0, colonIndex);
}

export function createNeedsStore({ dataFolder, port }: NeedsStoreOptions): NeedsStore {
  const path = join(dataFolder, `needs-${port}.json`);
  let file: NeedsFile = { firstSeenAt: {}, seen: {} };
  let saveChain: Promise<unknown> = Promise.resolve();

  if (existsSync(path)) {
    const text = readFileSync(path, 'utf8');
    try {
      const parsed = JSON.parse(text) as NeedsFile;
      if (typeof parsed.firstSeenAt !== 'object' || parsed.firstSeenAt === null || typeof parsed.seen !== 'object' || parsed.seen === null) {
        throw new Error('the file has no firstSeenAt and seen objects');
      }

      file = {
        firstSeenAt: parsed.firstSeenAt,
        seen: parsed.seen,
        inboxOpenedAt: parsed.inboxOpenedAt,
        sectionSeenAt: readSectionSeenAtField(parsed.sectionSeenAt),
        ledgerSeenIds: readSeenIdsField('ledgerSeenIds', parsed.ledgerSeenIds),
        agentSeenIds: readSeenIdsField('agentSeenIds', parsed.agentSeenIds),
        theme: readThemeField(parsed.theme),
      };
      diagnostics.detail('needs_store_read', { path, bytes: text.length, firstSeenCount: Object.keys(file.firstSeenAt).length, seenCount: Object.keys(file.seen).length, inboxOpenedAt: file.inboxOpenedAt, sectionsStored: Object.keys(file.sectionSeenAt ?? {}).length, ledgerIdsStored: file.ledgerSeenIds?.length, agentIdsStored: file.agentSeenIds?.length });
    } catch (error) {
      const badPath = `${path}.bad`;
      renameSync(path, badPath);
      diagnostics.warn('needs_store_unreadable', { path, badPath, bytes: text.length, reason: String(error), action: 'the file was renamed; the store starts empty, so every need shows its first-seen time from now and nothing is hidden as seen' });
    }
  }

  function save(reason: string): Promise<void> {
    const written = saveChain.then(async () => {
      await mkdir(dataFolder, { recursive: true });
      const temporaryPath = `${path}.${randomUUID()}.tmp`;
      const text = JSON.stringify(file, null, 2);
      await writeFile(temporaryPath, text);
      await rename(temporaryPath, path);
      diagnostics.detail('needs_store_write', { path, temporaryPath, reason, bytes: text.length, firstSeenCount: Object.keys(file.firstSeenAt).length, seenCount: Object.keys(file.seen).length, sectionsStored: Object.keys(file.sectionSeenAt ?? {}).length, ledgerIdsStored: file.ledgerSeenIds?.length, agentIdsStored: file.agentSeenIds?.length });
    });
    const handled = written.catch(error => {
      diagnostics.warn('needs_store_write_failed', { path, reason, failure: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'the change is kept in memory and written again by the next change' });
    });
    saveChain = handled;
    return handled;
  }

  return {
    touch(candidateIds, keptKinds, nowIso) {
      const addedIds: string[] = [];
      for (const id of candidateIds) {
        if (file.firstSeenAt[id] === undefined) {
          file.firstSeenAt[id] = nowIso;
          addedIds.push(id);
        }
      }

      const droppedIds: string[] = [];
      for (const record of [file.firstSeenAt, file.seen]) {
        for (const id of Object.keys(record)) {
          if (!candidateIds.has(id) && !keptKinds.has(readKind(id))) {
            delete record[id];
            droppedIds.push(id);
          }
        }
      }

      if (addedIds.length === 0 && droppedIds.length === 0) {
        return Promise.resolve();
      }

      diagnostics.detail('needs_store_touched', { addedIds, droppedIds, keptKinds: [...keptKinds], reason: 'first-seen times are added for new needs; entries of needs that are no longer candidates are dropped unless their source failed or the hub is unavailable' });
      return save('touch');
    },
    readFirstSeenAt: id => file.firstSeenAt[id],
    isSeen: id => file.seen[id] !== undefined,
    markSeen(id, nowIso) {
      file.seen[id] = nowIso;
      return save('seen');
    },
    readInboxOpenedAt: () => file.inboxOpenedAt,
    markInboxOpened(nowIso) {
      file.inboxOpenedAt = nowIso;
      return save('inbox_opened');
    },
    readSectionSeenAt: section => file.sectionSeenAt?.[section],
    markSectionSeen(section, nowIso) {
      file.sectionSeenAt = { ...file.sectionSeenAt, [section]: nowIso };
      return save(`section_seen:${section}`);
    },
    readSeenIds: kind => (kind === 'ledger' ? file.ledgerSeenIds : file.agentSeenIds),
    writeSeenIds(kind, ids) {
      if (kind === 'ledger') {
        file.ledgerSeenIds = ids;
      } else {
        file.agentSeenIds = ids;
      }

      return save(`seen_ids:${kind}`);
    },
    readTheme: () => file.theme ?? 'system',
    setTheme(value) {
      file.theme = value;
      return save(`theme:${value}`);
    },
  };
}
