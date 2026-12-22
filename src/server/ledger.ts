import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AiHubConfig } from './config.ts';
import * as diagnostics from './diagnostics.ts';

export type LedgerList = 'outstanding' | 'done';

export interface LedgerItem {
  key: string;
  id: string;
  list: LedgerList;
  section: string;
  category: string;
  categoryName: string;
  title: string;
  text: string;
  tag: string;
  size: string;
  source: string;
  date: string;
  needs: string[];
  pick: string;
  discuss: boolean;
  uncommitted: boolean;
  liveOwed: boolean;
  kind: 'open' | 'done' | 'dropped' | 'folded' | 'split';
  blockedBy: string[];
  neededBy: string[];
}

export interface LedgerFile {
  name: string;
  path: string;
  isPresent: boolean;
  isReadFailed: boolean;
}

export interface LedgerDiagram {
  title: string;
  note: string;
  code: string;
}

export interface LedgerBuild {
  categoryNames: Record<string, string>;
  intro: Record<LedgerList, string[]>;
  sectionNotes: Record<string, string[]>;
  sectionOrder: Record<LedgerList, string[]>;
  items: LedgerItem[];
  diagrams: LedgerDiagram[];
}

export interface LedgerData extends LedgerBuild {
  parsedAt: string;
  folder: string;
  files: LedgerFile[];
}

interface ParsedItem {
  id: string;
  text: string;
  tag: string;
  size: string;
  source: string;
  list: LedgerList;
}

interface ParsedSection {
  title: string;
  notes: string[];
  items: ParsedItem[];
}

export interface ParsedList {
  intro: string[];
  sections: ParsedSection[];
}

const categoryNames: Record<string, string> = {
  A: 'AiHub server',
  B: 'run-story skill',
  C: 'Future AiHub',
  D: 'MCP and integration',
  E: 'Other skills',
  F: 'AiHub panel',
  G: 'Dev environment',
  O: 'AiHub optimisations',
  V: 'Vision: dev hub',
};

const outstandingFileName = 'outstanding_features.md';
const doneFileName = 'features.md';
const maximumFileBytes = 2 * 1024 * 1024;
const profileIds = new Set(['V1', 'V2', 'V3', 'V4']);

export function splitRow(line: string): string[] {
  const cells = line.trim().replace(/^\|\s?/, '').replace(/\s?\|\s*$/, '').split(' | ');
  while (cells.length < 5) {
    cells.push('');
  }

  return [cells[0], cells.slice(1, -3).join(' | '), ...cells.slice(-3)];
}

export function parseList(text: string, list: LedgerList): ParsedList {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(line => line.startsWith('# '));
  const intro: string[] = [];
  const sections: ParsedSection[] = [];
  let section: ParsedSection | undefined;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('## ')) {
      section = { title: line.slice(3).trim(), notes: [], items: [] };
      sections.push(section);
      continue;
    }

    const target = section ? section.notes : intro;
    if (line.startsWith('|')) {
      if (!section) {
        continue;
      }

      if (/^\|\s*#\s*\|/.test(line) || /^\|[-\s|]+\|?\s*$/.test(line)) {
        continue;
      }

      const [id, itemText, tag, size, source] = splitRow(line);
      if (!id) {
        continue;
      }

      section.items.push({ id: id.trim(), text: itemText.trim(), tag: tag.trim(), size: size.trim(), source: source.trim(), list });
      continue;
    }

    if (line.trim()) {
      target.push(line.trim());
    }
  }

  return { intro, sections };
}

