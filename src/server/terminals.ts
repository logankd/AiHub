import { execFile, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as nodePty from '@lydell/node-pty';
import type { IPty } from '@lydell/node-pty';
import type { WebSocket } from 'ws';
import { maxTextBytes } from './agentComms.ts';
import { isProcessStartTime } from './agentProfiles.ts';
import * as diagnostics from './diagnostics.ts';
import { isSameStartTime, readProcessStartTime } from './processes.ts';
import type { KillOutcome, ProcessProbe } from './processes.ts';
import type { LaunchCommand, ToolName } from './sources/sessionSource.ts';

// Both packages are CommonJS without named ESM exports, so they are loaded through require.
const require = createRequire(import.meta.url);
const { Terminal: HeadlessTerminal } = require('@xterm/headless') as typeof import('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize') as typeof import('@xterm/addon-serialize');

export type TerminalKind = ToolName | 'shell';

// A headless xterm fed with every pty byte and resized with the pty. A new view gets a snapshot of its screen
// and scrollback at the pty's current size. Replaying the raw pty output instead scattered letters across the
// view: that output was drawn at older sizes and is full of cursor moves that land elsewhere at the new size.
interface ScreenMirror {
  screen: InstanceType<typeof HeadlessTerminal>;
  serializer: InstanceType<typeof SerializeAddon>;
}

// A socket that is waiting for its snapshot. Pty output that arrives meanwhile is not in the snapshot yet,
// so it is held here and sent right after it.
interface PendingClient {
  socket: WebSocket;
  heldData: string[];
}

export interface HostedTerminal {
  pid: number;
  kind: TerminalKind;
  cwd: string;
  startedAt: number;
  pidStartTime?: string;
  pty: IPty;
  mirror: ScreenMirror;
  // Raw pty output, capped. Only the shell cwd check and diagnostics read it; views get the mirror snapshot.
  replay: string;
  // Every character the pty has sent since it started. Unlike replay.length, it keeps growing after replay hits
  // its cap, so "has output stopped?" checks use it.
  receivedCharacters: number;
  lastOutputAt: number;
  lastUserInputAt: number;
  clients: Set<WebSocket>;
  pendingClients: Set<PendingClient>;
  agentId?: string;
  parentSessionId?: string;
  agyLogPath?: string;
}

export interface TerminalExit {
  pid: number;
  exitCode: number;
  signal: number | undefined;
  cause: ExitCause;
}

export interface LaunchOptions {
  loggedArgs?: string[];
  agentId?: string;
  parentSessionId?: string;
  onExit?: (exit: TerminalExit) => void;
  onData?: () => void;
}

export type ExitCause = 'user_close' | 'handoff_close' | 'aihub_stopping' | 'exited';

const exitListeners = new Set<(exit: TerminalExit) => void>();
const startTimePromises = new WeakMap<HostedTerminal, Promise<void>>();
const writeChains = new Map<number, Promise<void>>();
const processCheckTimeoutMilliseconds = 3000;
const defaultQuietWindowMilliseconds = 1500;
const oscSequencePattern = /\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g;
const stringSequencePattern = /\x1b[PX^_][\s\S]*?(?:\x1b\\|$)/g;
const csiSequencePattern = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const twoByteEscapePattern = /\x1b[@-Z\\-_]/g;
const controlCharsPattern = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const layoutWhitespacePattern = /[\t\r\n]+/g;
const claudeProcessNamePattern = /^claude(?:\.exe)?$/i;
const agyProcessNamePattern = /^(?:agy|antigravity)(?:\.exe)?$/i;
const permissionPromptPatterns = [
  /\bAllow\b[\s\S]{0,60}\bDeny\b/i,
  /[(\[]y\/n[)\]]/i,
  /Do you want to (?:proceed|allow|run|edit|create|delete|make this edit)/i,
  /Allow once|Allow always|Yes, and don't ask again|Press enter to confirm/i,
  /Esc to cancel|Waiting for approval|Permission required|Approve\?|Confirm\?/i,
];
const processTreeCommand = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress';

interface ProcessTreeEntry {
  ProcessId: number;
  ParentProcessId: number;
  Name: string;
}

export interface LiveProcessResult {
  isLive: boolean;
  processName?: string;
  reason?: string;
}

interface QuietCheckOptions {
  sessionStatus?: 'busy' | 'idle';
  isHandoffInFlight?: () => boolean;
  now?: () => number;
}

interface QuietCheckResult {
  isQuiet: boolean;
  reason?: string;
}

interface GuardedInputOptions extends QuietCheckOptions {
  quietMs?: number;
  checkLiveProcess?: (pid: number) => Promise<LiveProcessResult>;
}

type GuardedInputResult =
  | { isSent: true; bytesWritten: number }
  | { isSent: false; reason: string };

const killCauseByPid = new Map<number, ExitCause>();

const execFileAsync = promisify(execFile);
const taskkillTimeoutMilliseconds = 10_000;
const exitWaitMilliseconds = 5_000;
const exitPollMilliseconds = 100;
const replayLimit = 1_000_000;
const resetStyle = '\x1b[0m';
const cwdReportPattern = /\x1b\]7;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const cwdReportSearchCharacters = 2_000;
// Tells scripts run inside a hosted terminal which AiHub owns their pty, so `aihub.ps1 restart` can detach itself
// before it stops that AiHub (A51).
const hostPort = process.env.AIHUB_PORT ?? '4317';
const initialCols = 120;
const initialRows = 30;
// Lines of history a new view gets above the screen; the browser terminal keeps the same amount.
const mirrorScrollback = 5_000;
const terminals = new Map<number, HostedTerminal>();
// A Claude-opened tab names its creator. The UI selects it only when the viewed tab is one of creatorPids.
export interface FocusCreator {
  sessionId: string;
  pids: number[];
}

