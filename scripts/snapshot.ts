import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isSameStartTime, killTree, readProcessStartTime } from '../src/server/processes.ts';
import { defaultFakeSeconds, fakeAgentModes, maximumSleepSeconds } from './fake-agent.ts';
import type { FakeAgentMode } from './fake-agent.ts';
import { defaultEntryFiles, findMissingImports } from './import-check.ts';
import { shouldCopyEntry } from './snapshot-copy.ts';

// Usage:
//   node scripts/snapshot.ts start [--source <folder>] [--port <n>] [--story <id>] [--synthetic-home] [--no-diagnostics] [--summary-window-ms <n>] [--log-dir <path>]
//     Copies the AiHub code (default: this repo; --source takes a slice snapshot instead) to a new temp folder,
//     links node_modules as a junction, writes a config whose only story root is a scratch git repo's .scratch
//     folder holding one synthetic story, starts the copy on the port (default: the first free one from 4318)
//     with AIHUB_DIAGNOSTICS=1 (--no-diagnostics leaves it unset, so only the base log is written), waits until
//     it answers and serves only the synthetic story, and prints one JSON line: pid, port, folders, config path,
//     log paths. The server writes logs/server-<UTC day>.log in the copy's folder, or in the --log-dir folder (passed
//     to the copy as AIHUB_LOG_DIR, resolved against the current folder; the server creates it); the record's
//     serverLogFolder names that folder. An inherited AIHUB_LOG_DIR is removed from this script's own environment
//     before its first diagnostics write and is never passed to the copy, so a live log folder is never touched.
//     Copy the logs out before stop --remove, which deletes the copy's folder. --synthetic-home points HOME and USERPROFILE at a fake
//     home whose one Claude session (pid 4, always alive) is the synthetic story's session, so the copy never
//     reads the real ~/.claude; leave it off when a check launches a real claude, which needs the real home.
//     --summary-window-ms sets AIHUB_SUMMARY_WINDOW_MS for the copy only, the window of watcher_tick_summary and
//     process_batch_probe_summary (default 60000; the server ignores a value that is not a whole number of at least
//     1000 and logs summary_window_ignored). Without it an inherited AIHUB_SUMMARY_WINDOW_MS is removed.
//   node scripts/snapshot.ts stop <pid> [--remove]
//     Kills the process tree of a pid this script started (and no other: the pid must have a record and the same
//     start time), checks that the port is free, unlinks the node_modules junction and, with --remove, deletes
//     the snapshot folder.
// Every step is logged as one JSON line to stderr and to <temp>/aihub-snapshots/snapshot-script.log.

interface FakeAgentEntry {
  agentId: string;
  mode: FakeAgentMode;
  seconds: number;
  agentFolder: string;
  runnerPid: number | null;
  childPid: number | null;
}

interface SnapshotRecord {
  pid: number;
  startTime: string;
  port: number;
  folder: string;
  codeFolder: string;
  sourceFolder: string;
  storyRoot: string;
  story: string;
  sessionId: string;
  runId: string;
  configPath: string;
  homeFolder: string | null;
  serverOutputPath: string;
  serverLogFolder: string;
  startedAt: string;
  webMode: string;
  isFakeAgentEnabled: boolean;
  fakeAgents: FakeAgentEntry[];
  serverEnv?: Record<string, string>;
  isRealPush?: boolean;
  tsxCliPath?: string;
  restarts?: number;
}

interface ServerSettings {
  port: number;
  configPath: string;
  webMode: string;
  codeFolder: string;
  isDiagnosticsEnabled: boolean;
  logDirText: string | undefined;
  summaryWindowText: string | undefined;
  fakeAgent: { isEnabled: boolean; mode: FakeAgentMode | null; seconds: number | undefined };
  homeFolder: string | null;
  isRealPush: boolean;
}

interface SpawnedServer {
  pid: number;
  startTime: string;
  state: { hasExited: boolean; exitCode: number | null };
}

const serverEnvNames = ['AIHUB_PORT', 'AIHUB_CONFIG', 'AIHUB_WEB', 'AIHUB_DIAGNOSTICS', 'AIHUB_LOG_DIR', 'AIHUB_SUMMARY_WINDOW_MS', 'AIHUB_FAKE_AGENT', 'AIHUB_PUSH_FAKE_SEND', 'HOME', 'USERPROFILE'];
const usage = 'Usage: node scripts/snapshot.ts start [--source <folder>] [--port <n>] [--story <id>] [--synthetic-home] [--no-diagnostics] [--summary-window-ms <n>] [--log-dir <path>] [--web dev|dist] [--remote-port <n>] [--no-import-check] [--real-push] [--fake-agent [sleep|throw|die] [--fake-agent-seconds <n>]] | agent <pid> [sleep|throw|die] [--seconds <n>] | restart <pid> [--forget-start-times] | stop <pid> [--remove]';
const livePort = 4317;
const firstSnapshotPort = 4318;
const lastSnapshotPort = 4399;
const defaultStory = 'zz-snapshot-check';
const remoteHost = 'aihub-test.example.ts.net';
const remoteLogin = 'phone-user@example.com';
const syntheticSessionId = '11111111-2222-4333-8444-555555555555';
const syntheticSessionPid = 4;
const storyIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const skippedTopLevelEntries = ['node_modules', '.git', 'data', 'logs', 'dist'];
const startTimeoutMilliseconds = 60000;
const pollMilliseconds = 500;
const callTimeoutMilliseconds = 3000;
const outputTailCharacters = 3000;
const fakeAgentEvidenceTimeoutMilliseconds = 30000;
const shutdownTimeoutMilliseconds = 40000;
const headlessStopTimeoutMilliseconds = 10000;
const forgottenEvent = 'snapshot_registry_start_times_forgotten';
const launchCallTimeoutMilliseconds = 15000;
const runningAgentsPath = '/api/headless/running';
const resultFileName = 'result.json';
const pidFileName = 'pid.json';
const snapshotFileName = 'snapshot.json';
const fakeAgentSecondsOption = '--fake-agent-seconds';
const agentSecondsOption = '--seconds';
const aiHubFolder = resolve(import.meta.dirname, '..');
const snapshotsFolder = join(realpathSync.native(tmpdir()), 'aihub-snapshots');
const scriptLogPath = join(snapshotsFolder, 'snapshot-script.log');
const inheritedLogFolder = process.env.AIHUB_LOG_DIR;
delete process.env.AIHUB_LOG_DIR;