function shortTitle(text: string): string {
  const clean = text.replace(/\*\*/g, '').replace(/^To discuss at implementation[^.]*\.\)?\s*/i, '');
  const colon = clean.indexOf(':');
  if (colon > 0 && colon <= 48 && !clean.slice(0, colon).includes('`')) {
    return clean.slice(0, colon);
  }

  const sentence = clean.split(/(?<=[a-z0-9`)])\.\s/)[0];
  return sentence.length > 110 ? `${sentence.slice(0, 107).trimEnd()}…` : sentence;
}

function findNeeds(item: ParsedItem): string[] {
  const found = new Set<string>();
  const haystack = `${item.text} ${item.source}`;
  for (const match of haystack.matchAll(/needs ([^;|.]*)/gi)) {
    for (const idMatch of match[1].matchAll(/\b([A-Z]\d{1,2})\b/g)) {
      found.add(idMatch[1]);
    }
  }

  for (const match of haystack.matchAll(/\bDo ([A-Z]\d{1,2}) first/g)) {
    found.add(match[1]);
  }

  found.delete(item.id);
  return [...found];
}

function doneKind(item: ParsedItem): LedgerItem['kind'] {
  if (/^Dropped\b/.test(item.text)) {
    return 'dropped';
  }

  if (/^Folded into\b/.test(item.text)) {
    return 'folded';
  }

  if (/^Split\b/.test(item.text)) {
    return 'split';
  }

  return 'done';
}

function buildMermaid(edgeList: string[][], direction: string, items: LedgerItem[], openIds: Set<string>): string {
  const nodes = [...new Set(edgeList.flat())];
  const lines = [
    '%%{init: {"flowchart": {"useMaxWidth": false, "nodeSpacing": 28, "rankSpacing": 44}, "themeVariables": {"fontSize": "16px"}}}%%',
    `flowchart ${direction}`,
    ...nodes.map(id => {
      const item = items.find(candidate => candidate.id === id && candidate.list === 'outstanding') ?? items.find(candidate => candidate.id === id);
      const name = item ? item.title.replace(/["[\]{}()<>|`#;]/g, '').slice(0, 34) : '';
      return `  ${id}["${id} ${name}"]`;
    }),
    ...edgeList.map(([from, to]) => `  ${from} --> ${to}`),
  ];
  const doneNodes = nodes.filter(id => !openIds.has(id));
  const readyNodes = nodes.filter(id => openIds.has(id) && items.find(candidate => candidate.id === id && candidate.list === 'outstanding')!.blockedBy.length === 0);
  lines.push('  classDef done stroke-dasharray: 5 4,opacity:0.7');
  lines.push('  classDef ready stroke-width:3px');
  if (doneNodes.length) {
    lines.push(`  class ${doneNodes.join(',')} done`);
  }

  if (readyNodes.length) {
    lines.push(`  class ${readyNodes.join(',')} ready`);
  }

  return lines.join('\n');
}

