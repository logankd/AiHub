import { execFile, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as nodePty from '@lydell/node-pty';
import type { IPty } from '@lydell/node-pty';
import type { WebSocket } from 'ws';
import * as diagnostics from './diagnostics.ts';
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
  pty: IPty;
  mirror: ScreenMirror;
  // Raw pty output, capped. Only the shell cwd check and diagnostics read it; views get the mirror snapshot.
  replay: string;
  // Every character the pty has sent since it started. Unlike replay.length, it keeps growing after replay hits
  // its cap, so "has output stopped?" checks use it.
  receivedCharacters: number;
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
  const terminal: HostedTerminal = { pid: 0, kind, cwd, startedAt: Date.now(), pty, mirror, replay: '', receivedCharacters: 0, clients: new Set(), pendingClients: new Set(), agentId: options.agentId, parentSessionId: options.parentSessionId, agyLogPath: command.agyLogPath };

  pty.onData(data => {
    options.onData?.();
    terminal.receivedCharacters += data.length;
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
      options.onExit?.({ pid: terminal.pid, exitCode, signal, cause: killCauseByPid.get(terminal.pid) ?? 'exited' });
      killCauseByPid.delete(terminal.pid);
      resolve(undefined);
    });

    const pidTimer = setInterval(() => {
      if (pty.pid !== 0) {
        clearInterval(pidTimer);
        terminal.pid = pty.pid;
        diagnostics.log('pty_started', { ptyPid: terminal.pid, kind, cwd });
        terminals.set(terminal.pid, terminal);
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

      terminal.pty.write(message.data);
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

// Never throws, so callers can fire and forget it.
export async function kill(pid: number, reason: string, cause: ExitCause): Promise<void> {
  const startedAt = Date.now();
  killCauseByPid.set(pid, cause);
  diagnostics.log('pty_kill', { ptyPid: pid, reason, rule: 'taskkill /T /F on the pty pid, then wait for the pty exit; pty.kill() is never called' });
  await killProcessTree(pid, reason);
  const remaining = await waitForExit([pid]);
  if (remaining.length > 0) {
    killCauseByPid.delete(pid);
    diagnostics.warn('pty_kill_no_exit', { ptyPid: pid, reason, waitedMilliseconds: Date.now() - startedAt, action: 'the terminal stays listed until node-pty reports its exit; the remembered kill cause was deleted so a later terminal reusing this pid does not inherit it' });
    return;
  }

  diagnostics.log('pty_kill_done', { ptyPid: pid, reason, milliseconds: Date.now() - startedAt });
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
