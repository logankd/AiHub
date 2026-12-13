import { mkdirSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { ModelPrice } from './config.ts';
import * as diagnostics from './diagnostics.ts';

export type TranscriptFormat = 'claude' | 'agy';

export interface TokenTotals {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
}

export interface ModelCost {
  model: string;
  tokens: TokenTotals;
  costUsd: number | undefined;
}

export interface CostSummary {
  models: ModelCost[];
  tokens: TokenTotals;
  costUsd: number | undefined;
  isEstimated: boolean;
  unpricedModels: string[];
}

interface TranscriptCostState {
  format: TranscriptFormat;
  offset: number;
  carried: Buffer;
  // The most recent message keys, oldest first (a Set keeps insertion order). Bounded by recentKeyLimit.
  seenKeys: Set<string>;
  tokensByModel: Map<string, TokenTotals>;
  inflight: Promise<void> | undefined;
  splitlessCacheLineCount: number;
  lastReadMilliseconds: number;
  // True when the offset moved since the last cache save; the dirty timer or an eviction saves it.
  isDirty: boolean;
  // Counted since this state was created (not saved): keys skipped as repeats, and keys dropped off the window.
  repeatedKeyCount: number;
  forgottenKeyCount: number;
}

const chunkBytes = 1024 * 1024;
const newlineByte = 10;
const tokensPerMillion = 1_000_000;
// A state is dropped when nobody has asked for its cost for this long; the next read resumes from the cost cache.
const stateIdleMilliseconds = 60 * 60 * 1000;
const states = new Map<string, TranscriptCostState>();
// Claude writes one assistant message as several lines (one per content block) that share message.id, and
// those lines are always consecutive: a scan of 1,174 transcripts (28,907 repeats) found every repeat to be
// the most recently added key. agy step keys never repeat. So only a short window of recent keys is needed to
// dedupe; 200 leaves a wide margin while keeping each saved row to a few KB.
const recentKeyLimit = 200;
// A transcript whose offset moved is saved at most once per this interval, and on eviction and process exit.
const dirtySaveDelayMilliseconds = 10_000;
let dirtySaveTimer: NodeJS.Timeout | undefined;
let totalSaveCount = 0;
let coalescedAdvanceCount = 0;

// The cache keeps each transcript's read position and totals across restarts, so a restart does not re-parse
// every transcript from offset 0. It only caches: the transcripts (and the run logs) stay the source of truth,
// and the file can be deleted at any time; the next read then parses from 0 again. It is shared by every AiHub
// port and by retro-scan, since the totals depend only on the transcript. Any cache failure falls back to memory.
const cacheFolder = join(import.meta.dirname, '..', '..', 'data');
const cachePath = join(cacheFolder, 'cost-cache.sqlite');
const cacheBusyTimeoutMilliseconds = 2000;
let cacheReady: Promise<DatabaseSync | undefined> | undefined;
let openedCache: DatabaseSync | undefined;

async function openCache(openReason: string): Promise<DatabaseSync | undefined> {
  const startedAt = performance.now();
  try {
    const { DatabaseSync } = await import('node:sqlite');
    mkdirSync(cacheFolder, { recursive: true });
    const database = new DatabaseSync(cachePath, { timeout: cacheBusyTimeoutMilliseconds });
    database.exec('PRAGMA journal_mode = WAL');
    database.exec(`CREATE TABLE IF NOT EXISTS transcript_cost (
      transcript_path TEXT PRIMARY KEY,
      format TEXT NOT NULL,
      read_offset INTEGER NOT NULL,
      carried BLOB NOT NULL,
      splitless_cache_line_count INTEGER NOT NULL,
      tokens_by_model TEXT NOT NULL,
      seen_keys TEXT NOT NULL,
      saved_at TEXT NOT NULL
    )`);
    const rowCount = (database.prepare('SELECT COUNT(*) AS rowCount FROM transcript_cost').get() as { rowCount: number }).rowCount;
    diagnostics.log('cost_cache_opened', { cachePath, rowCount, openReason, milliseconds: Math.round(performance.now() - startedAt) });
    openedCache = database;
    // Prepended so it runs before other exit listeners (main.ts stops diagnostics on exit). The save is synchronous,
    // so it completes inside the exit handler.
    process.prependListener('exit', exitCode => saveDirtyStates(database, `process exit ${exitCode}`));
    return database;
  } catch (error) {
    diagnostics.warn('cost_cache_failed', { step: 'open', cachePath, reason: String(error), action: 'costs are kept in memory only; a restart parses transcripts from offset 0 again' });
    return undefined;
  }
}

function getCache(openReason: string): Promise<DatabaseSync | undefined> {
  cacheReady ??= openCache(openReason);
  return cacheReady;
}

function readWriteAheadLogBytes(): number | undefined {
  try {
    return statSync(`${cachePath}-wal`).size;
  } catch {
    return undefined;
  }
}

// Folds the write-ahead log back into the database and truncates it, so the -wal file does not keep growing.
// Another process (retro-scan, a second AiHub port) holding the cache open can make it partial (busy = 1).
export async function checkpointCostCache(trigger: string): Promise<void> {
  const database = await getCache(`checkpoint (${trigger})`);
  if (database === undefined) {
    return;
  }

  const startedAt = performance.now();
  const walBytesBefore = readWriteAheadLogBytes();
  try {
    const result = database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number; log: number; checkpointed: number };
    diagnostics.log('cost_cache_checkpointed', {
      trigger,
      cachePath,
      walBytesBefore,
      walBytesAfter: readWriteAheadLogBytes(),
      isBusy: result.busy !== 0,
      walFrameCount: result.log,
      checkpointedFrameCount: result.checkpointed,
      milliseconds: Math.round(performance.now() - startedAt),
      meaning: result.busy !== 0 ? 'another connection held the log, so the checkpoint was partial; the next one tries again' : 'the log was copied into the database and truncated',
    });
  } catch (error) {
    diagnostics.warn('cost_cache_failed', { step: 'checkpoint', trigger, cachePath, walBytesBefore, reason: String(error), action: 'the log keeps its size until the next checkpoint; costs are unaffected' });
  }
}

