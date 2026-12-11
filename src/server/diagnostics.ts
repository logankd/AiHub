import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

const codeFolder = join(import.meta.dirname, '..', '..');
const keepDays = 7;
const millisecondsPerDay = 24 * 60 * 60 * 1000;
const maxDetailBytes = 50 * 1024 * 1024;
const dayLogPattern = /^(?:server-(\d{4}-\d{2}-\d{2})\.log|slack-sender-(\d{4}-\d{2}-\d{2})-[A-Za-z0-9-]+\.jsonl|connector-run-(\d{4}-\d{2}-\d{2})-[A-Za-z0-9-]+\.jsonl)$/;
const lagCheckMilliseconds = 1000;
const lagWarningMilliseconds = 2000;
// The watchdog runs on its own thread, so it can write while the main thread is stuck. The lag check above
// only reports a stall once it is over; a stall that never ends (a hung AiHub, D1) would leave no trace.
const watchdogCheckMilliseconds = 1000;
const watchdogStallMilliseconds = 5000;
const watchdogSource = `
const { workerData } = require('node:worker_threads');
const { appendFileSync } = require('node:fs');
const { join } = require('node:path');
const heartbeat = new Float64Array(workerData.heartbeatBuffer);
let stallStartedAt = 0;
function write(level, event, details) {
  try {
    const dayLogPath = join(workerData.logFolder, 'server-' + new Date().toISOString().slice(0, 10) + '.log');
    appendFileSync(dayLogPath, JSON.stringify({ time: new Date().toISOString(), level, event, pid: workerData.pid, thread: 'watchdog', ...details }) + '\\n');
  } catch {}
}
setInterval(() => {
  const now = Date.now();
  const lastBeat = heartbeat[0];
  const silentMilliseconds = now - lastBeat;
  if (silentMilliseconds > workerData.stallMilliseconds) {
    if (stallStartedAt === 0) {
      stallStartedAt = lastBeat;
      write('warn', 'event_loop_stalled', { silentMilliseconds, lastHeartbeat: new Date(lastBeat).toISOString(), meaning: 'the main thread has not run for this long; HTTP, MCP and terminals are not answering' });
    }
  } else if (stallStartedAt !== 0) {
    write('warn', 'event_loop_stall_ended', { stalledMilliseconds: lastBeat - stallStartedAt, stallStarted: new Date(stallStartedAt).toISOString() });
    stallStartedAt = 0;
  }
}, workerData.checkMilliseconds);
`;

function startWatchdog(): void {
  const heartbeatBuffer = new SharedArrayBuffer(Float64Array.BYTES_PER_ELEMENT);
  const heartbeat = new Float64Array(heartbeatBuffer);
  heartbeat[0] = Date.now();
  const beatTimer = setInterval(() => {
    heartbeat[0] = Date.now();
  }, watchdogCheckMilliseconds);
  beatTimer.unref();

  try {
    const worker = new Worker(watchdogSource, {
      eval: true,
      workerData: { heartbeatBuffer, logFolder: logFolder(), pid: process.pid, stallMilliseconds: watchdogStallMilliseconds, checkMilliseconds: watchdogCheckMilliseconds },
    });
    worker.unref();
    worker.on('error', error => warn('watchdog_failed', { reason: String(error), action: 'stalls are still reported by event_loop_lag once they end' }));
    log('watchdog_started', { threadId: worker.threadId, stallMilliseconds: watchdogStallMilliseconds, checkMilliseconds: watchdogCheckMilliseconds });
  } catch (error) {
    warn('watchdog_failed', { reason: String(error), action: 'stalls are still reported by event_loop_lag once they end' });
  }
}

const loggedValueNames = new Set(['NODE_ENV', 'AIHUB_PORT', 'AIHUB_CONFIG', 'AIHUB_DIAGNOSTICS', 'AIHUB_LOG_DIR', 'AIHUB_SUMMARY_WINDOW_MS', 'TERM', 'COLORTERM']);
const summaryWindowVariable = 'AIHUB_SUMMARY_WINDOW_MS';
const defaultSummaryWindowMilliseconds = 60_000;
const minimumSummaryWindowMilliseconds = 1000;
let chosenSummaryWindowMilliseconds: number | undefined;

const createdFolders = new Set<string>();
const dayStates = new Map<string, { bytes: number; isCapLogged: boolean }>();
const repeatingKeys = new Set<string>();
const reportedWriteErrorKinds = new Set<string>();
let isMainThread = false;

export function logFolder(): string {
  return process.env.AIHUB_LOG_DIR || join(codeFolder, 'logs');
}

export function isDetailEnabled(): boolean {
  return process.env.AIHUB_DIAGNOSTICS === '1';
}

export function summaryWindowMilliseconds(): number {
  if (chosenSummaryWindowMilliseconds === undefined) {
    chosenSummaryWindowMilliseconds = readSummaryWindowMilliseconds(process.env[summaryWindowVariable]);
  }

  return chosenSummaryWindowMilliseconds;
}

function readSummaryWindowMilliseconds(value: string | undefined): number {
  if (value === undefined || value === '') {
    return defaultSummaryWindowMilliseconds;
  }

  const milliseconds = Number(value);
  if (!/^\d+$/.test(value) || milliseconds < minimumSummaryWindowMilliseconds) {
    warn('summary_window_ignored', {
      variable: summaryWindowVariable,
      value,
      minimumMilliseconds: minimumSummaryWindowMilliseconds,
      usedMilliseconds: defaultSummaryWindowMilliseconds,
      reason: `${summaryWindowVariable} must be a whole number of milliseconds of at least ${minimumSummaryWindowMilliseconds}`,
      affects: ['watcher_tick_summary', 'process_batch_probe_summary'],
    });
    return defaultSummaryWindowMilliseconds;
  }

  return milliseconds;
}

