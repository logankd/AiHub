import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isProcessId, isProcessStartTime } from './agentProfiles.ts';
import * as diagnostics from './diagnostics.ts';

export interface KillOutcome {
  isKilled: boolean;
  isRefused: boolean;
  detail: string;
}

export type ProcessProbe = { status: 'running'; startTime: string } | { status: 'gone' } | { status: 'unknown'; reason: string };
export type ProcessLiveness = 'alive' | 'gone' | 'unknown';

const execFileAsync = promisify(execFile);
const goneMarker = 'AIHUB_PROCESS_GONE';
const unknownMarker = 'AIHUB_PROCESS_UNKNOWN';
const shellArgs = ['-NoProfile', '-NonInteractive', '-Command'];

// pwsh (PowerShell 7) is preferred. Windows PowerShell 5.1 ships with every Windows, so it is the fallback when
// pwsh is not installed; without it, every probe was 'unknown' and every kill was refused for good.
const shellCandidates = ['pwsh', 'powershell.exe'];
let workingShell: string | undefined;

let probeWindowStartedAt = Date.now();
let probeCount = 0;
let probeTotalMilliseconds = 0;
let probeMaxMilliseconds = 0;
let probeMaxPidCount = 0;
let probeFailedCount = 0;
let probeShell: string | undefined;
let probedPidCount = 0;
let livenessCheckCount = 0;
let livenessGoneCount = 0;
let livenessUnknownCount = 0;

function startTimeUnknownKey(pid: number): string {
  return `process_start_time_unknown:${pid}`;
}

function startProbeWindowIfEmpty(): void {
  if (probeCount === 0 && livenessCheckCount === 0) {
    probeWindowStartedAt = Date.now();
  }
}

function recordBatchProbe(milliseconds: number, pidCount: number, shell: string | undefined, isFailed: boolean): void {
  startProbeWindowIfEmpty();
  probeCount += 1;
  probedPidCount += pidCount;
  probeTotalMilliseconds += milliseconds;
  probeMaxMilliseconds = Math.max(probeMaxMilliseconds, milliseconds);
  probeMaxPidCount = Math.max(probeMaxPidCount, pidCount);
  probeShell = shell ?? probeShell;
  if (isFailed) {
    probeFailedCount += 1;
  }

  flushProbeSummary();
}

function flushProbeSummary(): void {
  if (Date.now() - probeWindowStartedAt < diagnostics.summaryWindowMilliseconds()) {
    return;
  }

  diagnostics.detail('process_batch_probe_summary', {
    windowSeconds: Math.round((Date.now() - probeWindowStartedAt) / 1000),
    configuredWindowMilliseconds: diagnostics.summaryWindowMilliseconds(),
    probeCount,
    probedPidCount,
    maxMilliseconds: Math.round(probeMaxMilliseconds),
    averageMilliseconds: probeCount === 0 ? 0 : Math.round(probeTotalMilliseconds / probeCount),
    maxPidCount: probeMaxPidCount,
    shell: probeShell,
    failedCount: probeFailedCount,
    livenessCheckCount,
    livenessGoneCount,
    livenessUnknownCount,
    meaning: 'probedPidCount pids had their start time read through PowerShell; livenessCheckCount pids were only checked with kill(0) because their start time was confirmed less than a minute ago',
  });
  probeWindowStartedAt = Date.now();
  probeCount = 0;
  probedPidCount = 0;
  probeTotalMilliseconds = 0;
  probeMaxMilliseconds = 0;
  probeMaxPidCount = 0;
  probeFailedCount = 0;
  livenessCheckCount = 0;
  livenessGoneCount = 0;
  livenessUnknownCount = 0;
}

export function readProcessLiveness(pid: number): ProcessLiveness {
  if (!isProcessId(pid)) {
    throw new Error(`pid ${String(pid)} must be a positive integer.`);
  }

  startProbeWindowIfEmpty();
  livenessCheckCount += 1;
  let liveness: ProcessLiveness = 'alive';
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') {
      liveness = 'gone';
      livenessGoneCount += 1;
      diagnostics.detail('process_gone', { targetPid: pid, method: 'kill(0)', code });
    } else {
      liveness = 'unknown';
      livenessUnknownCount += 1;
      diagnostics.detail('process_liveness_unknown', { targetPid: pid, method: 'kill(0)', code, reason: String(error), meaning: 'kill(0) could not tell whether the process runs, so the caller reads its start time through PowerShell instead' });
    }
  }

  flushProbeSummary();
  return liveness;
}