function log(event: string, details: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ time: new Date().toISOString(), pid: process.pid, event, ...details });
  console.error(line);
  mkdirSync(snapshotsFolder, { recursive: true });
  appendFileSync(scriptLogPath, `${line}\n`);
}

function fail(message: string, details: Record<string, unknown> = {}): never {
  log('snapshot_failed', { message, ...details });
  console.error(message);
  process.exit(1);
}

function readOption(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) {
    return undefined;
  }

  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    fail(`${name} needs a value. ${usage}`);
  }

  return value;
}

function recordPath(pid: number): string {
  return join(snapshotsFolder, `${pid}.json`);
}

async function isPortFree(port: number): Promise<boolean> {
  return await new Promise(resolvePromise => {
    const server = createServer();
    server.once('error', () => resolvePromise(false));
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolvePromise(true));
    });
  });
}

async function fetchJson(port: number, path: string): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(callTimeoutMilliseconds) });
  if (!response.ok) {
    throw new Error(`GET ${path} answered HTTP ${response.status}`);
  }

  return await response.json();
}

function readOutputTail(serverOutputPath: string): string {
  return readFileSync(serverOutputPath, 'utf8').slice(-outputTailCharacters);
}

async function killStarted(pid: number, startTime: string, reason: string): Promise<void> {
  const outcome = await killTree(pid, startTime);
  log('snapshot_start_rolled_back', { targetPid: pid, startTime, reason, isKilled: outcome.isKilled, isRefused: outcome.isRefused, detail: outcome.detail });
}

async function choosePort(requestedPortText: string | undefined): Promise<number> {
  if (requestedPortText !== undefined) {
    const requestedPort = Number(requestedPortText);
    if (!/^\d+$/.test(requestedPortText) || requestedPort < 1024 || requestedPort > 65535) {
      fail(`--port ${requestedPortText} is not a port number from 1024 to 65535.`);
    }

    if (requestedPort === livePort) {
      fail(`Refused: port ${livePort} is the live AiHub that hosts the user's chats. Pick another port or leave --port out.`, { requestedPort });
    }

    const isFree = await isPortFree(requestedPort);
    log('snapshot_port_checked', { port: requestedPort, isFree, how: 'tried to listen on 127.0.0.1:<port>, the address AiHub binds' });
    if (!isFree) {
      fail(`Port ${requestedPort} is in use. Stop what holds it (only if this script started it: snapshot.ts stop <pid>) or pick another port.`, { requestedPort });
    }

    return requestedPort;
  }

  const busyPorts: number[] = [];
  for (let port = firstSnapshotPort; port <= lastSnapshotPort; port += 1) {
    if (await isPortFree(port)) {
      log('snapshot_port_checked', { port, isFree: true, busyPortsSkipped: busyPorts, how: 'first free port from 4318 on 127.0.0.1' });
      return port;
    }

    busyPorts.push(port);
  }

  fail(`No free port from ${firstSnapshotPort} to ${lastSnapshotPort}. Stop old snapshots with snapshot.ts stop <pid>.`, { busyPorts });
}

function writeRecord(record: SnapshotRecord): void {
  writeFileSync(recordPath(record.pid), JSON.stringify(record, null, 2));
  writeFileSync(join(record.folder, snapshotFileName), JSON.stringify(record, null, 2));
}

function parseFakeMode(text: string): FakeAgentMode {
  const mode = fakeAgentModes.find(candidate => candidate === text);
  if (mode === undefined) {
    fail(`Fake agent mode "${text}" is not one of ${fakeAgentModes.join(', ')}. ${usage}`);
  }

  return mode;
}

function parseFakeSeconds(name: string, text: string | undefined, mode: FakeAgentMode): number | undefined {
  if (text === undefined) {
    return undefined;
  }

  if (!/^\d+$/.test(text) || Number(text) < 1 || Number(text) > maximumSleepSeconds) {
    fail(`${name} ${text} is not a whole number from 1 to ${maximumSleepSeconds}.`);
  }

  if (mode === 'throw') {
    fail(`${name} does not apply to the throw mode.`);
  }

  return Number(text);
}

function readFakeAgentOptions(): { isEnabled: boolean; mode: FakeAgentMode; seconds: number | undefined } {
  const index = process.argv.indexOf('--fake-agent');
  const secondsText = readOption(fakeAgentSecondsOption);
  if (index === -1) {
    if (secondsText !== undefined) {
      fail(`${fakeAgentSecondsOption} needs --fake-agent. ${usage}`);
    }

    return { isEnabled: false, mode: 'sleep', seconds: undefined };
  }

  const next = process.argv[index + 1];
  const mode = next === undefined || next.startsWith('--') ? 'sleep' : parseFakeMode(next);
  return { isEnabled: true, mode, seconds: parseFakeSeconds(fakeAgentSecondsOption, secondsText, mode) };
}

async function callLaunchAgent(port: number, launchArguments: Record<string, string>): Promise<{ agentId: string; pid: number }> {
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'launch_agent', arguments: launchArguments } };
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(launchCallTimeoutMilliseconds),
  });
  const answerText = await response.text();
  if (!response.ok) {
    throw new Error(`launch_agent answered HTTP ${response.status}: ${answerText.slice(0, outputTailCharacters)}`);
  }

  const dataLines = answerText.split(/\r?\n/).filter(line => line.startsWith('data:'));
  const message = JSON.parse(dataLines.length > 0 ? dataLines[dataLines.length - 1].slice('data:'.length) : answerText);
  if (message.error !== undefined) {
    throw new Error(`launch_agent was refused: ${String(message.error.message)}`);
  }

  if (message.result.isError === true) {
    throw new Error(`launch_agent was refused: ${String(message.result.content[0].text)}`);
  }

  return message.result.structuredContent ?? JSON.parse(message.result.content[0].text);
}