export interface FocusRequest {
  sequence: number;
  pid: number;
  creator?: FocusCreator;
}

let focusRequest: FocusRequest = { sequence: 0, pid: 0 };

export function requestFocus(pid: number, creator?: FocusCreator): void {
  focusRequest = { sequence: focusRequest.sequence + 1, pid, creator };
  diagnostics.detail('session_focus_requested', {
    sequence: focusRequest.sequence,
    newPid: pid,
    origin: creator === undefined ? 'user' : 'claude',
    creatorSessionId: creator?.sessionId,
    creatorPids: creator?.pids,
    meaning: creator === undefined ? 'the UI always selects the new tab' : 'the UI selects the new tab only if the viewed tab is one of creatorPids; it logs session_focus_decided',
  });
}

export function readFocusRequest() {
  return focusRequest;
}

function startTerminal(command: LaunchCommand, cwd: string, kind: TerminalKind, env: Record<string, string>, options: LaunchOptions): Promise<HostedTerminal | undefined> {
  const ptyOptions = { name: 'xterm-256color', cols: initialCols, rows: initialRows, cwd, env };
  diagnostics.log('pty_spawn', { kind, file: command.file, args: options.loggedArgs ?? command.args, cwd, env: diagnostics.describeEnvDiff(process.env, env) });
  const pty = nodePty.spawn(command.file, command.args, ptyOptions);

  const mirror = createScreenMirror();
  const startedAt = Date.now();
  const terminal: HostedTerminal = { pid: 0, kind, cwd, startedAt, pty, mirror, replay: '', receivedCharacters: 0, lastOutputAt: startedAt, lastUserInputAt: 0, clients: new Set(), pendingClients: new Set(), agentId: options.agentId, parentSessionId: options.parentSessionId, agyLogPath: command.agyLogPath };

  pty.onData(data => {
    options.onData?.();
    terminal.receivedCharacters += data.length;
    terminal.lastOutputAt = Date.now();
    mirror.screen.write(data);
    terminal.replay += data;
    if (terminal.replay.length > replayLimit) {
      const trimmed = terminal.replay.slice(-replayLimit);
      terminal.replay = resetStyle + trimmed.slice(trimmed.indexOf('\n') + 1);
    }

    if (kind === 'shell') {
      updateShellCwd(terminal, data);
    }

    for (const client of terminal.clients) {
      client.send(data);
    }

    for (const pendingClient of terminal.pendingClients) {
      pendingClient.heldData.push(data);
    }
  });

  return new Promise(resolve => {
    pty.onExit(({ exitCode, signal }) => {
      diagnostics.log('pty_exit', { ptyPid: terminal.pid, kind, cwd, exitCode, signal, runtimeSeconds: Math.round((Date.now() - terminal.startedAt) / 1000) });
      clearInterval(pidTimer);
      for (const client of terminal.clients) {
        client.close();
      }

      for (const pendingClient of terminal.pendingClients) {
        pendingClient.socket.close();
      }

      mirror.screen.dispose();
      terminals.delete(terminal.pid);
      writeChains.delete(terminal.pid);
      const exitEvent: TerminalExit = { pid: terminal.pid, exitCode, signal, cause: killCauseByPid.get(terminal.pid) ?? 'exited' };
      options.onExit?.(exitEvent);
      for (const listener of [...exitListeners]) {
        try {
          listener(exitEvent);
        } catch (error) {
          diagnostics.warn('pty_exit_listener_failed', { ptyPid: terminal.pid, reason: String(error) });
        }
      }

      killCauseByPid.delete(terminal.pid);
      resolve(undefined);
    });

    const pidTimer = setInterval(() => {
      if (pty.pid !== 0) {
        clearInterval(pidTimer);
        terminal.pid = pty.pid;
        diagnostics.log('pty_started', { ptyPid: terminal.pid, kind, cwd });
        terminals.set(terminal.pid, terminal);
        void recordTerminalStartTime(terminal);
        resolve(terminal);
      }
    }, 10);
  });
}