export function buildLedger(outstandingText: string, doneText: string): LedgerBuild {
  const outstanding = parseList(outstandingText, 'outstanding');
  const done = parseList(doneText, 'done');

  const pickSection = outstanding.sections.find(section => section.title.startsWith('TL;DR'));
  const picks = new Map<string, string>();
  if (pickSection) {
    const elsewhere = new Set(outstanding.sections.filter(section => section !== pickSection).flatMap(section => section.items.map(item => item.id)));
    for (const item of pickSection.items) {
      picks.set(item.id, item.source);
    }

    pickSection.items = pickSection.items.filter(item => !elsewhere.has(item.id));
    pickSection.title = 'Top picks';
  }

  const items: LedgerItem[] = [];
  const lists: [LedgerList, ParsedList][] = [['outstanding', outstanding], ['done', done]];
  for (const [listName, parsed] of lists) {
    for (const section of parsed.sections) {
      const sectionNote = section.notes.join(' ');
      const date = section.title.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? '';
      for (const item of section.items) {
        const category = item.id[0];
        const liveOwed =
          listName === 'done' &&
          (/live check (still )?owed|not live-checked|none of these have been checked live|none run live|not yet run live/i.test(item.text) ||
            (/live check (still )?owed|none of these have been checked live|none run live/i.test(sectionNote) && !/confirmed/i.test(item.text)));
        items.push({
          key: `${listName}:${item.id}`,
          id: item.id,
          list: listName,
          section: section.title,
          category,
          categoryName: categoryNames[category] ?? 'Other',
          title: shortTitle(item.text),
          text: item.text,
          tag: item.tag,
          size: item.size,
          source: item.source,
          date,
          needs: findNeeds(item),
          pick: listName === 'outstanding' ? (picks.get(item.id) ?? '') : '',
          discuss: /to discuss at implementation/i.test(item.text),
          uncommitted: /uncommitted/i.test(item.text) || /uncommitted/i.test(sectionNote),
          liveOwed,
          kind: listName === 'done' ? doneKind(item) : 'open',
          blockedBy: [],
          neededBy: [],
        });
      }
    }
  }

  const knownIds = new Set(items.map(item => item.id));
  for (const item of items) {
    item.needs = item.needs.filter(id => knownIds.has(id));
  }

  const openIds = new Set(items.filter(item => item.list === 'outstanding').map(item => item.id));
  for (const item of items) {
    item.blockedBy = item.list === 'outstanding' ? item.needs.filter(id => openIds.has(id)) : [];
    item.neededBy = items.filter(other => other.list === 'outstanding' && other.needs.includes(item.id)).map(other => other.id);
  }

  const edges = items.filter(item => item.list === 'outstanding').flatMap(item => item.needs.map(need => [need, item.id]));
  const profileEdges = edges.filter(([from]) => profileIds.has(from));
  const hubEdges = edges.filter(([from]) => !profileIds.has(from));
  const diagrams: LedgerDiagram[] = [
    { title: 'Project profiles', note: 'V1 unlocks the rest of the de-MCG work. V20 also needs A38 (in the hub diagram).', code: buildMermaid(profileEdges, 'LR', items, openIds) },
    { title: 'Personal dev hub', note: 'Read top to bottom: each arrow points from a prerequisite to the item it unlocks.', code: buildMermaid(hubEdges, 'TB', items, openIds) },
  ];

  return {
    categoryNames,
    intro: { outstanding: outstanding.intro, done: done.intro },
    sectionNotes: Object.fromEntries([
      ...outstanding.sections.map(section => [`outstanding:${section.title}`, section.notes]),
      ...done.sections.map(section => [`done:${section.title}`, section.notes]),
    ]),
    sectionOrder: {
      outstanding: outstanding.sections.map(section => section.title),
      done: done.sections.map(section => section.title),
    },
    items,
    diagrams: diagrams.filter(diagram => diagram.code.includes('-->')),
  };
}

export function resolveLedgerFolder(config: AiHubConfig): string | undefined {
  const ledgerFolder = config.hub?.ledgerFolder;
  return ledgerFolder ? ledgerFolder : config.storyRoots[0];
}

interface FileStat {
  name: string;
  path: string;
  isPresent: boolean;
  isReadFailed: boolean;
  mtimeMs: number;
  size: number;
  key: string;
}

async function statLedgerFile(folder: string | undefined, name: string): Promise<FileStat> {
  if (folder === undefined) {
    return { name, path: '', isPresent: false, isReadFailed: false, mtimeMs: 0, size: 0, key: 'missing' };
  }

  const path = join(folder, name);
  let fileStat;
  try {
    fileStat = await stat(path);
  } catch (error) {
    const isMissing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    diagnostics.warnRepeating(`ledger_file_skipped:${path}`, 'ledger_file_skipped', { path, reason: isMissing ? 'stat failed: the file does not exist, so it counts as an empty file' : 'stat failed: the file is unreadable, so the read counts as failed', isReadFailed: !isMissing, error: String(error) });
    return { name, path, isPresent: false, isReadFailed: !isMissing, mtimeMs: 0, size: 0, key: `${path}|missing` };
  }

  if (fileStat.size > maximumFileBytes) {
    diagnostics.warnRepeating(`ledger_file_skipped:${path}`, 'ledger_file_skipped', { path, reason: `file is larger than ${maximumFileBytes} bytes, so it is skipped and the read counts as failed`, size: fileStat.size });
    return { name, path, isPresent: false, isReadFailed: true, mtimeMs: fileStat.mtimeMs, size: fileStat.size, key: `${path}|missing` };
  }

  return { name, path, isPresent: true, isReadFailed: false, mtimeMs: fileStat.mtimeMs, size: fileStat.size, key: `${path}|${fileStat.mtimeMs}|${fileStat.size}` };
}