async function collectFakeAgentEvidence(record: SnapshotRecord, entry: FakeAgentEntry): Promise<{ isComplete: boolean; missing: string[]; found: Record<string, unknown> }> {
  const missing: string[] = [];
  const found: Record<string, unknown> = {};
  if (entry.mode === 'throw') {
    const resultPath = join(entry.agentFolder, resultFileName);
    if (!existsSync(resultPath)) {
      missing.push(resultFileName);
    } else {
      const result = JSON.parse(readFileSync(resultPath, 'utf8')) as { state: string; reasons: string[] };
      found.resultState = result.state;
      found.resultReasons = result.reasons;
    }

    return { isComplete: missing.length === 0, missing, found };
  }

  const pidPath = join(entry.agentFolder, pidFileName);
  if (!existsSync(pidPath)) {
    missing.push(pidFileName);
    return { isComplete: false, missing, found };
  }

  const pidFile = JSON.parse(readFileSync(pidPath, 'utf8')) as { runnerPid?: number; childPid?: number };
  found.runnerPid = pidFile.runnerPid ?? null;
  found.childPid = pidFile.childPid ?? null;
  for (const [name, pidValue] of [['runnerPid', pidFile.runnerPid], ['childPid', pidFile.childPid]] as const) {
    if (typeof pidValue !== 'number') {
      missing.push(`${name} in ${pidFileName}`);
      continue;
    }

    const probe = await readProcessStartTime(pidValue);
    found[`${name}Status`] = probe.status;
    if (probe.status !== 'running') {
      missing.push(`${name} ${pidValue} alive (status ${probe.status})`);
    }
  }

  const running = await fetchJson(record.port, runningAgentsPath) as { agents: { agentId: string; pid: number }[] };
  const listed = running.agents.find(agent => agent.agentId === entry.agentId);
  found.listedPid = listed?.pid ?? null;
  if (listed === undefined || listed.pid !== pidFile.runnerPid) {
    missing.push('the agent in /api/headless/running with pid equal to runnerPid');
  }

  return { isComplete: missing.length === 0, missing, found };
}

async function launchFakeAgent(record: SnapshotRecord, mode: FakeAgentMode, seconds: number | undefined): Promise<FakeAgentEntry> {
  const storyFolder = join(record.storyRoot, record.story);
  const repoFolder = join(record.folder, 'repo');
  const fakeFolder = join(storyFolder, 'fake-agent');
  mkdirSync(fakeFolder, { recursive: true });
  const suffix = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-')}-${randomBytes(2).toString('hex')}`;
  const argsFile = join(fakeFolder, `prompt-${suffix}.txt`);
  const outputPath = join(fakeFolder, `output-${suffix}.md`);
  const directive = `fake-agent: ${mode}${seconds === undefined ? '' : ` ${seconds}`}`;
  writeFileSync(argsFile, `${directive}\nSynthetic prompt: a fake agent started by snapshot.ts; no model is called.\n`);
  const launchStarted = performance.now();
  const launched = await callLaunchAgent(record.port, { story: record.story, sessionId: record.sessionId, tool: 'claude', role: 'scout', cwd: repoFolder, argsFile, outputPath, mode: 'headless' });
  const entry: FakeAgentEntry = { agentId: launched.agentId, mode, seconds: seconds ?? defaultFakeSeconds[mode], agentFolder: join(storyFolder, 'agents', launched.agentId), runnerPid: null, childPid: null };
  record.fakeAgents.push(entry);
  writeRecord(record);
  log('snapshot_fake_agent_launched', { agentId: entry.agentId, mode, seconds: entry.seconds, directive, runnerPid: launched.pid, argsFile, outputPath, agentFolder: entry.agentFolder, rpcMilliseconds: Math.round(performance.now() - launchStarted), how: 'tools/call launch_agent on POST /mcp of the snapshot server' });

  const checkStarted = performance.now();
  let evidence = await collectFakeAgentEvidence(record, entry);
  while (!evidence.isComplete && performance.now() - checkStarted < fakeAgentEvidenceTimeoutMilliseconds) {
    await sleep(pollMilliseconds);
    evidence = await collectFakeAgentEvidence(record, entry);
  }

  log('snapshot_fake_agent_checked', { agentId: entry.agentId, mode, isComplete: evidence.isComplete, missing: evidence.missing, found: evidence.found, waitedMilliseconds: Math.round(performance.now() - checkStarted), timeoutMilliseconds: fakeAgentEvidenceTimeoutMilliseconds });
  if (!evidence.isComplete) {
    throw new Error(`Fake agent ${entry.agentId} (${mode}) lacks evidence after ${fakeAgentEvidenceTimeoutMilliseconds} ms: ${evidence.missing.join('; ')}`);
  }

  if (mode !== 'throw') {
    entry.runnerPid = evidence.found.runnerPid as number;
    entry.childPid = evidence.found.childPid as number;
  }

  writeRecord(record);
  return entry;
}

function readOwnRecord(pidText: string | undefined, requestedEvent: string, requestedDetails: Record<string, unknown>): { pid: number; record: SnapshotRecord } {
  if (pidText === undefined || !/^\d+$/.test(pidText)) {
    fail(usage);
  }

  const pid = Number(pidText);
  log(requestedEvent, { targetPid: pid, ...requestedDetails });
  if (!existsSync(recordPath(pid))) {
    fail(`Refused: pid ${pid} has no record in ${snapshotsFolder}, so this script did not start it.`, { recordPath: recordPath(pid) });
  }

  const record = JSON.parse(readFileSync(recordPath(pid), 'utf8')) as SnapshotRecord;
  if (record.port === livePort) {
    fail(`Refused: the record of pid ${pid} names port ${livePort}, the live AiHub.`, { record });
  }

  return { pid, record };
}

async function agent(): Promise<void> {
  const modeText = process.argv[4];
  const mode = modeText === undefined || modeText.startsWith('--') ? 'sleep' : parseFakeMode(modeText);
  const seconds = parseFakeSeconds(agentSecondsOption, readOption(agentSecondsOption), mode);
  const { pid, record } = readOwnRecord(process.argv[3], 'snapshot_agent_requested', { mode, seconds: seconds ?? null });
  if (record.isFakeAgentEnabled !== true) {
    fail(`Refused: the snapshot of pid ${pid} was not started with --fake-agent, so its server would run a real claude. Start it with --fake-agent.`, { recordPath: recordPath(pid) });
  }

  if (await isServerProcessGone(record)) {
    fail(`Refused: the server of pid ${pid} is gone or was replaced, so port ${record.port} may belong to another program and a launch there could run a real claude. Start a new snapshot.`, { recordPath: recordPath(pid), port: record.port });
  }

  try {
    const entry = await launchFakeAgent(record, mode, seconds);
    console.log(JSON.stringify(entry));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), { targetPid: pid, mode });
  }
}