function updateShellCwd(terminal: HostedTerminal, data: string): void {
  const searchedText = terminal.replay.slice(-(data.length + cwdReportSearchCharacters));
  const reports = [...searchedText.matchAll(cwdReportPattern)];
  if (reports.length === 0) {
    return;
  }

  const reportedUrl = reports[reports.length - 1][1];
  let reportedCwd: string;
  try {
    reportedCwd = fileURLToPath(reportedUrl);
  } catch (error) {
    diagnostics.warn('shell_cwd_report_unreadable', { ptyPid: terminal.pid, reportedUrl, failure: String(error), action: 'the shell cwd stays ' + terminal.cwd });
    return;
  }

  if (reportedCwd === terminal.cwd) {
    return;
  }

  diagnostics.detail('shell_cwd_changed', { ptyPid: terminal.pid, previousCwd: terminal.cwd, reportedCwd, reportedUrl, source: 'OSC 7 from the AiHub shell prompt' });
  terminal.cwd = reportedCwd;
}

export async function launch(command: LaunchCommand, cwd: string, kind: TerminalKind, options: LaunchOptions = {}): Promise<HostedTerminal> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && name !== 'CLAUDECODE' && !name.startsWith('CLAUDE_')) {
      env[name] = value;
    }
  }

  env.AIHUB_HOSTED = '1';
  env.AIHUB_HOST_PORT = hostPort;
  const terminal = await startTerminal(command, cwd, kind, env, options);
  if (terminal === undefined) {
    throw new Error(`Could not start ${command.file} in ${cwd}.`);
  }

  return terminal;
}

function createScreenMirror(): ScreenMirror {
  const screen = new HeadlessTerminal({ cols: initialCols, rows: initialRows, scrollback: mirrorScrollback, allowProposedApi: true });
  const serializer = new SerializeAddon();
  screen.loadAddon(serializer);
  return { screen, serializer };
}

// The first message a view gets: the mirror's screen and scrollback, and the size they were drawn at, so the
// view can take that size before writing them. Everything after it is raw pty output.
function sendSnapshot(terminal: HostedTerminal, pendingClient: PendingClient): void {
  terminal.pendingClients.delete(pendingClient);
  if (pendingClient.socket.readyState !== pendingClient.socket.OPEN) {
    diagnostics.detail('terminal_snapshot_skipped', { ptyPid: terminal.pid, reason: 'the view closed before its snapshot was ready' });
    return;
  }

  const { screen, serializer } = terminal.mirror;
  const data = serializer.serialize({ scrollback: mirrorScrollback });
  pendingClient.socket.send(JSON.stringify({ type: 'snapshot', cols: screen.cols, rows: screen.rows, data }));
  for (const heldData of pendingClient.heldData) {
    pendingClient.socket.send(heldData);
  }

  terminal.clients.add(pendingClient.socket);
  diagnostics.detail('terminal_snapshot_sent', {
    ptyPid: terminal.pid,
    cols: screen.cols,
    rows: screen.rows,
    snapshotCharacters: data.length,
    heldChunks: pendingClient.heldData.length,
    heldCharacters: pendingClient.heldData.reduce((total, heldData) => total + heldData.length, 0),
    viewCount: terminal.clients.size,
    meaning: 'a view opened; it got the mirrored screen at the pty size, then the output that arrived while the snapshot was being made',
  });
}