async function runPowerShell(script: string): Promise<{ stdout: string; shell: string }> {
  const candidates = workingShell === undefined ? shellCandidates : [workingShell];
  let lastError: unknown;
  for (const shell of candidates) {
    try {
      const { stdout } = await execFileAsync(shell, [...shellArgs, script]);
      if (workingShell !== shell) {
        workingShell = shell;
        diagnostics.log('process_shell_chosen', { shell, triedShells: candidates, meaning: 'process probes use this shell from now on' });
      }

      return { stdout, shell };
    } catch (error) {
      lastError = error;
      const isMissing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      if (!isMissing) {
        throw error;
      }

      diagnostics.warn('process_shell_missing', { shell, reason: String(error), action: shell === candidates.at(-1) ? 'no shell is left to try, so the probe is unknown' : 'trying the next shell' });
    }
  }

  throw lastError;
}

function startTimeExpression(pidVariable: string): string {
  return `$process = Get-Process -Id ${pidVariable} -ErrorAction SilentlyContinue; if ($null -eq $process) { '${goneMarker}' } else { try { $process.StartTime.ToUniversalTime().ToString('o') } catch { '${unknownMarker}' } }`;
}

// Both start times come from the same Get-Process read, so they normally match exactly. The tolerance only
// covers a rounding difference between two reads; a reused pid would have to start within it to pass.
export const startTimeToleranceMilliseconds = 1000;

export function isSameStartTime(currentStartTime: string, recordedStartTime: string): boolean {
  return Math.abs(Date.parse(currentStartTime) - Date.parse(recordedStartTime)) <= startTimeToleranceMilliseconds;
}

export async function readProcessStartTime(pid: number): Promise<ProcessProbe> {
  if (!isProcessId(pid)) {
    throw new Error(`pid ${String(pid)} must be a positive integer.`);
  }

  let stdout: string;
  let shell: string;
  try {
    ({ stdout, shell } = await runPowerShell(startTimeExpression(String(pid))));
  } catch (error) {
    diagnostics.warnRepeating(startTimeUnknownKey(pid), 'process_start_time_unknown', { targetPid: pid, reason: String(error), meaning: 'PowerShell failed or could not read the start time; this is not the same as the process being gone, so callers keep the record running' });
    return { status: 'unknown', reason: String(error) };
  }

  return parseProbeAnswer(pid, stdout.trim(), shell);
}

function parseProbeAnswer(pid: number, answer: string, shell: string): ProcessProbe {
  const shownAnswer = answer.slice(0, 100);
  if (answer === goneMarker || isProcessStartTime(answer)) {
    diagnostics.clearRepeating(startTimeUnknownKey(pid));
  }

  if (answer === goneMarker) {
    diagnostics.detail('process_gone', { targetPid: pid, shell });
    return { status: 'gone' };
  }

  if (!isProcessStartTime(answer)) {
    diagnostics.warnRepeating(startTimeUnknownKey(pid), 'process_start_time_unknown', { targetPid: pid, shell, reason: `${shell} printed "${shownAnswer}", which is neither the gone marker nor an ISO UTC time`, meaning: 'callers keep the record running' });
    return { status: 'unknown', reason: `unexpected ${shell} output "${shownAnswer}"` };
  }

  return { status: 'running', startTime: answer };
}