function buildServerEnv(settings: ServerSettings): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, AIHUB_PORT: String(settings.port), AIHUB_CONFIG: settings.configPath, AIHUB_WEB: settings.webMode };
  if (settings.isDiagnosticsEnabled) {
    childEnv.AIHUB_DIAGNOSTICS = '1';
  } else {
    delete childEnv.AIHUB_DIAGNOSTICS;
  }

  delete childEnv.AIHUB_AGENT_TOKEN;
  if (settings.logDirText !== undefined) {
    childEnv.AIHUB_LOG_DIR = resolve(settings.logDirText);
  }

  log('snapshot_log_dir_set', {
    value: childEnv.AIHUB_LOG_DIR ?? null,
    inheritedValue: inheritedLogFolder ?? null,
    source: settings.logDirText === undefined ? 'unset, so the server writes to logs in the copy\'s folder' : '--log-dir, resolved against the current folder',
    serverLogFolder: childEnv.AIHUB_LOG_DIR || join(settings.codeFolder, 'logs'),
    meaning: 'the inherited AIHUB_LOG_DIR was removed from this script\'s own environment at load, before its first diagnostics write, and is never passed to the snapshot server',
  });
  const inheritedSummaryWindow = childEnv.AIHUB_SUMMARY_WINDOW_MS;
  if (settings.summaryWindowText === undefined) {
    delete childEnv.AIHUB_SUMMARY_WINDOW_MS;
  } else {
    childEnv.AIHUB_SUMMARY_WINDOW_MS = settings.summaryWindowText;
  }

  log('snapshot_summary_window_set', {
    value: childEnv.AIHUB_SUMMARY_WINDOW_MS ?? null,
    inheritedValue: inheritedSummaryWindow ?? null,
    source: settings.summaryWindowText === undefined ? 'unset, so the server uses its default of 60000 ms' : '--summary-window-ms',
    meaning: 'the snapshot server validates the value and logs summary_window_ignored at start if it is not a whole number of at least 1000',
  });
  const inheritedFakeAgent = childEnv.AIHUB_FAKE_AGENT;
  if (settings.fakeAgent.isEnabled) {
    childEnv.AIHUB_FAKE_AGENT = '1';
  } else {
    delete childEnv.AIHUB_FAKE_AGENT;
  }

  log('snapshot_fake_agent_enabled', {
    value: childEnv.AIHUB_FAKE_AGENT ?? null,
    inheritedValue: inheritedFakeAgent ?? null,
    source: settings.fakeAgent.isEnabled ? '--fake-agent' : 'unset, so every agent the snapshot launches is real',
    mode: settings.fakeAgent.isEnabled ? settings.fakeAgent.mode : null,
    seconds: settings.fakeAgent.seconds ?? null,
    meaning: 'the snapshot server passes its environment to the runner, which then starts a node child instead of claude or agy; a pairing with --synthetic-home keeps the real ~/.claude out of the run',
  });
  const inheritedPushFakeSend = childEnv.AIHUB_PUSH_FAKE_SEND;
  if (settings.isRealPush) {
    delete childEnv.AIHUB_PUSH_FAKE_SEND;
  } else {
    childEnv.AIHUB_PUSH_FAKE_SEND = join(settings.codeFolder, 'logs', 'push-fake.jsonl');
  }

  log('snapshot_push_mode_set', {
    value: childEnv.AIHUB_PUSH_FAKE_SEND ?? null,
    inheritedValue: inheritedPushFakeSend ?? null,
    source: settings.isRealPush ? '--real-push, so the variable is removed and a push goes to the phone vendor service for real' : 'default, so every push is appended to this file and sent nowhere',
    meaning: 'a snapshot never calls a real push service unless --real-push was given',
  });
  if (settings.homeFolder !== null) {
    childEnv.HOME = settings.homeFolder;
    childEnv.USERPROFILE = settings.homeFolder;
  }

  return childEnv;
}

function pickServerEnv(childEnv: NodeJS.ProcessEnv): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of serverEnvNames) {
    const value = childEnv[name];
    if (value !== undefined) {
      picked[name] = value;
    }
  }

  return picked;
}

async function spawnServer(childEnv: NodeJS.ProcessEnv, settings: ServerSettings, tsxCliPath: string, serverOutputPath: string): Promise<SpawnedServer> {
  const outputDescriptor = openSync(serverOutputPath, 'a');
  const child = spawn(process.execPath, [tsxCliPath, join('src', 'server', 'main.ts')], {
    cwd: settings.codeFolder,
    env: childEnv,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', outputDescriptor, outputDescriptor],
  });
  closeSync(outputDescriptor);
  const pid = child.pid;
  if (pid === undefined) {
    fail('The snapshot process did not start (no pid).', { codeFolder: settings.codeFolder, serverOutputPath });
  }

  const state: { hasExited: boolean; exitCode: number | null } = { hasExited: false, exitCode: null };
  child.on('exit', code => {
    state.hasExited = true;
    state.exitCode = code;
  });
  child.unref();

  const probe = await readProcessStartTime(pid);
  if (probe.status !== 'running') {
    fail(`The snapshot process ${pid} is ${probe.status} right after the start.`, { probe, serverOutputTail: readOutputTail(serverOutputPath) });
  }

  log('snapshot_process_started', { webMode: settings.webMode, targetPid: pid, startTime: probe.startTime, command: [process.execPath, tsxCliPath, 'src/server/main.ts'], cwd: settings.codeFolder, env: { AIHUB_PORT: String(settings.port), AIHUB_CONFIG: settings.configPath, AIHUB_WEB: settings.webMode, AIHUB_DIAGNOSTICS: childEnv.AIHUB_DIAGNOSTICS, AIHUB_LOG_DIR: childEnv.AIHUB_LOG_DIR, AIHUB_SUMMARY_WINDOW_MS: childEnv.AIHUB_SUMMARY_WINDOW_MS, AIHUB_FAKE_AGENT: childEnv.AIHUB_FAKE_AGENT, HOME: childEnv.HOME, USERPROFILE: childEnv.USERPROFILE }, serverOutputPath });
  return { pid, startTime: probe.startTime, state };
}