export function createLedgerReader(): { read(folder: string | undefined): Promise<LedgerData> } {
  let cacheEntry: { key: string; data: LedgerData; sequence: number } | undefined;
  const inFlight = new Map<string, Promise<LedgerData>>();
  let lastSequence = 0;

  async function parse(folder: string | undefined, fileStats: FileStat[], key: string, sequence: number): Promise<LedgerData> {
    const startedAt = performance.now();
    const texts: string[] = [];
    const files: LedgerFile[] = [];
    let anyReadFailed = false;
    for (const fileStat of fileStats) {
      let text = '';
      let isPresent = fileStat.isPresent;
      let isReadFailed = fileStat.isReadFailed;
      if (isPresent) {
        try {
          text = await readFile(fileStat.path, 'utf8');
        } catch (error) {
          isPresent = false;
          isReadFailed = true;
          anyReadFailed = true;
          diagnostics.warnRepeating(`ledger_file_skipped:${fileStat.path}`, 'ledger_file_skipped', { path: fileStat.path, reason: 'readFile failed after a good stat', error: String(error) });
        }
      }

      texts.push(text);
      files.push({ name: fileStat.name, path: fileStat.path, isPresent, isReadFailed });
    }

    const reason = cacheEntry === undefined ? 'first read' : 'file changed';
    const built = buildLedger(texts[0], texts[1]);
    const data: LedgerData = { parsedAt: new Date().toISOString(), folder: folder ?? '', files, ...built };
    diagnostics.log('ledger_parsed', {
      folder: data.folder,
      files: fileStats.map(fileStat => ({ name: fileStat.name, path: fileStat.path, isPresent: files.find(file => file.name === fileStat.name)!.isPresent, isReadFailed: files.find(file => file.name === fileStat.name)!.isReadFailed, mtimeMs: fileStat.mtimeMs, size: fileStat.size })),
      outstandingRows: built.items.filter(item => item.list === 'outstanding').length,
      doneRows: built.items.filter(item => item.list === 'done').length,
      sections: built.sectionOrder.outstanding.length + built.sectionOrder.done.length,
      picks: built.items.filter(item => item.pick !== '').length,
      edges: built.items.reduce((total, item) => total + (item.list === 'outstanding' ? item.needs.length : 0), 0),
      diagrams: built.diagrams.length,
      parseMilliseconds: Math.round(performance.now() - startedAt),
      reason,
    });

    if (!anyReadFailed && (cacheEntry === undefined || cacheEntry.sequence < sequence)) {
      cacheEntry = { key, data, sequence };
    }

    return data;
  }

  async function read(folder: string | undefined): Promise<LedgerData> {
    const fileStats = await Promise.all([statLedgerFile(folder, outstandingFileName), statLedgerFile(folder, doneFileName)]);
    const key = fileStats.map(fileStat => fileStat.key).join('\n');
    if (cacheEntry !== undefined && cacheEntry.key === key) {
      diagnostics.detail('ledger_cache_hit', { key });
      return cacheEntry.data;
    }

    const pending = inFlight.get(key);
    if (pending !== undefined) {
      return pending;
    }

    lastSequence += 1;
    const started = parse(folder, fileStats, key, lastSequence).finally(() => inFlight.delete(key));
    inFlight.set(key, started);
    return started;
  }

  return { read };
}