// One PowerShell spawn for every pid of a reconcile tick, instead of one per running agent. Each output line is
// "<pid> <answer>"; a pid missing from the output is 'unknown', so its record is left running for the next tick.
export async function readProcessStartTimes(pids: number[]): Promise<Map<number, ProcessProbe>> {
  const probes = new Map<number, ProcessProbe>();
  const uniquePids = [...new Set(pids)];
  if (uniquePids.length === 0) {
    return probes;
  }

  for (const pid of uniquePids) {
    if (!isProcessId(pid)) {
      throw new Error(`pid ${String(pid)} must be a positive integer.`);
    }
  }

  const startedMilliseconds = performance.now();
  const script = `foreach ($targetPid in @(${uniquePids.join(',')})) { $answer = & { ${startTimeExpression('$targetPid')} }; [string]$targetPid + ' ' + $answer }`;
  let stdout: string;
  let shell: string;
  try {
    ({ stdout, shell } = await runPowerShell(script));
  } catch (error) {
    diagnostics.warnRepeating('process_batch_probe_failed', 'process_batch_probe_failed', { pids: uniquePids, reason: String(error), meaning: 'every pid of this tick is unknown; the records are left running and checked again on the next tick' });
    for (const pid of uniquePids) {
      probes.set(pid, { status: 'unknown', reason: String(error) });
    }

    recordBatchProbe(performance.now() - startedMilliseconds, uniquePids.length, undefined, true);
    return probes;
  }

  diagnostics.clearRepeating('process_batch_probe_failed');
  for (const line of stdout.split('\n')) {
    const match = /^(\d+) (\S+)$/.exec(line.trim());
    if (match === null) {
      continue;
    }

    const pid = Number(match[1]);
    if (uniquePids.includes(pid)) {
      probes.set(pid, parseProbeAnswer(pid, match[2], shell));
    }
  }

  const missingPids = uniquePids.filter(pid => !probes.has(pid));
  for (const pid of missingPids) {
    probes.set(pid, { status: 'unknown', reason: `${shell} printed no line for pid ${pid}` });
  }

  recordBatchProbe(performance.now() - startedMilliseconds, uniquePids.length, shell, false);
  return probes;
}

export async function killTree(pid: number, recordedStartTime: string | undefined): Promise<KillOutcome> {
  if (!isProcessId(pid)) {
    throw new Error(`Refusing to kill: pid ${String(pid)} is not a positive integer.`);
  }

  if (!isProcessStartTime(recordedStartTime)) {
    const outcome = { isKilled: false, isRefused: true, detail: `Refused: no valid recorded start time for pid ${pid}, so the process cannot be told apart from a reused pid.` };
    diagnostics.warn('process_kill_refused', { targetPid: pid, recordedStartTime: String(recordedStartTime), detail: outcome.detail });
    return outcome;
  }

  const probe = await readProcessStartTime(pid);
  if (probe.status === 'gone') {
    diagnostics.log('process_kill_not_needed', { targetPid: pid, recordedStartTime, detail: 'the process is already gone' });
    return { isKilled: false, isRefused: false, detail: `Nothing to kill: pid ${pid} is not running.` };
  }

  if (probe.status === 'unknown') {
    const outcome = { isKilled: false, isRefused: true, detail: `Refused: the start time of pid ${pid} could not be read (${probe.reason}).` };
    diagnostics.warn('process_kill_refused', { targetPid: pid, recordedStartTime, probeStatus: probe.status, detail: outcome.detail });
    return outcome;
  }

  if (!isSameStartTime(probe.startTime, recordedStartTime)) {
    const outcome = { isKilled: false, isRefused: true, detail: `Refused: pid ${pid} has start time ${probe.startTime}, recorded ${recordedStartTime}.` };
    diagnostics.warn('process_kill_refused', { targetPid: pid, recordedStartTime, currentStartTime: probe.startTime, startTimeToleranceMilliseconds, detail: outcome.detail });
    return outcome;
  }

  try {
    const { stdout } = await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F']);
    diagnostics.log('process_killed', { targetPid: pid, startTime: recordedStartTime, taskkillOutput: stdout.trim() });
    return { isKilled: true, isRefused: false, detail: `Killed the process tree of pid ${pid} (start time ${recordedStartTime}).` };
  } catch (error) {
    const outcome = { isKilled: false, isRefused: true, detail: `taskkill failed for pid ${pid}: ${String(error)}` };
    diagnostics.warn('process_kill_refused', { targetPid: pid, recordedStartTime, detail: outcome.detail, reason: 'taskkill exited with an error, so the process may still be running' });
    return outcome;
  }
}