function resizeTerminal(terminal: HostedTerminal, cols: unknown, rows: unknown): void {
  const isValidSize = Number.isInteger(cols) && Number.isInteger(rows) && (cols as number) > 0 && (rows as number) > 0;
  if (!isValidSize) {
    diagnostics.warn('pty_resize_refused', { ptyPid: terminal.pid, cols, rows, reason: 'cols and rows must be positive integers' });
    return;
  }

  const previousCols = terminal.mirror.screen.cols;
  const previousRows = terminal.mirror.screen.rows;
  terminal.pty.resize(cols as number, rows as number);
  terminal.mirror.screen.resize(cols as number, rows as number);
  diagnostics.detail('pty_resized', { ptyPid: terminal.pid, previousCols, previousRows, cols, rows, viewCount: terminal.clients.size });
}

export function readTerminalKind(pid: number): TerminalKind | undefined {
  return terminals.get(pid)?.kind;
}

// A chat terminal is a claude or agy chat the user started; the plain pwsh shell never is. The kind is recorded
// at launch from the chosen tool, so an agy New chat tab has kind 'agy'.
export function isChatTerminal(pid: number): boolean {
  const kind = readTerminalKind(pid);
  return kind === 'claude' || kind === 'agy';
}

export interface AttachOptions {
  canWrite?: () => boolean;
  canResize?: boolean;
  onRefusedInput?: () => void;
}

export function onTerminalExit(listener: (exit: TerminalExit) => void): () => void {
  exitListeners.add(listener);
  return () => {
    exitListeners.delete(listener);
  };
}

export function stripTerminalControlSequences(text: string): string {
  return text
    .replaceAll('\x1b[200~', '')
    .replaceAll('\x1b[201~', '')
    .replace(oscSequencePattern, '')
    .replace(stringSequencePattern, '')
    .replace(csiSequencePattern, '')
    .replace(twoByteEscapePattern, '')
    .replaceAll('\x03', '')
    .replace(controlCharsPattern, '')
    .replace(layoutWhitespacePattern, ' ')
    .trim();
}

function recordTerminalStartTime(terminal: HostedTerminal): Promise<void> {
  const probePromise = (async () => {
    try {
      const probe = await readProcessStartTime(terminal.pid);
      if (probe.status === 'running') {
        terminal.pidStartTime = probe.startTime;
        diagnostics.log('pty_start_time_recorded', { ptyPid: terminal.pid, pidStartTime: probe.startTime });
      } else {
        diagnostics.warn('pty_start_time_not_recorded', { ptyPid: terminal.pid, probeStatus: probe.status, reason: probe.status === 'unknown' ? probe.reason : 'the process was already gone' });
      }
    } catch (error) {
      diagnostics.warn('pty_start_time_failed', { ptyPid: terminal.pid, reason: String(error) });
    }
  })();
  startTimePromises.set(terminal, probePromise);
  return probePromise;
}

function readRenderedScreenText(terminal: HostedTerminal): string {
  const activeBuffer = terminal.mirror.screen.buffer.active;
  const startRow = Math.max(0, activeBuffer.length - terminal.mirror.screen.rows);
  const lines: string[] = [];
  for (let rowIndex = startRow; rowIndex < activeBuffer.length; rowIndex += 1) {
    const line = activeBuffer.getLine(rowIndex);
    if (line !== undefined) {
      const text = line.translateToString(true);
      if (text.length > 0) {
        lines.push(text);
      }
    }
  }

  return lines.join('\n');
}

function flushScreenMirror(terminal: HostedTerminal): Promise<void> {
  return new Promise<void>(resolve => {
    terminal.mirror.screen.write('', resolve);
  });
}

function hasPendingPermissionPrompt(terminal: HostedTerminal): boolean {
  const screenText = readRenderedScreenText(terminal);
  return permissionPromptPatterns.some(pattern => pattern.test(screenText));
}