// Called once at boot, outside any request path, so the first cost read does not pay the open (it took 6 s once).
export async function openCostCacheAtBoot(): Promise<void> {
  await getCache('boot');
  await checkpointCostCache('boot');
}

interface CachedCostRow {
  format: string;
  read_offset: number;
  carried: Uint8Array;
  splitless_cache_line_count: number;
  tokens_by_model: string;
  seen_keys: string;
  saved_at: string;
}

function loadCachedState(database: DatabaseSync | undefined, transcriptPath: string, state: TranscriptCostState): void {
  if (database === undefined) {
    return;
  }

  try {
    const row = database.prepare('SELECT format, read_offset, carried, splitless_cache_line_count, tokens_by_model, seen_keys, saved_at FROM transcript_cost WHERE transcript_path = ?').get(transcriptPath) as CachedCostRow | undefined;
    if (row === undefined) {
      diagnostics.detail('cost_cache_missed', { transcriptPath, format: state.format, action: 'parsing from offset 0' });
      return;
    }

    if (row.format !== state.format) {
      diagnostics.warn('cost_cache_format_mismatch', { transcriptPath, cachedFormat: row.format, requestedFormat: state.format, action: 'the cached row is ignored and the transcript is parsed from offset 0; the next save replaces it' });
      return;
    }

    state.offset = row.read_offset;
    state.carried = Buffer.from(row.carried);
    state.splitlessCacheLineCount = row.splitless_cache_line_count;
    state.tokensByModel = new Map(Object.entries(JSON.parse(row.tokens_by_model) as Record<string, TokenTotals>));
    state.seenKeys = loadRecentKeys(transcriptPath, state, JSON.parse(row.seen_keys) as string[]);
    diagnostics.detail('cost_cache_loaded', { transcriptPath, format: state.format, offset: state.offset, carriedBytes: state.carried.length, seenKeyCount: state.seenKeys.size, modelCount: state.tokensByModel.size, savedAt: row.saved_at });
  } catch (error) {
    resetState(state);
    diagnostics.warn('cost_cache_failed', { step: 'load', transcriptPath, cachePath, reason: String(error), action: 'the cached row is ignored and the transcript is parsed from offset 0' });
  }
}

