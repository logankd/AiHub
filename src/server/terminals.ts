import { execFile, execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import * as nodePty from '@lydell/node-pty';
import type { IPty } from '@lydell/node-pty';
import type { WebSocket } from 'ws';
import * as diagnostics from './diagnostics.ts';
import type { LaunchCommand, ToolName } from './sources/sessionSource.ts';

export type TerminalKind = ToolName | 'shell';

export interface HostedTerminal {
  pid: number;
  kind: TerminalKind;
  cwd: string;
  startedAt: number;
  pty: IPty;
  replay: string;
  // Every character the pty has sent since it started. Unlike replay.length, it keeps growing after replay hits
  // its cap, so "has output stopped?" checks use it.
  receivedCharacters: number;
  clients: Set<WebSocket>;
  agentId?: string;
  parentSessionId?: string;
}

export interface LaunchOptions {
  loggedArgs?: string[];
  agentId?: string;
  parentSessionId?: string;
  onExit?: (exit: { exitCode: number; signal: number | undefined }) => void;
  onData?: () => void;
}

const execFileAsync = promisify(execFile);
const taskkillTimeoutMilliseconds = 10_000;
const exitWaitMilliseconds = 5_000;
const exitPollMilliseconds = 100;
const replayLimit = 1_000_000;
const resetStyle = '\x1b[0m';
const cwdReportPattern = /\x1b\]7;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const cwdReportSearchCharacters = 2_000;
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
  diagnostics.log('session_focus_requested', {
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
  const ptyOptions = { name: 'xterm-256color', cols: 120, rows: 30, cwd, env };
  diagnostics.log('pty_spawn', { kind, file: command.file, args: options.loggedArgs ?? command.args, cwd, env: diagnostics.describeEnvDiff(process.env, env) });
  const pty = nodePty.spawn(command.file, command.args, ptyOptions);

  const terminal: HostedTerminal = { pid: 0, kind, cwd, startedAt: Date.now(), pty, replay: '', receivedCharacters: 0, clients: new Set(), agentId: options.agentId, parentSessionId: options.parentSessionId };

  pty.onData(data => {
    options.onData?.();
    terminal.receivedCharacters += data.length;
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
  });

  return new Promise(resolve => {
    pty.onExit(({ exitCode, signal }) => {
      diagnostics.log('pty_exit', { ptyPid: terminal.pid, kind, cwd, exitCode, signal, runtimeSeconds: Math.round((Date.now() - terminal.startedAt) / 1000) });
      clearInterval(pidTimer);
      for (const client of terminal.clients) {
        client.close();
      }

      terminals.delete(terminal.pid);
      options.onExit?.({ exitCode, signal });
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

  diagnostics.log('shell_cwd_changed', { ptyPid: terminal.pid, previousCwd: terminal.cwd, reportedCwd, reportedUrl, source: 'OSC 7 from the AiHub shell prompt' });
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
  const terminal = await startTerminal(command, cwd, kind, env, options);
  if (terminal === undefined) {
    throw new Error(`Could not start ${command.file} in ${cwd}.`);
  }

  return terminal;
}

export function attach(pid: number, socket: WebSocket): void {
  const terminal = terminals.get(pid)!;
  socket.send(terminal.replay);
  terminal.clients.add(socket);

  socket.on('message', rawMessage => {
    let message;
    try {
      message = JSON.parse(rawMessage.toString());
    } catch {
      return;
    }

    if (message.type === 'input') {
      terminal.pty.write(message.data);
    } else if (message.type === 'resize') {
      terminal.pty.resize(message.cols, message.rows);
    }
  });

  socket.on('close', () => terminal.clients.delete(socket));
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
export async function kill(pid: number, reason: string): Promise<void> {
  const startedAt = Date.now();
  diagnostics.log('pty_kill', { ptyPid: pid, reason, rule: 'taskkill /T /F on the pty pid, then wait for the pty exit; pty.kill() is never called' });
  await killProcessTree(pid, reason);
  const remaining = await waitForExit([pid]);
  if (remaining.length > 0) {
    diagnostics.warn('pty_kill_no_exit', { ptyPid: pid, reason, waitedMilliseconds: Date.now() - startedAt, action: 'the terminal stays listed until node-pty reports its exit' });
    return;
  }

  diagnostics.log('pty_kill_done', { ptyPid: pid, reason, milliseconds: Date.now() - startedAt });
}

export async function killAll(reason: string): Promise<void> {
  const startedAt = Date.now();
  const pids = [...terminals.keys()];
  diagnostics.log('pty_kill_all', { pids, reason });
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
