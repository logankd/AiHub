import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Usage: node scripts/aihub-watchdog.ts [--minutes <n>] [--once]
//   Every n minutes (default 5) runs scripts/check-aihub.ts. When the result is "hung" twice in a row and AiHub had live
//   hosted chats or running agents when it last answered, runs "scripts/aihub.ps1 restart -NoBrowser" and logs it.
//   "down", "foreign" and "error" results are never acted on. Everything goes to logs/watchdog.log.
const usage = 'Usage: node scripts/aihub-watchdog.ts [--minutes <n>] [--once]';
const scriptsFolder = dirname(fileURLToPath(import.meta.url));
const repoFolder = dirname(scriptsFolder);
const logPath = join(repoFolder, 'logs', 'watchdog.log');
const port = process.env.AIHUB_PORT ?? '4317';
const baseUrl = `http://127.0.0.1:${port}`;
const requestTimeoutMilliseconds = 5000;
const hungLimit = 2;
const argumentList = process.argv.slice(2);
const isOnce = argumentList.includes('--once');
const minutesIndex = argumentList.indexOf('--minutes');
const minutes = minutesIndex === -1 ? 5 : Number(argumentList[minutesIndex + 1]);
if (!Number.isFinite(minutes) || minutes <= 0) {
  console.error(usage);
  process.exit(2);
}

interface LiveCounts {
  liveHostedChats: number;
  runningAgents: number;
  headlessRuns: number;
  readAt: string;
}

let lastLiveCounts: LiveCounts | undefined;
let hungInARow = 0;

function writeLog(message: string): void {
  const line = `${new Date().toISOString()} [pid ${process.pid}] ${message}`;
  console.log(line);
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(logPath, `${line}\n`);
}

function runCommand(file: string, args: string[]): Promise<{ exitCode: number | null; output: string }> {
  return new Promise(resolve => {
    const child = spawn(file, args, { cwd: repoFolder, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.on('data', chunk => {
      output += String(chunk);
    });
    child.stderr.on('data', chunk => {
      output += String(chunk);
    });
    child.on('error', error => resolve({ exitCode: null, output: `${output}spawn failed: ${String(error)}` }));
    child.on('close', exitCode => resolve({ exitCode, output }));
  });
}

async function readLiveCounts(): Promise<LiveCounts> {
  const hostedResponse = await fetch(`${baseUrl}/api/hosted-chats`, { signal: AbortSignal.timeout(requestTimeoutMilliseconds) });
  const hostedChats = ((await hostedResponse.json()) as { chats: { state: string; runningAgents?: unknown[] }[] }).chats;
  const headlessResponse = await fetch(`${baseUrl}/api/headless/running`, { signal: AbortSignal.timeout(requestTimeoutMilliseconds) });
  const headless = (await headlessResponse.json()) as { count: number };
  return {
    liveHostedChats: hostedChats.filter(chat => chat.state === 'live').length,
    runningAgents: hostedChats.reduce((total, chat) => total + (chat.runningAgents?.length ?? 0), 0),
    headlessRuns: headless.count,
    readAt: new Date().toISOString(),
  };
}

async function runCheck(): Promise<void> {
  const check = await runCommand(process.execPath, [join(scriptsFolder, 'check-aihub.ts'), port]);
  const result = check.output.trim();
  const word = result.split(/\s+/)[0];
  writeLog(`check: result "${result}", exit code ${check.exitCode}, consecutive hung before this check ${hungInARow}`);
  if (word === 'up') {
    hungInARow = 0;
    try {
      lastLiveCounts = await readLiveCounts();
      writeLog(`live counts while up: ${JSON.stringify(lastLiveCounts)}`);
    } catch (error) {
      writeLog(`live counts could not be read while up (${String(error)}); the previous counts stay: ${JSON.stringify(lastLiveCounts)}`);
    }

    return;
  }

  if (word !== 'hung') {
    hungInARow = 0;
    writeLog(`no action: "${result}" is not "hung"; the watchdog never acts on down, foreign or error results (a down AiHub may have been stopped on purpose)`);
    return;
  }

  hungInARow += 1;
  if (hungInARow < hungLimit) {
    writeLog(`hung ${hungInARow} of ${hungLimit}; checking again in ${minutes} min before acting`);
    return;
  }

  const hasLiveWork = lastLiveCounts === undefined || lastLiveCounts.liveHostedChats > 0 || lastLiveCounts.runningAgents > 0 || lastLiveCounts.headlessRuns > 0;
  if (!hasLiveWork) {
    writeLog(`hung ${hungInARow} times in a row but the last live counts showed no chats or agents (${JSON.stringify(lastLiveCounts)}); no restart`);
    return;
  }

  writeLog(`hung ${hungInARow} times in a row; last live counts ${lastLiveCounts === undefined ? 'never read (watchdog started while AiHub was hung), treated as live work' : JSON.stringify(lastLiveCounts)}; running aihub.ps1 restart -NoBrowser`);
  const restart = await runCommand('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(scriptsFolder, 'aihub.ps1'), 'restart', '-NoBrowser']);
  writeLog(`restart finished with exit code ${restart.exitCode}. Output:\n${restart.output}`);
  hungInARow = 0;
  const after = await runCommand(process.execPath, [join(scriptsFolder, 'check-aihub.ts'), port]);
  writeLog(`check after the restart: "${after.output.trim()}", exit code ${after.exitCode}`);
}

writeLog(`watchdog started: port ${port}, every ${minutes} min, once ${isOnce}, restart after ${hungLimit} hung results in a row, log ${logPath}`);
for (;;) {
  try {
    await runCheck();
  } catch (error) {
    writeLog(`check failed unexpectedly: ${String(error)}${error instanceof Error ? ` ${error.stack}` : ''}`);
  }

  if (isOnce) {
    break;
  }

  await new Promise(resolve => setTimeout(resolve, minutes * 60_000));
}