// Rows saved before the window existed hold every key of the transcript, oldest first. Only the newest
// recentKeyLimit keys can still match a repeat, so the rest are dropped and the row is marked for a re-save.
function loadRecentKeys(transcriptPath: string, state: TranscriptCostState, savedKeys: string[]): Set<string> {
  if (savedKeys.length <= recentKeyLimit) {
    return new Set(savedKeys);
  }

  const recentKeys = savedKeys.slice(-recentKeyLimit);
  state.isDirty = true;
  scheduleDirtySave();
  diagnostics.log('cost_cache_seen_keys_trimmed', { transcriptPath, format: state.format, savedKeyCount: savedKeys.length, keptKeyCount: recentKeys.length, recentKeyLimit, action: 'an old-format row; the newest keys are kept and the smaller row is saved by the dirty timer' });
  return new Set(recentKeys);
}

function scheduleDirtySave(): void {
  if (dirtySaveTimer !== undefined) {
    return;
  }

  dirtySaveTimer = setTimeout(() => {
    dirtySaveTimer = undefined;
    saveDirtyStates(openedCache, 'dirty timer');
  }, dirtySaveDelayMilliseconds);
  // A script such as retro-scan must still be able to exit; its exit listener saves what is left.
  dirtySaveTimer.unref();
}

function saveDirtyStates(database: DatabaseSync | undefined, trigger: string): void {
  const dirtyPaths = [...states].filter(([, state]) => state.isDirty).map(([transcriptPath]) => transcriptPath);
  if (database === undefined || dirtyPaths.length === 0) {
    return;
  }

  const startedAt = performance.now();
  let savedCount = 0;
  for (const transcriptPath of dirtyPaths) {
    if (saveCachedState(database, transcriptPath, states.get(transcriptPath)!, trigger)) {
      savedCount += 1;
    }
  }

  const details = { trigger, dirtyCount: dirtyPaths.length, savedCount, failedCount: dirtyPaths.length - savedCount, stateCount: states.size, totalSaveCount, coalescedAdvanceCount, dirtySaveDelayMilliseconds, milliseconds: Math.round(performance.now() - startedAt), meaning: 'coalescedAdvanceCount counts reads that moved an already-unsaved transcript, each one a save the dirty timer skipped' };
  if (trigger === 'dirty timer') {
    diagnostics.detail('cost_cache_dirty_saved', details);
  } else {
    diagnostics.log('cost_cache_dirty_saved', details);
  }
}

function saveCachedState(database: DatabaseSync | undefined, transcriptPath: string, state: TranscriptCostState, trigger: string): boolean {
  if (database === undefined) {
    return false;
  }

  const startedAt = performance.now();
  try {
    const tokensByModel = JSON.stringify(Object.fromEntries(state.tokensByModel));
    const seenKeys = JSON.stringify([...state.seenKeys]);
    database.prepare(`INSERT INTO transcript_cost (transcript_path, format, read_offset, carried, splitless_cache_line_count, tokens_by_model, seen_keys, saved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (transcript_path) DO UPDATE SET format = excluded.format, read_offset = excluded.read_offset, carried = excluded.carried,
        splitless_cache_line_count = excluded.splitless_cache_line_count, tokens_by_model = excluded.tokens_by_model,
        seen_keys = excluded.seen_keys, saved_at = excluded.saved_at`)
      .run(transcriptPath, state.format, state.offset, state.carried, state.splitlessCacheLineCount, tokensByModel, seenKeys, new Date().toISOString());
    state.isDirty = false;
    totalSaveCount += 1;
    diagnostics.detail('cost_cache_saved', { transcriptPath, trigger, format: state.format, offset: state.offset, seenKeyCount: state.seenKeys.size, seenKeysCharacters: seenKeys.length, totalSaveCount, milliseconds: Math.round(performance.now() - startedAt) });
    return true;
  } catch (error) {
    diagnostics.warn('cost_cache_failed', { step: 'save', trigger, transcriptPath, cachePath, offset: state.offset, reason: String(error), action: 'this read is kept in memory and stays unsaved; the next save tries again' });
    return false;
  }
}

function resetState(state: TranscriptCostState): void {
  state.offset = 0;
  state.carried = Buffer.alloc(0);
  state.seenKeys = new Set();
  state.tokensByModel = new Map();
  state.splitlessCacheLineCount = 0;
}

