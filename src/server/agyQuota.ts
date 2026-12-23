import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Express } from 'express';
import { quotaErrorPattern, readQuotaResetTime } from './agyQuotaText.ts';
import { agyQuotaRoute } from '../web/shared/routes.ts';
import { agyLogFolder } from './sources/agySource.ts';
import * as diagnostics from './diagnostics.ts';

export type AgyQuotaSource = 'agy log' | 'hosted chat log' | 'story note';

export type AgyQuota =
  | { state: 'ok' }
  | { state: 'out'; resetsAt: string | null; observedAt: string; source: AgyQuotaSource; sourcePath: string };

export interface AgyQuotaDeps {
  listStories: () => Promise<{ id: string; root: string; openQuestions: string[] }[]>;
  defaultLogFolder?: string;
  hostedLogFolder?: string;
}

interface QuotaHit {
  source: AgyQuotaSource;
  sourcePath: string;
  lineNumber: number | null;
  observedAt: string;
  resetsAt: string | null;
  text: string;
}

interface ScanTotals {
  fileCount: number;
  newBytes: number;
  newHits: number;
  skippedLines: number;
}

interface FileState {
  offset: number;
  carried: Buffer;
  nextLineNumber: number | null;
}

const scanMilliseconds = 30_000;
const recentFileMilliseconds = 8 * 24 * 3600 * 1000;
const firstReadBytes = 256 * 1024;
const noResetTimeMilliseconds = 3600 * 1000;
const foldMilliseconds = 60_000;
const forgetHitMilliseconds = 24 * 3600 * 1000;
const glogFutureSlackMilliseconds = 24 * 3600 * 1000;
const loggedTextCharacters = 300;
const glogPrefixPattern = /^([EWIF])(\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})/;
const quotaSeverities = new Set(['E', 'W']);
const userInputEchoText = 'HandleUserInput';
const storyNotePattern = /^note: agy quota until (\S+)/;
const logFileNamePattern = /^cli-.*\.log$/;

function readGlogSeverity(line: string): string | undefined {
  return glogPrefixPattern.exec(line)?.[1];
}

function isQuotaLine(line: string): boolean {
  const severity = readGlogSeverity(line);
  return severity !== undefined && quotaSeverities.has(severity) && !line.includes(userInputEchoText) && quotaErrorPattern.test(line);
}

function readGlogTime(line: string, now: Date): Date | undefined {
  const match = glogPrefixPattern.exec(line);
  if (match === null) {
    return undefined;
  }

  const [month, day, hour, minute, second, millisecond] = match.slice(2).map(Number);
  let time = new Date(now.getFullYear(), month - 1, day, hour, minute, second, millisecond);
  if (time.getTime() > now.getTime() + glogFutureSlackMilliseconds) {
    time = new Date(now.getFullYear() - 1, month - 1, day, hour, minute, second, millisecond);
  }

  return time;
}

function endOfHit(hit: QuotaHit): number {
  return hit.resetsAt === null ? Date.parse(hit.observedAt) + noResetTimeMilliseconds : Date.parse(hit.resetsAt);
}

function isInForce(hit: QuotaHit, now: Date): boolean {
  return endOfHit(hit) > now.getTime();
}

function pickNewest(hits: QuotaHit[]): QuotaHit | undefined {
  let newest: QuotaHit | undefined;
  for (const hit of hits) {
    const isNewer = newest === undefined
      || Date.parse(hit.observedAt) > Date.parse(newest.observedAt)
      || (hit.observedAt === newest.observedAt && endOfHit(hit) > endOfHit(newest));
    if (isNewer) {
      newest = hit;
    }
  }

  return newest;
}

function isSameHit(first: QuotaHit, second: QuotaHit): boolean {
  if (first.sourcePath !== second.sourcePath) {
    return false;
  }

  if (first.resetsAt !== null && second.resetsAt !== null) {
    return Math.abs(Date.parse(first.resetsAt) - Date.parse(second.resetsAt)) <= foldMilliseconds;
  }

  return first.resetsAt === second.resetsAt && Math.abs(Date.parse(first.observedAt) - Date.parse(second.observedAt)) <= foldMilliseconds;
}