function findLiveChatProcessInTree(kind: TerminalKind, rootPid: number, processes: ProcessTreeEntry[]): LiveProcessResult {
  const targetPattern = kind === 'claude' ? claudeProcessNamePattern : kind === 'agy' ? agyProcessNamePattern : undefined;
  if (targetPattern === undefined) {
    return { isLive: false, reason: `Refused: terminal kind "${kind}" is not a chat terminal.` };
  }

  const processById = new Map<number, ProcessTreeEntry>();
  const childrenByParentId = new Map<number, number[]>();
  for (const processEntry of processes) {
    processById.set(processEntry.ProcessId, processEntry);
    const children = childrenByParentId.get(processEntry.ParentProcessId) ?? [];
    children.push(processEntry.ProcessId);
    childrenByParentId.set(processEntry.ParentProcessId, children);
  }

  const visited = new Set<number>();
  const queue: number[] = [rootPid];
  while (queue.length > 0) {
    const currentPid = queue.shift() as number;
    if (visited.has(currentPid)) {
      continue;
    }

    visited.add(currentPid);
    const entry = processById.get(currentPid);
    if (entry !== undefined && targetPattern.test(entry.Name)) {
      return { isLive: true, processName: entry.Name };
    }

    for (const childPid of childrenByParentId.get(currentPid) ?? []) {
      if (!visited.has(childPid)) {
        queue.push(childPid);
      }
    }
  }

  return { isLive: false, reason: `Refused: no live ${kind} process was found under terminal pid ${rootPid} (bare shell or exited chat).` };
}

function enqueuePtyWrite<TResult>(pid: number, writeAction: (terminal: HostedTerminal) => TResult, fallback: TResult): Promise<TResult> {
  const previous = writeChains.get(pid) ?? Promise.resolve();
  const next = previous.then(() => {
    const target = terminals.get(pid);
    if (target === undefined) {
      return fallback;
    }

    return writeAction(target);
  });
  writeChains.set(pid, next.then(() => undefined, () => undefined));
  return next;
}