async function waitUntilServed(record: SnapshotRecord, server: SpawnedServer): Promise<void> {
  const { pid, startTime, state } = server;
  const { port, story, serverOutputPath } = record;
  const startedMilliseconds = performance.now();
  let lastError = '';
  let status: { port?: number } | undefined;
  while (performance.now() - startedMilliseconds < startTimeoutMilliseconds) {
    if (state.hasExited) {
      fail(`The snapshot process ${pid} exited with code ${String(state.exitCode)} before it answered.`, { serverOutputTail: readOutputTail(serverOutputPath) });
    }

    try {
      status = await fetchJson(port, '/api/status') as { port?: number };
      break;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }

    await sleep(pollMilliseconds);
  }

  const waitedMilliseconds = Math.round(performance.now() - startedMilliseconds);
  if (status === undefined) {
    await killStarted(pid, startTime, 'no answer on /api/status in time');
    fail(`The snapshot did not answer on port ${port} within ${startTimeoutMilliseconds} ms (last error: ${lastError}); its tree was killed.`, { serverOutputTail: readOutputTail(serverOutputPath) });
  }

  if (status.port !== port) {
    await killStarted(pid, startTime, 'another server answered on the port');
    fail(`Port ${port} answered with port ${String(status.port)} in /api/status, so it is not this snapshot; its tree was killed.`, { status });
  }

  const servedStories = await fetchJson(port, '/api/stories') as { id: string; root: string }[];
  const servedStoryIds = servedStories.map(servedStory => servedStory.id);
  log('snapshot_answered', { port, waitedMilliseconds, status, servedStoryIds, servedRoots: [...new Set(servedStories.map(servedStory => servedStory.root))] });
  if (servedStories.length !== 1 || servedStoryIds[0] !== story) {
    await killStarted(pid, startTime, 'served stories other than the synthetic one');
    fail(`The snapshot served ${JSON.stringify(servedStoryIds)} instead of only "${story}" (a bad config makes AiHub fall back to the real story roots); its tree was killed. Read the server-<UTC day>.log files in ${record.serverLogFolder} for config_read.`, { servedStoryIds });
  }
}