export function createAgyQuotaScanner(deps: AgyQuotaDeps) {
  const defaultLogFolder = deps.defaultLogFolder ?? join(homedir(), '.gemini', 'antigravity-cli', 'log');
  const hostedLogFolder = deps.hostedLogFolder ?? agyLogFolder;
  const fileStates = new Map<string, FileState>();
  let logHits: QuotaHit[] = [];
  let noteHits: QuotaHit[] = [];
  let lastScanAt: number | undefined;
  let scanPromise: Promise<void> | undefined;
  let isScanning = false;
  let lastReported: { state: string; resetsAt: string | null } | undefined;

  function reportFailure(path: string, action: string, error: unknown): void {
    diagnostics.warnRepeating(`agy_quota_source_failed:${path}:${action}`, 'agy_quota_source_failed', {
      path,
      action,
      error: String((error as Error).message ?? error),
      meaning: 'this agy quota source could not be read and is skipped; the other sources still count',
    });
  }

  function addHit(hit: QuotaHit): boolean {
    if (logHits.some(existing => isSameHit(existing, hit))) {
      return false;
    }

    logHits.push(hit);
    diagnostics.log('agy_quota_hit_found', {
      source: hit.source,
      sourcePath: hit.sourcePath,
      lineNumber: hit.lineNumber,
      observedAt: hit.observedAt,
      resetsAt: hit.resetsAt,
      text: hit.text,
      meaning: 'a line matching the agy quota pattern was found; only matched lines are logged because agy logs also hold prompt text',
    });
    return true;
  }

  async function readNewLines(path: string, source: AgyQuotaSource, mtimeMs: number, size: number, now: Date): Promise<{ newBytes: number; newHits: number; skippedLines: number }> {
    let fileState = fileStates.get(path);
    if (fileState !== undefined && size < fileState.offset) {
      diagnostics.detail('agy_quota_file_shrank', { path, from: fileState.offset, to: size, meaning: 'the log file is smaller than before, so it is read again from the start' });
      fileState = undefined;
    }

    if (fileState === undefined) {
      const skipped = Math.max(0, size - firstReadBytes);
      fileState = { offset: skipped, carried: Buffer.alloc(0), nextLineNumber: skipped === 0 ? 1 : null };
      fileStates.set(path, fileState);
      if (skipped > 0) {
        diagnostics.detail('agy_quota_file_tail_only', { path, size, skippedBytes: skipped, meaning: 'a large log is read from its last 256 KB only on first sight' });
      }
    }

    if (size === fileState.offset) {
      return { newBytes: 0, newHits: 0, skippedLines: 0 };
    }

    const handle = await open(path, 'r');
    let chunk: Buffer;
    try {
      chunk = Buffer.alloc(size - fileState.offset);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, fileState.offset);
      chunk = chunk.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }

    fileState.offset += chunk.length;
    const joined = Buffer.concat([fileState.carried, chunk]);
    const lastNewline = joined.lastIndexOf(0x0a);
    fileState.carried = lastNewline < 0 ? joined : Buffer.from(joined.subarray(lastNewline + 1));
    if (lastNewline < 0) {
      return { newBytes: chunk.length, newHits: 0, skippedLines: 0 };
    }

    const lines = joined.subarray(0, lastNewline).toString('utf8').split('\n');
    let newHits = 0;
    let skippedLines = 0;
    for (const rawLine of lines) {
      const line = rawLine.replace(/\r$/, '');
      const lineNumber = fileState.nextLineNumber;
      if (fileState.nextLineNumber !== null) {
        fileState.nextLineNumber += 1;
      }

      if (!isQuotaLine(line)) {
        if (quotaErrorPattern.test(line)) {
          skippedLines += 1;
        }

        continue;
      }

      const observedAt = readGlogTime(line, now) ?? new Date(mtimeMs);
      const added = addHit({
        source,
        sourcePath: path,
        lineNumber,
        observedAt: observedAt.toISOString(),
        resetsAt: readQuotaResetTime(line, observedAt) ?? null,
        text: line.slice(0, loggedTextCharacters),
      });
      if (added) {
        newHits += 1;
      }
    }

    return { newBytes: chunk.length, newHits, skippedLines };
  }

  async function scanFolder(folder: string, source: AgyQuotaSource, now: Date, seenPaths: Set<string>, totals: ScanTotals): Promise<void> {
    let names: string[];
    try {
      names = await readdir(folder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        reportFailure(folder, 'read folder', error);
      }

      return;
    }

    for (const name of names) {
      const isLog = source === 'agy log' ? logFileNamePattern.test(name) : name.endsWith('.log');
      const path = join(folder, name);
      if (!isLog || seenPaths.has(path)) {
        continue;
      }

      seenPaths.add(path);
      try {
        const { mtimeMs, size } = await stat(path);
        if (now.getTime() - mtimeMs > recentFileMilliseconds) {
          fileStates.delete(path);
          continue;
        }

        totals.fileCount += 1;
        const result = await readNewLines(path, source, mtimeMs, size, now);
        totals.newBytes += result.newBytes;
        totals.newHits += result.newHits;
        totals.skippedLines += result.skippedLines;
      } catch (error) {
        reportFailure(path, 'read log file', error);
      }
    }
  }

  async function scanNotes(): Promise<void> {
    const found: QuotaHit[] = [];
    try {
      for (const story of await deps.listStories()) {
        for (const question of story.openQuestions) {
          const match = storyNotePattern.exec(question);
          if (match === null || Number.isNaN(Date.parse(match[1]))) {
            continue;
          }

          const statePath = join(story.root, story.id, 'state.md');
          try {
            const { mtimeMs } = await stat(statePath);
            found.push({
              source: 'story note',
              sourcePath: statePath,
              lineNumber: null,
              observedAt: new Date(mtimeMs).toISOString(),
              resetsAt: new Date(match[1]).toISOString(),
              text: question.slice(0, loggedTextCharacters),
            });
          } catch (error) {
            reportFailure(statePath, 'stat state.md', error);
          }
        }
      }
    } catch (error) {
      reportFailure('stories', 'list stories', error);
    }

    noteHits = found;
  }

  async function scanNow(now: Date): Promise<void> {
    const startedAt = Date.now();
    const totals: ScanTotals = { fileCount: 0, newBytes: 0, newHits: 0, skippedLines: 0 };
    const seenPaths = new Set<string>();
    await scanFolder(defaultLogFolder, 'agy log', now, seenPaths, totals);
    await scanFolder(hostedLogFolder, 'hosted chat log', now, seenPaths, totals);

    for (const knownPath of [...fileStates.keys()]) {
      if (!seenPaths.has(knownPath)) {
        fileStates.delete(knownPath);
      }
    }

    await scanNotes();
    const newestLogHit = pickNewest(logHits);
    const supersededCount = newestLogHit === undefined ? 0 : logHits.length - 1;
    const isNewestForgotten = newestLogHit !== undefined && endOfHit(newestLogHit) <= now.getTime() - forgetHitMilliseconds;
    logHits = newestLogHit === undefined || isNewestForgotten ? [] : [newestLogHit];
    if (supersededCount > 0 || isNewestForgotten) {
      diagnostics.detail('agy_quota_hits_superseded', {
        supersededCount,
        isNewestForgotten,
        keptObservedAt: logHits[0]?.observedAt ?? null,
        keptResetsAt: logHits[0]?.resetsAt ?? null,
        meaning: 'only the newest agy quota hit is kept; older hits are dropped so they never come back after the newest one ends or its file is deleted',
      });
    }

    diagnostics.detail('agy_quota_scan', { fileCount: totals.fileCount, newBytes: totals.newBytes, hitCount: totals.newHits, skippedLineCount: totals.skippedLines, milliseconds: Date.now() - startedAt, meaning: 'the agy quota sources were scanned; only bytes appended since the last scan were read; skipped lines held quota words but were not glog E or W lines or echoed user input, and their text is not logged' });
  }

  function scanAgyQuota(now: Date): Promise<void> {
    if (scanPromise !== undefined && (isScanning || (lastScanAt !== undefined && now.getTime() - lastScanAt < scanMilliseconds))) {
      return scanPromise;
    }

    lastScanAt = now.getTime();
    isScanning = true;
    scanPromise = scanNow(now)
      .catch(error => {
        reportFailure('agy quota scan', 'scan', error);
      })
      .finally(() => {
        isScanning = false;
      });
    return scanPromise;
  }

  function readAgyQuota(now: Date): AgyQuota {
    const newestLogHit = pickNewest(logHits);
    const hit = newestLogHit !== undefined && isInForce(newestLogHit, now) ? newestLogHit : pickNewest(noteHits.filter(candidate => isInForce(candidate, now)));
    const quota: AgyQuota = hit === undefined
      ? { state: 'ok' }
      : { state: 'out', resetsAt: hit.resetsAt, observedAt: hit.observedAt, source: hit.source, sourcePath: hit.sourcePath };
    const resetsAt = quota.state === 'out' ? quota.resetsAt : null;
    if (lastReported === undefined || lastReported.state !== quota.state || lastReported.resetsAt !== resetsAt) {
      diagnostics.log('agy_quota_state_changed', {
        from: lastReported?.state ?? 'unknown',
        to: quota.state,
        resetsAt,
        source: quota.state === 'out' ? quota.source : null,
        meaning: 'the agy quota state or its reset time moved since the last read',
      });
      lastReported = { state: quota.state, resetsAt };
    }

    return quota;
  }

  return { scanAgyQuota, readAgyQuota };
}

export function registerAgyQuotaRoutes(app: Express, deps: AgyQuotaDeps): void {
  const scanner = createAgyQuotaScanner(deps);
  app.get(agyQuotaRoute, async (_request, response) => {
    const now = new Date();
    await scanner.scanAgyQuota(now);
    response.json(scanner.readAgyQuota(now));
  });
}
