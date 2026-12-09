import { mkdirSync } from 'node:fs';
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
  seenKeys: Set<string>;
  tokensByModel: Map<string, TokenTotals>;
  inflight: Promise<void> | undefined;
  splitlessCacheLineCount: number;
  lastReadMilliseconds: number;
}

const chunkBytes = 1024 * 1024;
const newlineByte = 10;
const tokensPerMillion = 1_000_000;
// A state is dropped when nobody has asked for its cost for this long; the next read resumes from the cost cache.
const stateIdleMilliseconds = 60 * 60 * 1000;
const states = new Map<string, TranscriptCostState>();

// The cache keeps each transcript's read position and totals across restarts, so a restart does not re-parse
// every transcript from offset 0. It only caches: the transcripts (and the run logs) stay the source of truth,
// and the file can be deleted at any time; the next read then parses from 0 again. It is shared by every AiHub
// port and by retro-scan, since the totals depend only on the transcript. Any cache failure falls back to memory.
const cacheFolder = join(import.meta.dirname, '..', '..', 'data');
const cachePath = join(cacheFolder, 'cost-cache.sqlite');
const cacheBusyTimeoutMilliseconds = 2000;
let cacheReady: Promise<DatabaseSync | undefined> | undefined;

async function openCache(): Promise<DatabaseSync | undefined> {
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
    diagnostics.log('cost_cache_opened', { cachePath, rowCount, milliseconds: Math.round(performance.now() - startedAt) });
    return database;
  } catch (error) {
    diagnostics.warn('cost_cache_failed', { step: 'open', cachePath, reason: String(error), action: 'costs are kept in memory only; a restart parses transcripts from offset 0 again' });
    return undefined;
  }
}

function getCache(): Promise<DatabaseSync | undefined> {
  cacheReady ??= openCache();
  return cacheReady;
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
    state.seenKeys = new Set(JSON.parse(row.seen_keys) as string[]);
    diagnostics.detail('cost_cache_loaded', { transcriptPath, format: state.format, offset: state.offset, carriedBytes: state.carried.length, seenKeyCount: state.seenKeys.size, modelCount: state.tokensByModel.size, savedAt: row.saved_at });
  } catch (error) {
    resetState(state);
    diagnostics.warn('cost_cache_failed', { step: 'load', transcriptPath, cachePath, reason: String(error), action: 'the cached row is ignored and the transcript is parsed from offset 0' });
  }
}

function saveCachedState(database: DatabaseSync | undefined, transcriptPath: string, state: TranscriptCostState): void {
  if (database === undefined) {
    return;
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
    diagnostics.detail('cost_cache_saved', { transcriptPath, format: state.format, offset: state.offset, seenKeyCount: state.seenKeys.size, seenKeysCharacters: seenKeys.length, milliseconds: Math.round(performance.now() - startedAt) });
  } catch (error) {
    diagnostics.warn('cost_cache_failed', { step: 'save', transcriptPath, cachePath, offset: state.offset, reason: String(error), action: 'this read is kept in memory; the next save tries again' });
  }
}

function resetState(state: TranscriptCostState): void {
  state.offset = 0;
  state.carried = Buffer.alloc(0);
  state.seenKeys = new Set();
  state.tokensByModel = new Map();
  state.splitlessCacheLineCount = 0;
}

function evictIdleStates(nowMilliseconds: number): void {
  const evictedPaths: string[] = [];
  for (const [transcriptPath, state] of states) {
    const idleMilliseconds = nowMilliseconds - state.lastReadMilliseconds;
    if (state.inflight === undefined && idleMilliseconds > stateIdleMilliseconds) {
      states.delete(transcriptPath);
      evictedPaths.push(transcriptPath);
    }
  }

  if (evictedPaths.length > 0) {
    diagnostics.detail('cost_states_evicted', { evictedPaths, evictedCount: evictedPaths.length, remainingCount: states.size, stateIdleMilliseconds, meaning: 'these transcripts were not read for the idle limit; a later read resumes from the cost cache, or from offset 0 without it' });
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

  if (!state.seenKeys.has(key)) {
    state.seenKeys.add(key);
    let modelTotals = state.tokensByModel.get(model);
    if (modelTotals === undefined) {
      modelTotals = emptyTotals();
      state.tokensByModel.set(model, modelTotals);
    }

    addTokens(modelTotals, tokens);
  }

  return true;
}

async function advance(transcriptPath: string, state: TranscriptCostState, database: DatabaseSync | undefined): Promise<void> {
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
    splitlessCacheLineCount: state.splitlessCacheLineCount,
    milliseconds: Math.round(performance.now() - startedAt),
  });

  if (state.offset !== startOffset) {
    saveCachedState(database, transcriptPath, state);
  }
}

export async function readCost(transcriptPath: string, format: TranscriptFormat, prices: Record<string, ModelPrice>): Promise<CostSummary> {
  const database = await getCache();
  const nowMilliseconds = Date.now();
  evictIdleStates(nowMilliseconds);
  let state = states.get(transcriptPath);
  if (state === undefined) {
    state = { format, offset: 0, carried: Buffer.alloc(0), seenKeys: new Set(), tokensByModel: new Map(), inflight: undefined, splitlessCacheLineCount: 0, lastReadMilliseconds: nowMilliseconds };
    loadCachedState(database, transcriptPath, state);
    states.set(transcriptPath, state);
  }

  state.lastReadMilliseconds = nowMilliseconds;

  const costState = state;
  costState.inflight ??= advance(transcriptPath, costState, database).finally(() => {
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