function evictIdleStates(database: DatabaseSync | undefined, nowMilliseconds: number): void {
  const evictedPaths: string[] = [];
  const savedOnEvictionPaths: string[] = [];
  for (const [transcriptPath, state] of states) {
    const idleMilliseconds = nowMilliseconds - state.lastReadMilliseconds;
    if (state.inflight === undefined && idleMilliseconds > stateIdleMilliseconds) {
      if (state.isDirty && saveCachedState(database, transcriptPath, state, 'eviction')) {
        savedOnEvictionPaths.push(transcriptPath);
      }

      states.delete(transcriptPath);
      evictedPaths.push(transcriptPath);
    }
  }

  if (evictedPaths.length > 0) {
    diagnostics.detail('cost_states_evicted', { evictedPaths, evictedCount: evictedPaths.length, savedOnEvictionPaths, savedOnEvictionCount: savedOnEvictionPaths.length, remainingCount: states.size, stateIdleMilliseconds, meaning: 'these transcripts were not read for the idle limit; unsaved ones were saved first; a later read resumes from the cost cache, or from offset 0 without it' });
  }
}

function emptyTotals(): TokenTotals {
  return { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 };
}

function addTokens(totals: TokenTotals, added: TokenTotals): void {
  totals.input += added.input;
  totals.output += added.output;
  totals.cacheWrite5m += added.cacheWrite5m;
  totals.cacheWrite1h += added.cacheWrite1h;
  totals.cacheRead += added.cacheRead;
}

function priceTokens(tokens: TokenTotals, price: ModelPrice): number {
  return (
    (tokens.input * price.input +
      tokens.output * price.output +
      tokens.cacheWrite5m * price.cacheWrite5m +
      tokens.cacheWrite1h * price.cacheWrite1h +
      tokens.cacheRead * price.cacheRead) /
    tokensPerMillion
  );
}

function rememberKey(state: TranscriptCostState, key: string): void {
  state.seenKeys.add(key);
  if (state.seenKeys.size > recentKeyLimit) {
    const oldestKey = state.seenKeys.values().next().value as string;
    state.seenKeys.delete(oldestKey);
    state.forgottenKeyCount += 1;
  }
}

function addLine(state: TranscriptCostState, line: string): boolean {
  let key: string;
  let model: string;
  let tokens: TokenTotals;

  if (state.format === 'claude') {
    if (!line.includes('"type":"assistant"')) {
      return false;
    }

    const parsed = JSON.parse(line);
    if (parsed.type !== 'assistant') {
      return false;
    }

    const { id, model: messageModel, usage } = parsed.message;
    key = id;
    model = messageModel;
    // Older transcripts have only the total cache_creation_input_tokens, without the 5m/1h split. Those count
    // as 5-minute writes (the default cache lifetime, and the cheaper rate, so the estimate is never inflated).
    // A missing cache field means no cache use on that line.
    const cacheCreation = usage.cache_creation;
    tokens = {
      input: usage.input_tokens,
      output: usage.output_tokens,
      cacheWrite5m: cacheCreation === undefined ? (usage.cache_creation_input_tokens ?? 0) : cacheCreation.ephemeral_5m_input_tokens,
      cacheWrite1h: cacheCreation === undefined ? 0 : cacheCreation.ephemeral_1h_input_tokens,
      cacheRead: usage.cache_read_input_tokens ?? 0,
    };
    if (cacheCreation === undefined) {
      state.splitlessCacheLineCount += 1;
    }
  } else {
    if (!line.includes('"PLANNER_RESPONSE"')) {
      return false;
    }

    const parsed = JSON.parse(line);
    if (parsed.type !== 'PLANNER_RESPONSE') {
      return false;
    }

    key = `step-${parsed.step_index}`;
    model = parsed.model;
    tokens = { input: parsed.input_tokens, output: parsed.output_tokens, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: parsed.cache_read_tokens };
  }

  const missingTokenFields = Object.entries(tokens).filter(([, value]) => typeof value !== 'number' || Number.isNaN(value)).map(([name]) => name);
  if (missingTokenFields.length > 0) {
    throw new Error(`token fields ${missingTokenFields.join(', ')} are not numbers`);
  }

  if (state.seenKeys.has(key)) {
    state.repeatedKeyCount += 1;
  } else {
    rememberKey(state, key);
    let modelTotals = state.tokensByModel.get(model);
    if (modelTotals === undefined) {
      modelTotals = emptyTotals();
      state.tokensByModel.set(model, modelTotals);
    }

    addTokens(modelTotals, tokens);
  }

  return true;
}

