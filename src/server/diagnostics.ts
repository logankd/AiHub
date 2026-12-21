import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import inspector from 'node:inspector';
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
// Stack capture: on a stall the watchdog connects to the main thread's inspector (127.0.0.1 only), sends
// Debugger.pause, logs the call frames and resumes. V8 delivers the pause at the next JS statement, so a stall in
// JS is caught in the act (within ~100 ms), while a stall inside one native call (a sync syscall, ConPTY teardown,
// execFileSync) is caught the moment that call returns: the frames then name the JS that made the native call.
const stackNativeHintMilliseconds = 3000;
const stackGiveUpMilliseconds = 15 * 60 * 1000;
const stackFrameLimit = 40;
const watchdogSource = `
const { workerData } = require('node:worker_threads');
const { appendFile } = require('node:fs/promises');
const { join } = require('node:path');
const heartbeat = new Float64Array(workerData.heartbeatBuffer);
let stallStartedAt = 0;
let activeCapture = null;
// Async and chained (order kept): a write held by a volume snapshot must not stop this thread from handling
// the inspector messages of a stack capture. The line's time is when it was written here, not when it landed.
let writeChain = Promise.resolve();
function write(level, event, details) {
  const now = new Date();
  const dayLogPath = join(workerData.logFolder, 'server-' + now.toISOString().slice(0, 10) + '.log');
  const line = JSON.stringify({ time: now.toISOString(), level, event, pid: workerData.pid, thread: 'watchdog', ...details }) + '\\n';
  writeChain = writeChain.then(() => appendFile(dayLogPath, line)).catch(() => {});
}
const stackExpression = '(() => { const limit = Error.stackTraceLimit; Error.stackTraceLimit = 60; const stack = new Error("stall stack").stack; Error.stackTraceLimit = limit; return stack; })()';
function captureStack(stallStart) {
  if (activeCapture !== null) {
    return;
  }
  if (!workerData.inspectorUrl || typeof WebSocket !== 'function') {
    return;
  }
  const requestedAt = Date.now();
  const stallStarted = new Date(stallStart).toISOString();
  const capture = { isDone: false };
  activeCapture = capture;
  let socket;
  try {
    socket = new WebSocket(workerData.inspectorUrl);
  } catch (error) {
    write('warn', 'event_loop_stall_stack_failed', { stallStarted, reason: String(error), action: 'no stack for this stall; the next stall tries again' });
    activeCapture = null;
    return;
  }
  let nextId = 0;
  let evaluateId = -1;
  let frames = [];
  let pausedAt = 0;
  let isPendingLogged = false;
  const send = (method, params) => {
    nextId += 1;
    socket.send(JSON.stringify({ id: nextId, method, params }));
    return nextId;
  };
  const finish = () => {
    capture.isDone = true;
    clearTimeout(nativeTimer);
    clearTimeout(giveUpTimer);
    try { socket.close(); } catch {}
    if (activeCapture === capture) {
      activeCapture = null;
    }
  };
  const nativeTimer = setTimeout(() => {
    isPendingLogged = true;
    write('warn', 'event_loop_stall_stack_pending', { stallStarted, waitedMilliseconds: Date.now() - requestedAt, meaning: 'the pause has not landed, so the main thread is not running JS: it is stuck inside one native call (sync file or process call, ConPTY, a native addon). The stack is logged when that call returns, and its frames then name the JS that made the call' });
  }, workerData.nativeHintMilliseconds);
  const giveUpTimer = setTimeout(() => {
    write('warn', 'event_loop_stall_stack_failed', { stallStarted, waitedMilliseconds: Date.now() - requestedAt, reason: 'the main thread ran no JS for this long', action: 'gave up; closing the inspector session cancels the pause' });
    finish();
  }, workerData.giveUpMilliseconds);
  const logStack = (stack, evaluateProblem) => {
    const pausedAfterMilliseconds = pausedAt - requestedAt;
    const wasNativeBlock = pausedAfterMilliseconds >= workerData.nativeHintMilliseconds;
    write('warn', 'event_loop_stall_stack', {
      stallStarted,
      pausedAfterMilliseconds,
      stallMillisecondsAtPause: pausedAt - stallStart,
      isStallStillGoingAtPause: pausedAt - heartbeat[0] > workerData.stallMilliseconds,
      blockKind: wasNativeBlock ? 'native' : 'javascript',
      meaning: wasNativeBlock
        ? 'the main thread was inside a native call; these frames are the JS that was running when that call returned (normally its caller). If isStallStillGoingAtPause is false the stall may have ended on its own and these frames are just the next callback'
        : 'the main thread was running this JS when paused; the top frames are where the stall is spent',
      stack,
      framesNote: 'stack has source-mapped .ts lines; frames has the same calls at transpiled (tsx) line numbers and is the fallback when stack is missing',
      frames,
      evaluateProblem,
    });
  };
  socket.onopen = () => {
    send('Debugger.enable');
    send('Debugger.pause');
  };
  socket.onmessage = event => {
    if (capture.isDone) {
      return;
    }
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (message.method === 'Debugger.paused') {
      pausedAt = Date.now();
      const callFrames = message.params.callFrames || [];
      frames = callFrames.slice(0, workerData.frameLimit).map(frame => ({
        functionName: frame.functionName || '(anonymous)',
        url: frame.url,
        line: frame.location.lineNumber + 1,
        column: frame.location.columnNumber + 1,
      }));
      if (callFrames.length === 0) {
        logStack(undefined, 'the pause carried no call frames');
        send('Debugger.resume');
        finish();
        return;
      }
      evaluateId = send('Debugger.evaluateOnCallFrame', { callFrameId: callFrames[0].callFrameId, expression: stackExpression, silent: true, returnByValue: true });
      return;
    }
    if (message.id === evaluateId) {
      const value = message.result && message.result.result ? message.result.result.value : undefined;
      const problem = message.error ? JSON.stringify(message.error) : (typeof value === 'string' ? undefined : 'the stack expression gave no text');
      logStack(typeof value === 'string' ? value.split('\\n').slice(1).map(line => line.trim()).filter(line => !line.startsWith('at eval (eval at ')) : undefined, problem);
      send('Debugger.resume');
      send('Debugger.disable');
      finish();
    }
  };
  socket.onerror = event => {
    if (!capture.isDone) {
      write('warn', 'event_loop_stall_stack_failed', { stallStarted, isPendingLogged, reason: 'inspector socket error: ' + String(event && event.message ? event.message : event), action: 'no stack for this stall; the next stall tries again' });
      finish();
    }
  };
  socket.onclose = () => {
    if (!capture.isDone) {
      write('warn', 'event_loop_stall_stack_failed', { stallStarted, isPendingLogged, reason: 'the inspector closed the socket before the stack arrived (another debugger attached?)', action: 'no stack for this stall; the next stall tries again' });
      finish();
    }
  };
}
setInterval(() => {
  const now = Date.now();
  const lastBeat = heartbeat[0];
  const silentMilliseconds = now - lastBeat;
  if (silentMilliseconds > workerData.stallMilliseconds) {
    if (stallStartedAt === 0) {
      stallStartedAt = lastBeat;
      // Ask for the stack first: on 2026-12-21 the stall line's own write was held 35 s by a volume snapshot,
      // so a capture started after it only paused the main thread once the stall was over.
      captureStack(lastBeat);
      write('warn', 'event_loop_stalled', { silentMilliseconds, lastHeartbeat: new Date(lastBeat).toISOString(), stackCapture: workerData.inspectorUrl ? 'requested; see event_loop_stall_stack' : 'off (inspector not open)', meaning: 'the main thread has not run for this long; HTTP, MCP and terminals are not answering' });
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
  const inspectorUrl = openStallInspector();

  try {
    const worker = new Worker(watchdogSource, {
      eval: true,
      workerData: {
        heartbeatBuffer,
        logFolder: logFolder(),
        pid: process.pid,
        stallMilliseconds: watchdogStallMilliseconds,
        checkMilliseconds: watchdogCheckMilliseconds,
        inspectorUrl,
        nativeHintMilliseconds: stackNativeHintMilliseconds,
        giveUpMilliseconds: stackGiveUpMilliseconds,
        frameLimit: stackFrameLimit,
      },
    });
    worker.unref();
    worker.on('error', error => warn('watchdog_failed', { reason: String(error), action: 'stalls are still reported by event_loop_lag once they end' }));
    log('watchdog_started', {
      threadId: worker.threadId,
      stallMilliseconds: watchdogStallMilliseconds,
      checkMilliseconds: watchdogCheckMilliseconds,
      stackCapture: inspectorUrl === undefined ? 'off' : 'on',
      inspectorPort: inspectorUrl === undefined ? undefined : new URL(inspectorUrl).port,
      stackNativeHintMilliseconds,
      stackGiveUpMilliseconds,
    });
  } catch (error) {
    warn('watchdog_failed', { reason: String(error), action: 'stalls are still reported by event_loop_lag once they end' });
  }
}

// The watchdog's stack capture needs the main thread's inspector. It listens on 127.0.0.1 only, on a free port.
// Any local process running as this user can attach to it (as with --inspect); AiHub is single-user, so that
// adds nothing a local process could not already do. If AiHub was started with --inspect, that inspector is reused.
function openStallInspector(): string | undefined {
  try {
    const existingUrl = inspector.url();
    if (existingUrl !== undefined) {
      log('stall_inspector_reused', { port: new URL(existingUrl).port, reason: 'an inspector was already open (started with --inspect?)' });
      return existingUrl;
    }

    inspector.open(0, '127.0.0.1', false);
    const openedUrl = inspector.url();
    if (openedUrl === undefined) {
      warn('stall_inspector_failed', { reason: 'inspector.open returned but inspector.url() is undefined', action: 'stalls are logged without stacks' });
    }

    return openedUrl;
  } catch (error) {
    warn('stall_inspector_failed', { reason: String(error), action: 'stalls are logged without stacks' });
    return undefined;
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
    reportWriteError(error, `event ${event}`);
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

  if (isMainThread) {
    enqueueLine(path, line, lineBytes);
  } else {
    appendFileSync(path, line);
  }

  dayState.bytes += lineBytes;
}

// The server's main thread never writes log lines itself: a held write (SentinelOne's volume snapshots hold
// writes to C: for up to ~90 s) froze every HTTP, MCP and terminal answer while it lasted. Lines go to a queue
// that one fs.promises.appendFile at a time drains, so a held write delays logging, not AiHub, and uses one
// libuv pool thread. Order is kept. Scripts and hooks (no start() call) still write synchronously, so a
// short-lived process loses nothing on exit; the server's queue is written synchronously at exit.
const maxQueuedLogBytes = 20 * 1024 * 1024;
const slowLogWriteMilliseconds = 2000;
let queuedLines: { path: string; line: string; bytes: number }[] = [];
let queuedBytes = 0;
let isFlushing = false;
let droppedWhileFull = { lines: 0, bytes: 0, firstDroppedAt: '' };
let isExitFlushHooked = false;

function enqueueLine(path: string, line: string, lineBytes: number): void {
  if (queuedBytes + lineBytes > maxQueuedLogBytes) {
    if (droppedWhileFull.lines === 0) {
      droppedWhileFull.firstDroppedAt = new Date().toISOString();
    }

    droppedWhileFull.lines += 1;
    droppedWhileFull.bytes += lineBytes;
    return;
  }

  queuedLines.push({ path, line, bytes: lineBytes });
  queuedBytes += lineBytes;
  if (!isExitFlushHooked) {
    isExitFlushHooked = true;
    process.on('exit', flushQueueSync);
  }

  if (!isFlushing) {
    isFlushing = true;
    setImmediate(() => void drainQueue());
  }
}

async function drainQueue(): Promise<void> {
  try {
    while (queuedLines.length > 0) {
      // One append per run of lines for the same day file, so a burst costs one write.
      const path = queuedLines[0].path;
      let count = 0;
      let bytes = 0;
      while (count < queuedLines.length && queuedLines[count].path === path) {
        bytes += queuedLines[count].bytes;
        count += 1;
      }

      const batch = queuedLines.slice(0, count);
      const startedAt = Date.now();
      try {
        await appendFile(path, batch.map(entry => entry.line).join(''));
      } catch (error) {
        reportWriteError(error, `a batch of ${count} lines`);
      }

      queuedLines = queuedLines.slice(count);
      queuedBytes -= bytes;
      const milliseconds = Date.now() - startedAt;
      if (milliseconds > slowLogWriteMilliseconds) {
        warn('log_write_slow', {
          milliseconds,
          lineCount: count,
          bytes,
          stillQueuedLines: queuedLines.length,
          thresholdMilliseconds: slowLogWriteMilliseconds,
          meaning: 'the disk held this append (a volume snapshot such as SentinelOne\'s, or disk contention); AiHub kept answering because logging is off the main thread, only the lines were late',
        });
      }

      if (droppedWhileFull.lines > 0 && queuedBytes < maxQueuedLogBytes / 2) {
        const dropped = droppedWhileFull;
        droppedWhileFull = { lines: 0, bytes: 0, firstDroppedAt: '' };
        warn('log_lines_dropped', { ...dropped, maxQueuedLogBytes, reason: 'the log queue was full because writes were held for a long time' });
      }
    }
  } finally {
    isFlushing = false;
  }
}

function flushQueueSync(): void {
  const lines = queuedLines;
  queuedLines = [];
  queuedBytes = 0;
  for (const entry of lines) {
    try {
      appendFileSync(entry.path, entry.line);
    } catch (error) {
      reportWriteError(error, 'a line flushed at exit');
    }
  }
}

function reportWriteError(error: unknown, what: string): void {
  const errorKind = String((error as NodeJS.ErrnoException).code ?? (error as Error).name);
  if (!reportedWriteErrorKinds.has(errorKind)) {
    reportedWriteErrorKinds.add(errorKind);
    console.error(`AiHub log write failed (${errorKind}) for ${what} in ${logFolder()}: ${String(error)}. Later errors of this kind are not printed; log lines are dropped while it lasts.`);
  }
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