async function start(): Promise<void> {
  const sourceFolder = realpathSync(resolve(readOption('--source') ?? aiHubFolder));
  const story = readOption('--story') ?? defaultStory;
  const isSyntheticHome = process.argv.includes('--synthetic-home');
  const isDiagnosticsEnabled = !process.argv.includes('--no-diagnostics');
  const summaryWindowText = readOption('--summary-window-ms');
  const logDirText = readOption('--log-dir');
  const webMode = readOption('--web') ?? 'dev';
  const fakeAgent = readFakeAgentOptions();
  log('snapshot_start_requested', { argv: process.argv.slice(2), sourceFolder, story, isSyntheticHome, isDiagnosticsEnabled, summaryWindowText: summaryWindowText ?? null, logDirText: logDirText ?? null, webMode, isFakeAgentEnabled: fakeAgent.isEnabled, fakeAgentMode: fakeAgent.mode, fakeAgentSeconds: fakeAgent.seconds ?? null });

  if (fakeAgent.isEnabled) {
    const fakeAgentPath = join(sourceFolder, 'scripts', 'fake-agent.ts');
    const runnerPath = join(sourceFolder, 'scripts', 'run-agent.ts');
    const hasFakeAgentFile = existsSync(fakeAgentPath);
    const isRunnerFake = existsSync(runnerPath) && readFileSync(runnerPath, 'utf8').includes('AIHUB_FAKE_AGENT');
    log('snapshot_fake_agent_source_checked', { fakeAgentPath, hasFakeAgentFile, runnerPath, isRunnerFake, meaning: 'a source without both would run the real, paid claude for the fake agent' });
    if (!hasFakeAgentFile || !isRunnerFake) {
      fail(`Refused: ${sourceFolder} has no fake agent support (scripts/fake-agent.ts and AIHUB_FAKE_AGENT in scripts/run-agent.ts), so --fake-agent would run the real claude. Use a source that has it.`, { hasFakeAgentFile, isRunnerFake });
    }
  }

  if (webMode !== 'dev' && webMode !== 'dist') {
    fail(`--web ${webMode} is not dev or dist. ${usage}`);
  }

  if (!storyIdPattern.test(story)) {
    fail(`--story "${story}" is not a story id (lower-case letters, digits and dashes, starting with a letter or digit, at most 64 characters).`);
  }

  if (!existsSync(join(sourceFolder, 'src', 'server', 'main.ts'))) {
    fail(`${sourceFolder} has no src/server/main.ts, so it is not an AiHub copy.`, { sourceFolder });
  }

  if (process.argv.includes('--no-import-check')) {
    log('snapshot_imports_check_skipped', { sourceFolder, meaning: '--no-import-check was given, so a missing imported file is not caught before the server starts' });
  } else {
    const importCheckStarted = performance.now();
    const importCheck = findMissingImports(sourceFolder, defaultEntryFiles);
    const missingCount = importCheck.missing.length + importCheck.missingEntries.length;
    log('snapshot_imports_checked', { sourceFolder, entryFiles: defaultEntryFiles, scannedFiles: importCheck.scannedFiles, missingCount, missing: importCheck.missing.slice(0, 50), missingEntries: importCheck.missingEntries.slice(0, 50), milliseconds: Math.round(performance.now() - importCheckStarted) });
    if (missingCount > 0) {
      const missingText = [
        ...importCheck.missing.map(item => `\`${item.resolved}\` (imported by \`${item.importer}\`)`),
        ...importCheck.missingEntries.map(entry => `\`${entry}\` (entry file)`)
      ].slice(0, 50).join(', ');
      fail(`Refused: ${missingCount} file(s) that the code imports are not in ${sourceFolder}, so the server would stop with ERR_MODULE_NOT_FOUND: ${missingText}. A checkpoint-ignore.txt path or a newer peer file is the usual cause; \`slice.ts snapshot <name>\` completes it. Nothing was copied and no port was taken. --no-import-check skips this check.`, { sourceFolder, missingCount });
    }
  }

  const realNodeModulesFolder = realpathSync(join(sourceFolder, 'node_modules'));
  const tsxCliPath = join(realNodeModulesFolder, 'tsx', 'dist', 'cli.mjs');
  if (!existsSync(tsxCliPath)) {
    fail(`${tsxCliPath} is missing; run npm install in the AiHub repo first.`, { realNodeModulesFolder });
  }

  const port = await choosePort(readOption('--port'));
  const remotePortText = readOption('--remote-port');
  let remotePort: number | undefined;
  if (remotePortText !== undefined) {
    remotePort = Number(remotePortText);
    if (!/^\d+$/.test(remotePortText) || remotePort < 1024 || remotePort > 65535 || remotePort === livePort || remotePort === port) {
      fail(`--remote-port ${remotePortText} is not a port number from 1024 to 65535 that differs from ${livePort} and from the snapshot port ${port}.`);
    }

    if (!(await isPortFree(remotePort))) {
      fail(`--remote-port ${remotePortText} is in use. Pick another port.`, { remotePort });
    }
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  const folder = join(snapshotsFolder, `${port}-${stamp}`);
  const codeFolder = join(folder, 'code');
  const repoFolder = join(folder, 'repo');
  const storyRoot = join(repoFolder, '.scratch');
  const storyFolder = join(storyRoot, story);
  const runId = `${stamp}-snapshot`;
  const configPath = join(folder, 'aihub.config.json');
  const serverOutputPath = join(folder, 'server.out');
  const homeFolder = isSyntheticHome ? join(folder, 'home') : null;

  const copiedEntries: string[] = [];
  cpSync(sourceFolder, codeFolder, {
    recursive: true,
    filter: sourcePath => {
      if (!shouldCopyEntry(sourceFolder, sourcePath, skippedTopLevelEntries)) {
        return false;
      }

      if (resolve(sourcePath, '..') === sourceFolder) {
        copiedEntries.push(basename(sourcePath));
      }

      return true;
    },
  });
  symlinkSync(realNodeModulesFolder, join(codeFolder, 'node_modules'), 'junction');
  log('snapshot_code_copied', { sourceFolder, codeFolder, copiedEntries, skippedTopLevelEntries, nodeModulesJunction: join(codeFolder, 'node_modules'), junctionTarget: realNodeModulesFolder });

  mkdirSync(join(storyFolder, 'runs'), { recursive: true });
  execFileSync('git', ['init', '-q', repoFolder]);
  const stateText = [
    `Session: ${syntheticSessionId}`,
    `Run: ${runId}`,
    'Mode: generic',
    'Phase: 4 implement',
    'Slice: 1/1 snapshot',
    'Gate: -',
    'Done: 0 sync, 1 intake',
    'Skipped: -',
    'Next: snapshot check',
    'Overrides: none',
    'Repos: none',
    'Open questions:',
    '',
  ].join('\n');
  writeFileSync(join(storyFolder, 'state.md'), stateText);
  writeFileSync(join(storyFolder, 'runs', `${runId}.jsonl`), '');
  log('snapshot_story_written', { repoFolder, storyRoot, story, storyFolder, sessionId: syntheticSessionId, runId, files: ['state.md', `runs/${runId}.jsonl`], isGitRepo: existsSync(join(repoFolder, '.git')) });

  const remoteConfig = remotePort === undefined ? undefined : { host: remoteHost, login: remoteLogin, port: remotePort };
  writeFileSync(configPath, JSON.stringify({ storyRoots: [storyRoot], prices: {}, remote: remoteConfig }, null, 2));
  if (remoteConfig !== undefined) {
    log('snapshot_remote_configured', { remotePort: remoteConfig.port, host: remoteConfig.host, loginIsPlaceholder: true, simulatedServeHeaders: { Host: remoteConfig.host, 'Tailscale-User-Login': remoteConfig.login, 'Sec-Fetch-Site': 'same-origin', 'Origin (writes)': `https://${remoteConfig.host}`, 'X-AiHub (writes)': '1' }, meaning: 'the phone listener starts only with --web dist; send these headers with curl or node to 127.0.0.1:<remote port> to simulate tailscale serve' });
  }

  const writtenConfig = JSON.parse(readFileSync(configPath, 'utf8')) as { storyRoots: string[] };
  log('snapshot_config_written', { configPath, storyRoots: writtenConfig.storyRoots, isRoundTripExact: writtenConfig.storyRoots[0] === storyRoot, how: 'JSON.stringify, so backslashes survive' });

  if (homeFolder !== null) {
    const claudeFolder = join(homeFolder, '.claude');
    const transcriptFolder = join(claudeFolder, 'projects', 'snapshot');
    mkdirSync(join(claudeFolder, 'sessions'), { recursive: true });
    mkdirSync(join(transcriptFolder, syntheticSessionId, 'subagents'), { recursive: true });
    const sessionFile = { pid: syntheticSessionPid, sessionId: syntheticSessionId, cwd: repoFolder, startedAt: Date.now(), name: 'snapshot synthetic session' };
    writeFileSync(join(claudeFolder, 'sessions', `${syntheticSessionPid}.json`), JSON.stringify(sessionFile));
    const transcriptLine = { type: 'user', sessionId: syntheticSessionId, cwd: repoFolder, timestamp: new Date().toISOString(), message: { role: 'user', content: 'synthetic snapshot session' } };
    writeFileSync(join(transcriptFolder, `${syntheticSessionId}.jsonl`), `${JSON.stringify(transcriptLine)}\n`);
    log('snapshot_home_written', { homeFolder, sessionFile, transcriptPath: join(transcriptFolder, `${syntheticSessionId}.jsonl`), subagentsFolder: join(transcriptFolder, syntheticSessionId, 'subagents'), meaning: 'HOME and USERPROFILE point here; pid 4 is the Windows System process, so the session always counts as alive; add subagents/agent-<id>.meta.json and .jsonl files to fake subagent rows' });
  }

  if (webMode === 'dist') {
    const viteCliPath = join(realNodeModulesFolder, 'vite', 'bin', 'vite.js');
    try {
      execFileSync(process.execPath, [viteCliPath, 'build', join('src', 'web'), '--outDir', join('..', '..', 'dist', 'web'), '--emptyOutDir'], { cwd: codeFolder, encoding: 'utf8', stdio: 'pipe' });
    } catch (error) {
      fail('The web client build in the snapshot copy failed, so the snapshot was not started.', { codeFolder, viteCliPath, output: String((error as { stdout?: string; stderr?: string }).stdout ?? '') + String((error as { stderr?: string }).stderr ?? '') });
    }

    log('snapshot_web_built', { codeFolder, distFolder: join(codeFolder, 'dist', 'web') });
  }

  const settings: ServerSettings = { port, configPath, webMode, codeFolder, isDiagnosticsEnabled, logDirText, summaryWindowText, fakeAgent: { isEnabled: fakeAgent.isEnabled, mode: fakeAgent.mode, seconds: fakeAgent.seconds }, homeFolder, isRealPush: process.argv.includes('--real-push') };
  const childEnv = buildServerEnv(settings);
  const server = await spawnServer(childEnv, settings, tsxCliPath, serverOutputPath);
  const pid = server.pid;

  const record: SnapshotRecord = {
    pid,
    startTime: server.startTime,
    port,
    folder,
    codeFolder,
    sourceFolder,
    storyRoot,
    story,
    sessionId: syntheticSessionId,
    runId,
    configPath,
    homeFolder,
    serverOutputPath,
    serverLogFolder: childEnv.AIHUB_LOG_DIR || join(codeFolder, 'logs'),
    startedAt: new Date().toISOString(),
    webMode,
    isFakeAgentEnabled: fakeAgent.isEnabled,
    fakeAgents: [],
    serverEnv: pickServerEnv(childEnv),
    isRealPush: settings.isRealPush,
    tsxCliPath,
    restarts: 0,
  };
  writeRecord(record);
  log('snapshot_record_written', { recordPath: recordPath(pid), folderRecordPath: join(folder, snapshotFileName) });

  await waitUntilServed(record, server);

  if (fakeAgent.isEnabled) {
    try {
      await launchFakeAgent(record, fakeAgent.mode, fakeAgent.seconds);
    } catch (error) {
      await killStarted(pid, server.startTime, 'the fake agent lacked its evidence');
      fail(`${error instanceof Error ? error.message : String(error)}; the snapshot tree was killed.`, { fakeAgents: record.fakeAgents });
    }
  }

  console.log(JSON.stringify(record));
}

async function readRunningAgents(port: number): Promise<{ agentId: string; pid: number; role: string }[] | null> {
  try {
    const running = await fetchJson(port, runningAgentsPath) as { agents: { agentId: string; pid: number; role: string }[] };
    return running.agents.map(agentStatus => ({ agentId: agentStatus.agentId, pid: agentStatus.pid, role: agentStatus.role }));
  } catch {
    return null;
  }
}

async function isServerProcessGone(record: SnapshotRecord): Promise<boolean> {
  const probe = await readProcessStartTime(record.pid);
  return probe.status === 'gone' || (probe.status === 'running' && !isSameStartTime(probe.startTime, record.startTime));
}

async function waitForShutdown(record: SnapshotRecord, timeoutMilliseconds: number): Promise<{ isProcessGone: boolean; isPortFreeNow: boolean; waitedMilliseconds: number }> {
  const startedMilliseconds = performance.now();
  let isProcessGone = await isServerProcessGone(record);
  let isPortFreeNow = await isPortFree(record.port);
  while (!(isProcessGone && isPortFreeNow) && performance.now() - startedMilliseconds < timeoutMilliseconds) {
    await sleep(pollMilliseconds);
    isProcessGone = isProcessGone || await isServerProcessGone(record);
    isPortFreeNow = await isPortFree(record.port);
  }

  return { isProcessGone, isPortFreeNow, waitedMilliseconds: Math.round(performance.now() - startedMilliseconds) };
}

async function postShutdown(port: number, query: string): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${port}/api/shutdown${query}`, { method: 'POST', signal: AbortSignal.timeout(callTimeoutMilliseconds) });
  if (!response.ok) {
    throw new Error(`POST /api/shutdown${query} answered HTTP ${response.status}`);
  }
}

function forgetStartTimes(record: SnapshotRecord): void {
  const registryPath = join(record.codeFolder, 'data', `agents-${record.port}.json`);
  if (!existsSync(registryPath)) {
    log(forgottenEvent, { registryPath, isRegistryPresent: false, forgotten: [], meaning: 'the server never wrote a registry, so there was nothing to change' });
    return;
  }

  const records = JSON.parse(readFileSync(registryPath, 'utf8')) as { agentId: string; kind: string; state: string; pid: number; pidStartTime?: string }[];
  const forgotten: { agentId: string; pid: number; pidStartTimeBefore: string }[] = [];
  for (const agentRecord of records) {
    if (agentRecord.kind === 'headless' && agentRecord.state === 'running' && agentRecord.pidStartTime !== undefined) {
      forgotten.push({ agentId: agentRecord.agentId, pid: agentRecord.pid, pidStartTimeBefore: agentRecord.pidStartTime });
      delete agentRecord.pidStartTime;
    }
  }

  const temporaryPath = `${registryPath}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temporaryPath, JSON.stringify(records));
  renameSync(temporaryPath, registryPath);
  log(forgottenEvent, { registryPath, isRegistryPresent: true, recordCount: records.length, forgotten, meaning: 'the state AiHub leaves when it dies between the runner spawn and the start-time save; the restarted server then runs the adoption check without a saved start time' });
}

