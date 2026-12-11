import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { killTree, readProcessStartTime } from '../src/server/processes.ts';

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
}

const usage = 'Usage: node scripts/snapshot.ts start [--source <folder>] [--port <n>] [--story <id>] [--synthetic-home] [--no-diagnostics] [--summary-window-ms <n>] [--log-dir <path>] [--web dev|dist] | stop <pid> [--remove]';
const livePort = 4317;
const firstSnapshotPort = 4318;
const lastSnapshotPort = 4399;
const defaultStory = 'zz-snapshot-check';
const syntheticSessionId = '11111111-2222-4333-8444-555555555555';
const syntheticSessionPid = 4;
const storyIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const skippedTopLevelEntries = ['node_modules', '.git', 'data', 'logs', 'dist'];
const startTimeoutMilliseconds = 60000;
const pollMilliseconds = 500;
const callTimeoutMilliseconds = 3000;
const outputTailCharacters = 3000;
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

async function start(): Promise<void> {
  const sourceFolder = realpathSync(resolve(readOption('--source') ?? aiHubFolder));
  const story = readOption('--story') ?? defaultStory;
  const isSyntheticHome = process.argv.includes('--synthetic-home');
  const isDiagnosticsEnabled = !process.argv.includes('--no-diagnostics');
  const summaryWindowText = readOption('--summary-window-ms');
  const logDirText = readOption('--log-dir');
  const webMode = readOption('--web') ?? 'dev';
  log('snapshot_start_requested', { argv: process.argv.slice(2), sourceFolder, story, isSyntheticHome, isDiagnosticsEnabled, summaryWindowText: summaryWindowText ?? null, logDirText: logDirText ?? null, webMode });

  if (webMode !== 'dev' && webMode !== 'dist') {
    fail(`--web ${webMode} is not dev or dist. ${usage}`);
  }

  if (!storyIdPattern.test(story)) {
    fail(`--story "${story}" is not a story id (lower-case letters, digits and dashes, starting with a letter or digit, at most 64 characters).`);
  }

  if (!existsSync(join(sourceFolder, 'src', 'server', 'main.ts'))) {
    fail(`${sourceFolder} has no src/server/main.ts, so it is not an AiHub copy.`, { sourceFolder });
  }

  const realNodeModulesFolder = realpathSync(join(sourceFolder, 'node_modules'));
  const tsxCliPath = join(realNodeModulesFolder, 'tsx', 'dist', 'cli.mjs');
  if (!existsSync(tsxCliPath)) {
    fail(`${tsxCliPath} is missing; run npm install in the AiHub repo first.`, { realNodeModulesFolder });
  }

  const port = await choosePort(readOption('--port'));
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
      const isTopLevel = resolve(sourcePath, '..') === sourceFolder;
      if (isTopLevel && skippedTopLevelEntries.includes(basename(sourcePath))) {
        return false;
      }

      if (isTopLevel) {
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

  writeFileSync(configPath, JSON.stringify({ storyRoots: [storyRoot], prices: {} }, null, 2));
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

  const childEnv: NodeJS.ProcessEnv = { ...process.env, AIHUB_PORT: String(port), AIHUB_CONFIG: configPath, AIHUB_WEB: webMode };
  if (isDiagnosticsEnabled) {
    childEnv.AIHUB_DIAGNOSTICS = '1';
  } else {
    delete childEnv.AIHUB_DIAGNOSTICS;
  }

  delete childEnv.AIHUB_AGENT_TOKEN;
  if (logDirText !== undefined) {
    childEnv.AIHUB_LOG_DIR = resolve(logDirText);
  }

  log('snapshot_log_dir_set', {
    value: childEnv.AIHUB_LOG_DIR ?? null,
    inheritedValue: inheritedLogFolder ?? null,
    source: logDirText === undefined ? 'unset, so the server writes to logs in the copy\'s folder' : '--log-dir, resolved against the current folder',
    serverLogFolder: childEnv.AIHUB_LOG_DIR || join(codeFolder, 'logs'),
    meaning: 'the inherited AIHUB_LOG_DIR was removed from this script\'s own environment at load, before its first diagnostics write, and is never passed to the snapshot server',
  });
  const inheritedSummaryWindow = childEnv.AIHUB_SUMMARY_WINDOW_MS;
  if (summaryWindowText === undefined) {
    delete childEnv.AIHUB_SUMMARY_WINDOW_MS;
  } else {
    childEnv.AIHUB_SUMMARY_WINDOW_MS = summaryWindowText;
  }

  log('snapshot_summary_window_set', {
    value: childEnv.AIHUB_SUMMARY_WINDOW_MS ?? null,
    inheritedValue: inheritedSummaryWindow ?? null,
    source: summaryWindowText === undefined ? 'unset, so the server uses its default of 60000 ms' : '--summary-window-ms',
    meaning: 'the snapshot server validates the value and logs summary_window_ignored at start if it is not a whole number of at least 1000',
  });
  if (homeFolder !== null) {
    childEnv.HOME = homeFolder;
    childEnv.USERPROFILE = homeFolder;
  }

  const outputDescriptor = openSync(serverOutputPath, 'a');
  const child = spawn(process.execPath, [tsxCliPath, join('src', 'server', 'main.ts')], {
    cwd: codeFolder,
    env: childEnv,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', outputDescriptor, outputDescriptor],
  });
  closeSync(outputDescriptor);
  const pid = child.pid;
  if (pid === undefined) {
    fail('The snapshot process did not start (no pid).', { codeFolder, serverOutputPath });
  }

  let exitCode: number | null = null;
  let hasExited = false;
  child.on('exit', code => {
    hasExited = true;
    exitCode = code;
  });
  child.unref();

  const probe = await readProcessStartTime(pid);
  if (probe.status !== 'running') {
    fail(`The snapshot process ${pid} is ${probe.status} right after the start.`, { probe, serverOutputTail: readOutputTail(serverOutputPath) });
  }

  log('snapshot_process_started', { webMode, targetPid: pid, startTime: probe.startTime, command: [process.execPath, tsxCliPath, 'src/server/main.ts'], cwd: codeFolder, env: { AIHUB_PORT: String(port), AIHUB_CONFIG: configPath, AIHUB_WEB: webMode, AIHUB_DIAGNOSTICS: childEnv.AIHUB_DIAGNOSTICS, AIHUB_LOG_DIR: childEnv.AIHUB_LOG_DIR, AIHUB_SUMMARY_WINDOW_MS: childEnv.AIHUB_SUMMARY_WINDOW_MS, HOME: childEnv.HOME, USERPROFILE: childEnv.USERPROFILE }, serverOutputPath });

  const record: SnapshotRecord = {
    pid,
    startTime: probe.startTime,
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
  };
  writeFileSync(recordPath(pid), JSON.stringify(record, null, 2));
  writeFileSync(join(folder, 'snapshot.json'), JSON.stringify(record, null, 2));
  log('snapshot_record_written', { recordPath: recordPath(pid), folderRecordPath: join(folder, 'snapshot.json') });

  const startedMilliseconds = performance.now();
  let lastError = '';
  let status: { port?: number } | undefined;
  while (performance.now() - startedMilliseconds < startTimeoutMilliseconds) {
    if (hasExited) {
      fail(`The snapshot process ${pid} exited with code ${String(exitCode)} before it answered.`, { serverOutputTail: readOutputTail(serverOutputPath) });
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
    await killStarted(pid, probe.startTime, 'no answer on /api/status in time');
    fail(`The snapshot did not answer on port ${port} within ${startTimeoutMilliseconds} ms (last error: ${lastError}); its tree was killed.`, { serverOutputTail: readOutputTail(serverOutputPath) });
  }

  if (status.port !== port) {
    await killStarted(pid, probe.startTime, 'another server answered on the port');
    fail(`Port ${port} answered with port ${String(status.port)} in /api/status, so it is not this snapshot; its tree was killed.`, { status });
  }

  const servedStories = await fetchJson(port, '/api/stories') as { id: string; root: string }[];
  const servedStoryIds = servedStories.map(servedStory => servedStory.id);
  log('snapshot_answered', { port, waitedMilliseconds, status, servedStoryIds, servedRoots: [...new Set(servedStories.map(servedStory => servedStory.root))] });
  if (servedStories.length !== 1 || servedStoryIds[0] !== story) {
    await killStarted(pid, probe.startTime, 'served stories other than the synthetic one');
    fail(`The snapshot served ${JSON.stringify(servedStoryIds)} instead of only "${story}" (a bad config makes AiHub fall back to the real story roots); its tree was killed. Read the server-<UTC day>.log files in ${record.serverLogFolder} for config_read.`, { servedStoryIds });
  }

  console.log(JSON.stringify(record));
}

async function stop(): Promise<void> {
  const pidText = process.argv[3];
  const isRemove = process.argv.includes('--remove');
  if (pidText === undefined || !/^\d+$/.test(pidText)) {
    fail(usage);
  }

  const pid = Number(pidText);
  log('snapshot_stop_requested', { targetPid: pid, isRemove });
  if (!existsSync(recordPath(pid))) {
    fail(`Refused: pid ${pid} has no record in ${snapshotsFolder}, so this script did not start it. Kill nothing else with this script.`, { recordPath: recordPath(pid) });
  }

  const record = JSON.parse(readFileSync(recordPath(pid), 'utf8')) as SnapshotRecord;
  if (record.port === livePort) {
    fail(`Refused: the record of pid ${pid} names port ${livePort}, the live AiHub.`, { record });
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
} else if (command === 'stop') {
  await stop();
} else {
  console.error(usage);
  process.exit(2);
}
