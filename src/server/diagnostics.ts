import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

export const isEnabled = process.env.AIHUB_DIAGNOSTICS === '1';

const logFolder = join(import.meta.dirname, '..', '..', 'logs');
const logPath = join(logFolder, 'server.log');
const rolledLogPath = `${logPath}.1`;
const maxLogBytes = 5 * 1024 * 1024;
const lagCheckMilliseconds = 1000;
const lagWarningMilliseconds = 2000;
// The watchdog runs on its own thread, so it can write while the main thread is stuck. The lag check above
// only reports a stall once it is over; a stall that never ends (a hung AiHub, D1) would leave no trace.
const watchdogCheckMilliseconds = 1000;
const watchdogStallMilliseconds = 5000;
const watchdogSource = `
const { workerData } = require('node:worker_threads');
const { appendFileSync } = require('node:fs');
const heartbeat = new Float64Array(workerData.heartbeatBuffer);
let stallStartedAt = 0;
function write(level, event, details) {
  try {
    appendFileSync(workerData.logPath, JSON.stringify({ time: new Date().toISOString(), level, event, pid: workerData.pid, thread: 'watchdog', ...details }) + '\\n');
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
      workerData: { heartbeatBuffer, logPath, pid: process.pid, stallMilliseconds: watchdogStallMilliseconds, checkMilliseconds: watchdogCheckMilliseconds },
    });
    worker.unref();
    worker.on('error', error => warn('watchdog_failed', { reason: String(error), action: 'stalls are still reported by event_loop_lag once they end' }));
    log('watchdog_started', { threadId: worker.threadId, stallMilliseconds: watchdogStallMilliseconds, checkMilliseconds: watchdogCheckMilliseconds });
  } catch (error) {
    warn('watchdog_failed', { reason: String(error), action: 'stalls are still reported by event_loop_lag once they end' });
  }
}

const loggedValueNames = new Set(['NODE_ENV', 'AIHUB_PORT', 'AIHUB_CONFIG', 'AIHUB_DIAGNOSTICS', 'TERM', 'COLORTERM']);

if (isEnabled) {
  mkdirSync(logFolder, { recursive: true });
}

let logBytes = isEnabled && existsSync(logPath) ? statSync(logPath).size : 0;

function write(level: string, event: string, details: Record<string, unknown>): void {
  if (!isEnabled) {
    return;
  }

  const line = `${JSON.stringify({ time: new Date().toISOString(), level, event, pid: process.pid, ...details })}\n`;
  const lineBytes = Buffer.byteLength(line);
  if (logBytes + lineBytes > maxLogBytes) {
    try {
      renameSync(logPath, rolledLogPath);
    } catch (error) {
      appendFileSync(logPath, `${JSON.stringify({ time: new Date().toISOString(), level: 'warn', event: 'log_roll_failed', pid: process.pid, logPath, rolledLogPath, reason: String(error), action: 'another process (the agent runner shares this log) probably rolled or holds the file; this process keeps appending and tries again after the next full log size' })}\n`);
    }

    logBytes = 0;
  }

  appendFileSync(logPath, line);
  logBytes += lineBytes;
}

function redactValue(name: string, value: string | undefined): string | undefined {
  return loggedValueNames.has(name) ? value : '<redacted>';
}

export function log(event: string, details: Record<string, unknown> = {}): void {
  write('info', event, details);
}

export function warn(event: string, details: Record<string, unknown> = {}): void {
  write('warn', event, details);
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
  if (!isEnabled) {
    return;
  }

  log('server_start', {
    port,
    configPath,
    logPath,
    nodeVersion: process.version,
    platform: process.platform,
    argv: process.argv,
    execArgv: process.execArgv,
    cwd: process.cwd(),
    env: redactEnv(process.env),
  });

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