async function restart(): Promise<void> {
  const isForgettingStartTimes = process.argv.includes('--forget-start-times');
  const { pid, record } = readOwnRecord(process.argv[3], 'snapshot_restart_received', { isForgettingStartTimes });
  if (record.serverEnv === undefined || record.tsxCliPath === undefined) {
    fail(`Refused: the record of pid ${pid} has no serverEnv or tsxCliPath, so an older script wrote it and the environment cannot be rebuilt. Stop it and start a new snapshot.`, { recordPath: recordPath(pid) });
  }

  const runningBefore = await readRunningAgents(record.port);
  log('snapshot_restart_requested', { targetPid: pid, port: record.port, isForgettingStartTimes, runningBefore, meaning: 'runningBefore is null when the server did not answer /api/headless/running' });
  const isServerAlreadyGone = await isServerProcessGone(record);
  if (!isServerAlreadyGone) {
    try {
      await postShutdown(record.port, '');
    } catch (error) {
      fail(`The shutdown request to pid ${pid} failed (${error instanceof Error ? error.message : String(error)}); nothing was restarted. Stop it with snapshot.ts stop ${pid}.`, { targetPid: pid });
    }
  }

  const shutdown = await waitForShutdown(record, shutdownTimeoutMilliseconds);
  log('snapshot_server_shut_down', { targetPid: pid, port: record.port, isServerAlreadyGone, ...shutdown, timeoutMilliseconds: shutdownTimeoutMilliseconds, how: 'POST /api/shutdown without stopHeadless, then waited for the pid to be gone and the port to be free' });
  if (!shutdown.isProcessGone || !shutdown.isPortFreeNow) {
    fail(`The server pid ${pid} did not shut down within ${shutdownTimeoutMilliseconds} ms (process gone: ${shutdown.isProcessGone}, port free: ${shutdown.isPortFreeNow}); the record is kept. Stop it with snapshot.ts stop ${pid}.`, { targetPid: pid, ...shutdown });
  }

  if (isForgettingStartTimes) {
    forgetStartTimes(record);
  }

  const serverEnv = record.serverEnv;
  const settings: ServerSettings = {
    port: record.port,
    configPath: record.configPath,
    webMode: record.webMode,
    codeFolder: record.codeFolder,
    isDiagnosticsEnabled: serverEnv.AIHUB_DIAGNOSTICS === '1',
    logDirText: serverEnv.AIHUB_LOG_DIR,
    summaryWindowText: serverEnv.AIHUB_SUMMARY_WINDOW_MS,
    fakeAgent: { isEnabled: record.isFakeAgentEnabled, mode: null, seconds: undefined },
    homeFolder: record.homeFolder,
    isRealPush: record.isRealPush === true,
  };
  const childEnv = buildServerEnv(settings);
  const server = await spawnServer(childEnv, settings, record.tsxCliPath, record.serverOutputPath);
  const newRecord: SnapshotRecord = { ...record, pid: server.pid, startTime: server.startTime, serverEnv: pickServerEnv(childEnv), restarts: record.restarts! + 1 };
  writeRecord(newRecord);
  unlinkSync(recordPath(pid));
  log('snapshot_record_written', { recordPath: recordPath(server.pid), folderRecordPath: join(record.folder, snapshotFileName), movedFromPid: pid });
  await waitUntilServed(newRecord, server);
  const runningAfter = await readRunningAgents(record.port);
  log('snapshot_restarted', { oldPid: pid, newPid: server.pid, port: record.port, restarts: newRecord.restarts, isForgettingStartTimes, runningBefore, runningAfter });
  console.log(JSON.stringify(newRecord));
}