async function advance(transcriptPath: string, state: TranscriptCostState): Promise<void> {
  const startedAt = performance.now();
  let startOffset = state.offset;
  let parsedLineCount = 0;
  let skippedLineCount = 0;
  let chunkCount = 0;

  const fileHandle = await open(transcriptPath, 'r');
  try {
    const fileSize = (await fileHandle.stat()).size;
    if (fileSize < state.offset) {
      diagnostics.warn('cost_transcript_truncated', { transcriptPath, format: state.format, fileSize, previousOffset: state.offset, previousSeenKeyCount: state.seenKeys.size, action: 'the file shrank since the last read, so the counted tokens are dropped and the whole file is read again from offset 0' });
      resetState(state);
      startOffset = 0;
    }

    while (state.offset < fileSize) {
      const length = Math.min(chunkBytes, fileSize - state.offset);
      const chunk = Buffer.alloc(length);
      await fileHandle.read(chunk, 0, length, state.offset);
      const chunkStartOffset = state.offset;
      state.offset += length;
      chunkCount += 1;

      const buffer = Buffer.concat([state.carried, chunk]);
      const lastNewline = buffer.lastIndexOf(newlineByte);
      state.carried = buffer.subarray(lastNewline + 1);
      if (lastNewline >= 0) {
        for (const [lineIndex, line] of buffer.toString('utf8', 0, lastNewline).split('\n').entries()) {
          try {
            if (line !== '' && addLine(state, line)) {
              parsedLineCount += 1;
            }
          } catch (error) {
            skippedLineCount += 1;
            diagnostics.warn('cost_line_skipped', { transcriptPath, format: state.format, chunkStartOffset, chunkLength: length, lineIndexInChunk: lineIndex, lineCharacters: line.length, reason: String(error), action: 'this line adds no tokens; the other lines of the chunk are still counted' });
          }
        }
      }

      await yieldToEventLoop();
    }
  } finally {
    await fileHandle.close();
  }

  diagnostics.detail('cost_parse', {
    transcriptPath,
    format: state.format,
    startOffset,
    endOffset: state.offset,
    bytesRead: state.offset - startOffset,
    chunkCount,
    parsedLineCount,
    skippedLineCount,
    carriedBytes: state.carried.length,
    seenKeyCount: state.seenKeys.size,
    recentKeyLimit,
    repeatedKeyCount: state.repeatedKeyCount,
    forgottenKeyCount: state.forgottenKeyCount,
    splitlessCacheLineCount: state.splitlessCacheLineCount,
    milliseconds: Math.round(performance.now() - startedAt),
  });

  if (state.offset !== startOffset) {
    markDirty(state);
  }
}

function markDirty(state: TranscriptCostState): void {
  if (state.isDirty) {
    coalescedAdvanceCount += 1;
  }

  state.isDirty = true;
  scheduleDirtySave();
}

export async function readCost(transcriptPath: string, format: TranscriptFormat, prices: Record<string, ModelPrice>): Promise<CostSummary> {
  const database = await getCache('first cost read');
  const nowMilliseconds = Date.now();
  evictIdleStates(database, nowMilliseconds);
  let state = states.get(transcriptPath);
  if (state === undefined) {
    state = { format, offset: 0, carried: Buffer.alloc(0), seenKeys: new Set(), tokensByModel: new Map(), inflight: undefined, splitlessCacheLineCount: 0, lastReadMilliseconds: nowMilliseconds, isDirty: false, repeatedKeyCount: 0, forgottenKeyCount: 0 };
    loadCachedState(database, transcriptPath, state);
    states.set(transcriptPath, state);
  }

  state.lastReadMilliseconds = nowMilliseconds;

  const costState = state;
  costState.inflight ??= advance(transcriptPath, costState).finally(() => {
    costState.inflight = undefined;
  });
  await costState.inflight;

  const models: ModelCost[] = [];
  const tokens = emptyTotals();
  const unpricedModels: string[] = [];
  let costUsd: number | undefined;
  for (const [model, modelTokens] of costState.tokensByModel) {
    const price = Object.hasOwn(prices, model) ? prices[model] : undefined;
    const modelCostUsd = price === undefined ? undefined : priceTokens(modelTokens, price);
    if (modelCostUsd === undefined) {
      unpricedModels.push(model);
    } else {
      costUsd = (costUsd ?? 0) + modelCostUsd;
    }

    addTokens(tokens, modelTokens);
    models.push({ model, tokens: { ...modelTokens }, costUsd: modelCostUsd });
  }

  return { models, tokens, costUsd, isEstimated: costUsd !== undefined, unpricedModels };
}