export async function isLiveChatProcess(pid: number, runProcessQuery?: () => Promise<string>): Promise<LiveProcessResult> {
  const terminal = terminals.get(pid);
  if (terminal === undefined) {
    return { isLive: false, reason: `Refused: terminal pid ${pid} is not managed.` };
  }

  if (terminal.kind !== 'claude' && terminal.kind !== 'agy') {
    return { isLive: false, reason: `Refused: terminal pid ${pid} is a ${terminal.kind} tab, not a chat terminal.` };
  }

  if (!Number.isInteger(pid) || pid <= 0) {
    return { isLive: false, reason: `Refused: invalid terminal pid ${pid}.` };
  }

  try {
    const rawOutput = runProcessQuery === undefined
      ? (await execFileAsync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', processTreeCommand], { timeout: processCheckTimeoutMilliseconds, windowsHide: true, encoding: 'utf8', shell: false })).stdout
      : await runProcessQuery();
    const parsed = JSON.parse(rawOutput) as unknown;
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const entries: ProcessTreeEntry[] = [];
    for (const row of rows) {
      if (typeof row === 'object' && row !== null && Number.isInteger((row as ProcessTreeEntry).ProcessId) && Number.isInteger((row as ProcessTreeEntry).ParentProcessId) && typeof (row as ProcessTreeEntry).Name === 'string') {
        entries.push(row as ProcessTreeEntry);
      }
    }

    return findLiveChatProcessInTree(terminal.kind, pid, entries);
  } catch (error) {
    return { isLive: false, reason: `Refused: live process check failed for pid ${pid} (${String(error)}).` };
  }
}

export function isTerminalQuiet(pid: number, quietMs: number, options: QuietCheckOptions = {}): QuietCheckResult {
  const terminal = terminals.get(pid);
  if (terminal === undefined) {
    return { isQuiet: false, reason: `Refused: terminal pid ${pid} is not managed.` };
  }

  if (terminal.kind !== 'claude' && terminal.kind !== 'agy') {
    return { isQuiet: false, reason: `Refused: terminal pid ${pid} is a ${terminal.kind} tab, not a chat terminal.` };
  }

  if (options.sessionStatus !== 'idle') {
    return { isQuiet: false, reason: `Refused: session on pid ${pid} is ${options.sessionStatus ?? 'unknown'}, not idle.` };
  }

  if (options.isHandoffInFlight?.() === true) {
    return { isQuiet: false, reason: `Refused: a handoff is currently in flight for terminal pid ${pid}.` };
  }

  if (hasPendingPermissionPrompt(terminal)) {
    return { isQuiet: false, reason: `Refused: terminal pid ${pid} appears to have a pending permission or tool prompt.` };
  }

  const nowMilliseconds = (options.now ?? Date.now)();
  if (nowMilliseconds - terminal.lastOutputAt < quietMs) {
    return { isQuiet: false, reason: `Refused: terminal pid ${pid} produced output within the last ${quietMs} ms.` };
  }

  if (terminal.lastUserInputAt > 0 && nowMilliseconds - terminal.lastUserInputAt < quietMs) {
    return { isQuiet: false, reason: `Refused: terminal pid ${pid} received user input within the last ${quietMs} ms.` };
  }

  return { isQuiet: true };
}

export async function sendGuardedInput(pid: number, text: string, options: GuardedInputOptions = {}): Promise<GuardedInputResult> {
  const terminal = terminals.get(pid);
  if (terminal === undefined) {
    return { isSent: false, reason: `Refused: terminal pid ${pid} is not managed.` };
  }

  if (!isChatTerminal(pid)) {
    return { isSent: false, reason: `Refused: terminal pid ${pid} is a ${terminal.kind} tab, not a chat terminal.` };
  }

  const rawBytes = Buffer.byteLength(text, 'utf8');
  if (rawBytes > maxTextBytes) {
    return { isSent: false, reason: `Refused: input is ${rawBytes} bytes; limit is ${maxTextBytes} bytes.` };
  }

  const sanitized = stripTerminalControlSequences(text);
  if (sanitized.length === 0) {
    return { isSent: false, reason: 'Refused: input is empty after stripping control sequences.' };
  }

  const sanitizedBytes = Buffer.byteLength(sanitized, 'utf8');
  if (sanitizedBytes > maxTextBytes) {
    return { isSent: false, reason: `Refused: sanitized input is ${sanitizedBytes} bytes; limit is ${maxTextBytes} bytes.` };
  }

  const baselineReceived = terminal.receivedCharacters;
  const baselineUserInputAt = terminal.lastUserInputAt;
  const liveResult = await (options.checkLiveProcess ?? isLiveChatProcess)(pid);
  if (!liveResult.isLive) {
    return { isSent: false, reason: liveResult.reason ?? `Refused: terminal pid ${pid} has no live chat process.` };
  }

  if (terminals.get(pid) !== terminal) {
    return { isSent: false, reason: `Refused: terminal pid ${pid} exited or was replaced during safety checks.` };
  }

  await flushScreenMirror(terminal);
  const quietResult = isTerminalQuiet(pid, options.quietMs ?? defaultQuietWindowMilliseconds, options);
  if (!quietResult.isQuiet) {
    return { isSent: false, reason: quietResult.reason ?? `Refused: terminal pid ${pid} is not quiet.` };
  }

  if (terminals.get(pid) !== terminal || terminal.receivedCharacters !== baselineReceived || terminal.lastUserInputAt !== baselineUserInputAt) {
    return { isSent: false, reason: `Refused: terminal pid ${pid} saw activity during safety checks.` };
  }

  const payload = `\x1b[200~${sanitized}\x1b[201~\r`;
  return await enqueuePtyWrite<GuardedInputResult>(
    pid,
    target => {
      if (target !== terminal || target.receivedCharacters !== baselineReceived || target.lastUserInputAt !== baselineUserInputAt) {
        return { isSent: false, reason: `Refused: terminal pid ${pid} saw activity before write.` };
      }

      target.pty.write(payload);
      return { isSent: true, bytesWritten: sanitizedBytes };
    },
    { isSent: false, reason: `Refused: terminal pid ${pid} exited before write.` },
  );
}

export async function sendSoftInterrupt(pid: number): Promise<{ isSent: boolean; reason?: string }> {
  if (!isChatTerminal(pid)) {
    const kind = readTerminalKind(pid);
    return { isSent: false, reason: kind === undefined ? `Refused: terminal pid ${pid} is not managed.` : `Refused: terminal pid ${pid} is a ${kind} tab, not a chat terminal.` };
  }

  return await enqueuePtyWrite<{ isSent: boolean; reason?: string }>(
    pid,
    target => {
      target.pty.write('\x03');
      return { isSent: true };
    },
    { isSent: false, reason: `Refused: terminal pid ${pid} exited before interrupt.` },
  );
}

export function attach(pid: number, socket: WebSocket, options: AttachOptions = {}): void {
  const terminal = terminals.get(pid)!;
  // The empty write's callback runs once the mirror has parsed every chunk written before it, so the snapshot
  // holds exactly the output up to now; later chunks are held for this socket until the snapshot is sent.
  const pendingClient: PendingClient = { socket, heldData: [] };
  terminal.pendingClients.add(pendingClient);
  terminal.mirror.screen.write('', () => sendSnapshot(terminal, pendingClient));

  socket.on('message', rawMessage => {
    let message;
    try {
      message = JSON.parse(rawMessage.toString());
    } catch {
      return;
    }

    if (message.type === 'input') {
      if (options.canWrite !== undefined && !options.canWrite()) {
        options.onRefusedInput?.();
        return;
      }

      terminal.lastUserInputAt = Date.now();
      const inputData = message.data;
      void enqueuePtyWrite(terminal.pid, target => {
        target.pty.write(inputData);
      }, undefined);
    } else if (message.type === 'resize') {
      if (options.canResize === false) {
        diagnostics.detail('pty_resize_ignored', { ptyPid: terminal.pid, reason: 'this view may not resize the terminal', meaning: 'a read-only phone view asked for a size; the desk size is kept' });
        return;
      }

      resizeTerminal(terminal, message.cols, message.rows);
    }
  });

  socket.on('close', () => {
    terminal.clients.delete(socket);
    terminal.pendingClients.delete(pendingClient);
  });
}

export function list(): HostedTerminal[] {
  return [...terminals.values()];
}

// Never pty.kill() on Windows. node-pty's kill starts the console-process kill asynchronously and then calls
// ClosePseudoConsole synchronously, which can block until the attached processes exit. A hosted claude chat
// that does not exit on its own then blocks the event loop forever: the server keeps its port and stops
// answering (A21). Killing the process tree first lets the pty end by itself, and nothing here blocks.
async function killProcessTree(pid: number, reason: string): Promise<void> {
  try {
    const { stdout } = await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: taskkillTimeoutMilliseconds });
    diagnostics.log('pty_tree_killed', { ptyPid: pid, reason, taskkillOutput: stdout.trim() });
  } catch (error) {
    diagnostics.warn('pty_tree_kill_failed', { ptyPid: pid, reason, failure: String(error), action: 'waiting for the pty exit anyway; the process may already have ended' });
  }
}