async function stopHeadlessOfFakeRecord(record: SnapshotRecord): Promise<void> {
  const runnerPids = record.fakeAgents.map(entry => entry.runnerPid).filter(runnerPid => runnerPid !== null);
  let isRequested = true;
  let failure: string | null = null;
  try {
    if (await isServerProcessGone(record)) {
      isRequested = false;
      failure = 'server process already gone, so the port may belong to another program and no shutdown was posted';
    } else {
      await postShutdown(record.port, '?stopHeadless=true');
    }
  } catch (error) {
    isRequested = false;
    failure = error instanceof Error ? error.message : String(error);
  }

  const shutdown = isRequested ? await waitForShutdown(record, headlessStopTimeoutMilliseconds) : null;
  log('snapshot_headless_stopped', { targetPid: record.pid, port: record.port, isRequested, failure, shutdown, recordedRunnerPids: runnerPids, timeoutMilliseconds: headlessStopTimeoutMilliseconds, meaning: 'after a restart the runners are no longer in the server process tree, so taskkill /T alone would leave them; stopHeadless=true makes the server kill them first' });
}

async function stop(): Promise<void> {
  const isRemove = process.argv.includes('--remove');
  const { pid, record } = readOwnRecord(process.argv[3], 'snapshot_stop_requested', { isRemove });
  if (record.isFakeAgentEnabled === true) {
    await stopHeadlessOfFakeRecord(record);
  }

  const outcome = await killTree(pid, record.startTime);
  log('snapshot_kill', { targetPid: pid, startTime: record.startTime, port: record.port, isKilled: outcome.isKilled, isRefused: outcome.isRefused, detail: outcome.detail });
  if (outcome.isRefused) {
    fail(`${outcome.detail} The record is kept: ${recordPath(pid)}`, { record });
  }

  let isPortFreeNow = await isPortFree(record.port);
  for (let attempt = 1; attempt <= 10 && !isPortFreeNow; attempt += 1) {
    await sleep(pollMilliseconds);
    isPortFreeNow = await isPortFree(record.port);
  }

  log('snapshot_port_after_stop', { port: record.port, isFree: isPortFreeNow });
  if (!isPortFreeNow) {
    fail(`Port ${record.port} is still in use after the kill of pid ${pid}. Find its owner with: netstat -ano | findstr :${record.port}`, { record });
  }

  const junctionPath = join(record.codeFolder, 'node_modules');
  if (existsSync(junctionPath)) {
    unlinkSync(junctionPath);
  }

  log('snapshot_junction_removed', { junctionPath, meaning: 'the live node_modules is no longer reachable from the snapshot, so deleting the folder later cannot reach it' });

  if (isRemove) {
    rmSync(record.folder, { recursive: true, force: true });
    log('snapshot_folder_removed', { folder: record.folder });
  }

  unlinkSync(recordPath(pid));
  log('snapshot_stopped', { targetPid: pid, port: record.port, folder: record.folder, isFolderKept: !isRemove });
  console.log(JSON.stringify({ pid, port: record.port, isStopped: true, folder: record.folder, isFolderKept: !isRemove }));
}

const command = process.argv[2];
if (command === 'start') {
  await start();
} else if (command === 'agent') {
  await agent();
} else if (command === 'restart') {
  await restart();
} else if (command === 'stop') {
  await stop();
} else {
  console.error(usage);
  process.exit(2);
}
