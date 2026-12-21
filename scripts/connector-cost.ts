import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

interface TokenSplit {
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
}

interface RefreshRow {
  runId: string;
  day: string;
  trigger: string;
  stageCosts: Map<number, number>;
  stageRunCount: number;
  summaryCost: number;
  totalCost: number | undefined;
  tokens: TokenSplit;
  turns: number;
  hasTokenData: boolean;
}

const args = process.argv.slice(2);
const folderFlagIndex = args.indexOf('--log-dir');
const runFlagIndex = args.indexOf('--run');
const logFolder = folderFlagIndex === -1 ? join(import.meta.dirname, '..', 'logs') : args[folderFlagIndex + 1];
const onlyRunId = runFlagIndex === -1 ? undefined : args[runFlagIndex + 1];

if (args.includes('--help') || (folderFlagIndex !== -1 && args[folderFlagIndex + 1] === undefined) || (runFlagIndex !== -1 && onlyRunId === undefined)) {
  console.error('Usage: node scripts/connector-cost.ts [--log-dir <folder>] [--run <runId>]');
  console.error('Reads server-*.log in the folder (default logs/) and prints, per hub refresh: runId, trigger, stage count, cost per stage, summary cost, total cost, token split and turns; then totals per day. Read-only.');
  process.exit(args.includes('--help') ? 0 : 1);
}

if (!existsSync(logFolder)) {
  console.error(`Log folder not found: ${logFolder}`);
  process.exit(2);
}

const rowsByRunId = new Map<string, RefreshRow>();

function rowFor(runId: string, time: string): RefreshRow {
  let row = rowsByRunId.get(runId);
  if (row === undefined) {
    row = { runId, day: time.slice(0, 10), trigger: 'unknown', stageCosts: new Map(), stageRunCount: 0, summaryCost: 0, totalCost: undefined, tokens: { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 }, turns: 0, hasTokenData: false };
    rowsByRunId.set(runId, row);
  }

  return row;
}

const logNames = readdirSync(logFolder).filter(name => /^server-.*\.log$/.test(name)).sort();
for (const logName of logNames) {
  for (const line of readFileSync(join(logFolder, logName), 'utf8').split('\n').filter(logLine => logLine.trim() !== '')) {
    let entry: Record<string, any>;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    if (typeof entry.runId !== 'string' || (onlyRunId !== undefined && entry.runId !== onlyRunId)) {
      continue;
    }

    if (entry.event === 'hub_refresh_started') {
      rowFor(entry.runId, entry.time).trigger = String(entry.trigger);
    } else if (entry.event === 'hub_stage_finished') {
      const row = rowFor(entry.runId, entry.time);
      row.stageRunCount += 1;
      row.stageCosts.set(entry.stage, (row.stageCosts.get(entry.stage) ?? 0) + Number(entry.costUsd ?? 0));
    } else if (entry.event === 'hub_summary_finished') {
      rowFor(entry.runId, entry.time).summaryCost += Number(entry.costUsd ?? 0);
    } else if (entry.event === 'hub_refresh_finished') {
      rowFor(entry.runId, entry.time).totalCost = entry.costUsd === undefined || entry.costUsd === null ? undefined : Number(entry.costUsd);
    } else if (entry.event === 'connector_run_exit') {
      const row = rowFor(entry.runId, entry.time);
      row.turns += Number(entry.numTurns ?? 0);
      if (entry.usage !== undefined && entry.usage !== null) {
        row.hasTokenData = true;
        row.tokens.input += Number(entry.usage.input_tokens ?? 0);
        row.tokens.output += Number(entry.usage.output_tokens ?? 0);
        row.tokens.cacheCreation += Number(entry.usage.cache_creation_input_tokens ?? 0);
        row.tokens.cacheRead += Number(entry.usage.cache_read_input_tokens ?? 0);
      }
    }
  }
}

const refreshRows = [...rowsByRunId.values()].filter(row => row.trigger !== 'unknown' || row.totalCost !== undefined);
const dayTotals = new Map<string, { refreshes: number; cost: number }>();
for (const row of refreshRows) {
  const stageNumbers = [...row.stageCosts.keys()].sort((left, right) => left - right);
  const stageText = stageNumbers.map(stageNumber => `s${stageNumber}=$${row.stageCosts.get(stageNumber)!.toFixed(4)}`).join(' ');
  const tokenText = row.hasTokenData ? `in=${row.tokens.input} out=${row.tokens.output} cacheWrite=${row.tokens.cacheCreation} cacheRead=${row.tokens.cacheRead}` : 'tokens=n/a (logged before the token split existed)';
  const totalText = row.totalCost === undefined ? 'n/a (unfinished)' : `$${row.totalCost.toFixed(4)}`;
  console.log(`${row.runId} day=${row.day} trigger=${row.trigger} stages=${row.stageRunCount} ${stageText} summary=$${row.summaryCost.toFixed(4)} total=${totalText} turns=${row.turns} ${tokenText}`);
  if (row.totalCost === undefined) {
    continue;
  }

  const dayTotal = dayTotals.get(row.day) ?? { refreshes: 0, cost: 0 };
  dayTotal.refreshes += 1;
  dayTotal.cost += row.totalCost;
  dayTotals.set(row.day, dayTotal);
}

console.log('');
for (const day of [...dayTotals.keys()].sort()) {
  const dayTotal = dayTotals.get(day)!;
  console.log(`day ${day}: refreshes=${dayTotal.refreshes} total=$${dayTotal.cost.toFixed(4)} average=$${(dayTotal.cost / dayTotal.refreshes).toFixed(4)}`);
}

const allCost = [...dayTotals.values()].reduce((sum, dayTotal) => sum + dayTotal.cost, 0);
const allRefreshes = [...dayTotals.values()].reduce((sum, dayTotal) => sum + dayTotal.refreshes, 0);
console.log(`all: refreshes=${allRefreshes} total=$${allCost.toFixed(4)} average=$${(allRefreshes === 0 ? 0 : allCost / allRefreshes).toFixed(4)}`);