async function waitForExit(pids: number[]): Promise<number[]> {
  const deadline = Date.now() + exitWaitMilliseconds;
  while (pids.some(pid => terminals.has(pid)) && Date.now() < deadline) {
    await sleep(exitPollMilliseconds);
  }

  return pids.filter(pid => terminals.has(pid));
}

const ptyKillRefusedEvent = 'pty_kill_refused';

interface KillTerminalOptions {
  expectedTerminal?: HostedTerminal;
  probeStartTime?: (pid: number) => Promise<ProcessProbe>;
  runTaskkill?: (pid: number, reason: string) => Promise<void>;
}

export async function killTerminalVerified(pid: number, reason: string, cause: ExitCause, options: KillTerminalOptions = {}): Promise<KillOutcome> {
  const terminal = terminals.get(pid);
  if (terminal === undefined) {
    return { isKilled: false, isRefused: false, detail: `Nothing to kill: terminal pid ${pid} is not managed.` };
  }

  if (options.expectedTerminal !== undefined && terminal !== options.expectedTerminal) {
    const outcome = { isKilled: false, isRefused: true, detail: `Refused: terminal pid ${pid} no longer matches the targeted terminal instance.` };
    diagnostics.warn(ptyKillRefusedEvent, { ptyPid: pid, reason, detail: outcome.detail });
    return outcome;
  }

  if (terminal.pidStartTime === undefined) {
    const pendingProbe = startTimePromises.get(terminal);
    if (pendingProbe !== undefined) {
      await pendingProbe;
    }
  }

  if (terminals.get(pid) !== terminal) {
    const outcome = { isKilled: false, isRefused: true, detail: `Refused: terminal pid ${pid} exited or was replaced before kill verification.` };
    diagnostics.warn(ptyKillRefusedEvent, { ptyPid: pid, reason, detail: outcome.detail });
    return outcome;
  }

  if (!isProcessStartTime(terminal.pidStartTime)) {
    const outcome = { isKilled: false, isRefused: true, detail: `Refused: no valid recorded start time for terminal pid ${pid}, so the process cannot be told apart from a reused pid.` };
    diagnostics.warn(ptyKillRefusedEvent, { ptyPid: pid, reason, recordedStartTime: String(terminal.pidStartTime), detail: outcome.detail });
    return outcome;
  }

  const probe = await (options.probeStartTime ?? readProcessStartTime)(pid);
  if (probe.status === 'gone') {
    diagnostics.log('pty_kill_not_needed', { ptyPid: pid, reason, recordedStartTime: terminal.pidStartTime });
    return { isKilled: false, isRefused: false, detail: `Nothing to kill: pid ${pid} is not running.` };
  }

  if (probe.status === 'unknown') {
    const outcome = { isKilled: false, isRefused: true, detail: `Refused: the start time of pid ${pid} could not be read (${probe.reason}).` };
    diagnostics.warn(ptyKillRefusedEvent, { ptyPid: pid, reason, recordedStartTime: terminal.pidStartTime, probeStatus: probe.status, detail: outcome.detail });
    return outcome;
  }

  if (!isSameStartTime(probe.startTime, terminal.pidStartTime)) {
    const outcome = { isKilled: false, isRefused: true, detail: `Refused: pid ${pid} has start time ${probe.startTime}, recorded ${terminal.pidStartTime}.` };
    diagnostics.warn(ptyKillRefusedEvent, { ptyPid: pid, reason, recordedStartTime: terminal.pidStartTime, currentStartTime: probe.startTime, detail: outcome.detail });
    return outcome;
  }

  if (terminals.get(pid) !== terminal) {
    const outcome = { isKilled: false, isRefused: true, detail: `Refused: terminal pid ${pid} exited or was replaced before taskkill.` };
    diagnostics.warn(ptyKillRefusedEvent, { ptyPid: pid, reason, detail: outcome.detail });
    return outcome;
  }

  const startedAt = Date.now();
  killCauseByPid.set(pid, cause);
  diagnostics.log('pty_kill', { ptyPid: pid, reason, startTime: terminal.pidStartTime, rule: 'taskkill /T /F on the pty pid after start-time verification, then wait for the pty exit; pty.kill() is never called' });
  await (options.runTaskkill ?? killProcessTree)(pid, reason);
  const remaining = await waitForExit([pid]);
  if (remaining.length > 0) {
    killCauseByPid.delete(pid);
    const outcome = { isKilled: false, isRefused: true, detail: `taskkill completed for pid ${pid}, but the terminal did not exit in time.` };
    diagnostics.warn('pty_kill_no_exit', { ptyPid: pid, reason, waitedMilliseconds: Date.now() - startedAt, action: 'the terminal stays listed until node-pty reports its exit; the remembered kill cause was deleted so a later terminal reusing this pid does not inherit it' });
    return outcome;
  }

  diagnostics.log('pty_kill_done', { ptyPid: pid, reason, milliseconds: Date.now() - startedAt });
  return { isKilled: true, isRefused: false, detail: `Killed the process tree of pid ${pid} (start time ${terminal.pidStartTime}).` };
}