export function dayLogPath(folder: string, date: Date): string {
  return join(folder, `server-${date.toISOString().slice(0, 10)}.log`);
}

export function pruneOldLogs(folder: string, now: Date): void {
  const prunedNames: string[] = [];
  for (const name of readdirSync(folder)) {
    const dayMatch = dayLogPattern.exec(name);
    if (dayMatch === null) {
      continue;
    }

    const dayStart = Date.parse(`${dayMatch[1] ?? dayMatch[2] ?? dayMatch[3]}T00:00:00Z`);
    if (now.getTime() - dayStart > keepDays * millisecondsPerDay) {
      unlinkSync(join(folder, name));
      prunedNames.push(name);
    }
  }

  if (prunedNames.length > 0) {
    log('logs_pruned', { folder, keepDays, prunedNames });
  }
}

// Logging must never throw into its caller (a watcher tick, an MCP handler, a launch): a file system error
// (disk full, a locked file, a bad AIHUB_LOG_DIR) goes to stderr once per error kind and the line is dropped.
function write(level: string, event: string, details: Record<string, unknown>, isDetail: boolean): void {
  try {
    writeToDayFile(level, event, details, isDetail);
  } catch (error) {
    const errorKind = String((error as NodeJS.ErrnoException).code ?? (error as Error).name);
    if (!reportedWriteErrorKinds.has(errorKind)) {
      reportedWriteErrorKinds.add(errorKind);
      console.error(`AiHub log write failed (${errorKind}) for event ${event} in ${logFolder()}: ${String(error)}. Later errors of this kind are not printed; log lines are dropped while it lasts.`);
    }
  }
}

function writeToDayFile(level: string, event: string, details: Record<string, unknown>, isDetail: boolean): void {
  const now = new Date();
  const folder = logFolder();
  if (!createdFolders.has(folder)) {
    mkdirSync(folder, { recursive: true });
    createdFolders.add(folder);
  }

  const path = dayLogPath(folder, now);
  let dayState = dayStates.get(path);
  if (dayState === undefined) {
    dayState = { bytes: existsSync(path) ? statSync(path).size : 0, isCapLogged: false };
    dayStates.set(path, dayState);
    if (isMainThread) {
      pruneOldLogs(folder, now);
    }
  }

  const line = `${JSON.stringify({ time: now.toISOString(), level, event, pid: process.pid, ...details })}\n`;
  const lineBytes = Buffer.byteLength(line);
  if (isDetail && dayState.bytes + lineBytes > maxDetailBytes) {
    if (!dayState.isCapLogged) {
      dayState.isCapLogged = true;
      writeToDayFile('info', 'detail_cap_reached', { path, dayBytes: dayState.bytes, maxDetailBytes, consequence: 'detail lines are dropped for the rest of this UTC day in this process; base lines continue' }, false);
    }

    return;
  }

  appendFileSync(path, line);
  dayState.bytes += lineBytes;
}

function redactValue(name: string, value: string | undefined): string | undefined {
  return loggedValueNames.has(name) ? value : '<redacted>';
}

export function log(event: string, details: Record<string, unknown> = {}): void {
  write('info', event, details, false);
}

export function detail(event: string, details: Record<string, unknown> | (() => Record<string, unknown>) = {}): void {
  if (!isDetailEnabled()) {
    return;
  }

  write('info', event, typeof details === 'function' ? details() : details, true);
}

export function warn(event: string, details: Record<string, unknown> = {}): void {
  write('warn', event, details, false);
}

export function warnRepeating(key: string, event: string, details: Record<string, unknown> = {}): void {
  if (repeatingKeys.has(key)) {
    return;
  }

  repeatingKeys.add(key);
  warn(event, details);
}

export function clearRepeating(key: string): void {
  repeatingKeys.delete(key);
}

export function redactEnv(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).map(([name, value]) => [name, redactValue(name, value)]));
}

export function describeEnvDiff(baseEnv: NodeJS.ProcessEnv, childEnv: Record<string, string>) {
  const removed = Object.keys(baseEnv).filter(name => !(name in childEnv));
  const added: Record<string, string | undefined> = {};
  const changed: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(childEnv)) {
    if (!(name in baseEnv)) {
      added[name] = redactValue(name, value);
    } else if (baseEnv[name] !== value) {
      changed[name] = redactValue(name, value);
    }
  }

  return { removed, added, changed };
}

export function start(port: number, configPath: string): void {
  isMainThread = true;
  log('server_start', {
    port,
    nodeVersion: process.version,
    platform: process.platform,
    codeFolder,
    configPath,
    logFolder: logFolder(),
    keepDays,
    isDetailEnabled: isDetailEnabled(),
    summaryWindowMilliseconds: summaryWindowMilliseconds(),
    isSummaryWindowDefault: summaryWindowMilliseconds() === defaultSummaryWindowMilliseconds,
  });
  detail('server_env', () => ({ argv: process.argv, execArgv: process.execArgv, cwd: process.cwd(), env: redactEnv(process.env) }));

  let lastTickTime = performance.now();
  const lagTimer = setInterval(() => {
    const tickTime = performance.now();
    const lateMilliseconds = tickTime - lastTickTime - lagCheckMilliseconds;
    lastTickTime = tickTime;
    if (lateMilliseconds > lagWarningMilliseconds) {
      warn('event_loop_lag', { lateMilliseconds: Math.round(lateMilliseconds), thresholdMilliseconds: lagWarningMilliseconds });
    }
  }, lagCheckMilliseconds);
  lagTimer.unref();
  startWatchdog();
}

export function stop(exitCode: number): void {
  log('server_stop', { exitCode, uptimeSeconds: Math.round(process.uptime()), memory: process.memoryUsage() });
}