export async function kill(pid: number, reason: string, cause: ExitCause): Promise<void> {
  await killTerminalVerified(pid, reason, cause);
}

export async function killAll(reason: string): Promise<void> {
  const startedAt = Date.now();
  const pids = [...terminals.keys()];
  diagnostics.log('pty_kill_all', { pids, reason });
  for (const pid of pids) {
    killCauseByPid.set(pid, 'aihub_stopping');
  }

  await Promise.all(pids.map(pid => killProcessTree(pid, reason)));
  const remaining = await waitForExit(pids);
  diagnostics.log('pty_kill_all_done', { pids, remaining, reason, milliseconds: Date.now() - startedAt, meaning: remaining.length === 0 ? 'every pty exited' : 'these ptys did not report an exit in time; the server exits anyway' });
}

// For process.on('exit'), where nothing async runs. A normal stop has already emptied the map through killAll.
export function killAllSync(reason: string): void {
  const pids = [...terminals.keys()];
  if (pids.length === 0) {
    return;
  }

  diagnostics.log('pty_kill_all_sync', { pids, reason });
  for (const pid of pids) {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: taskkillTimeoutMilliseconds, stdio: 'ignore' });
    } catch (error) {
      diagnostics.warn('pty_tree_kill_failed', { ptyPid: pid, reason, failure: String(error), action: 'the process may already have ended; exiting anyway' });
    }
  }
}
