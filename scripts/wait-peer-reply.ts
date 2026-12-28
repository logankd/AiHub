import { setTimeout as sleep } from 'node:timers/promises';
import { deadlockStatus, targetEndedStatus } from '../src/server/agentComms.ts';

const defaultWaitSeconds = 60;
const maxWaitSeconds = 60;
const defaultMaxPolls = 1;
const retryDelayMilliseconds = 1000;
const maxFailedPolls = 3;
const port = Number(process.env.AIHUB_PORT ?? 4317);
const tokenEnvName = 'RS_AGENT_TOKEN';
const sessionFlag = '--session';

interface WaitOutcomeRecord {
  waitId: string;
  from: string;
  to: string;
  topic: string;
  outcome: string;
  outcomeItemId?: string;
  cycle?: string[];
  reason?: string;
}

interface InboxPayload {
  items?: { id: string; kind?: string }[];
  waitOutcomes?: WaitOutcomeRecord[];
  afterItemId?: string | null;
}

interface CliOptions {
  mode: 'story' | 'session';
  target: string;
  afterItemId?: string;
  waitSeconds: number;
  maxPolls: number;
}

function printUsageAndExit(): never {
  console.error('Usage: node scripts/wait-peer-reply.ts <story> [--after <itemId>] [--wait-seconds <1..60>] [--max-polls <n>]');
  console.error('       node scripts/wait-peer-reply.ts --session <sessionId> [--after <itemId>] [--wait-seconds <1..60>] [--max-polls <n>]');
  console.error(`Story mode reads the bearer token from ${tokenEnvName} (never argv or query string).`);
  console.error('Exit 0: items arrived. Exit 1: usage error. Exit 2: auth/story/server error. Exit 3: timeout. Exit 4: deadlock. Exit 5: target_ended.');
  process.exit(1);
}

function readFlagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }

  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) {
    printUsageAndExit();
  }

  return value;
}

function parsePositiveInteger(raw: string | undefined, fallback: number): number {
  if (raw === undefined) {
    return fallback;
  }

  if (!/^\d{1,6}$/.test(raw) || Number(raw) < 1) {
    printUsageAndExit();
  }

  return Number(raw);
}

function parseArgs(args: string[]): CliOptions {
  const sessionFlagIndex = args.indexOf(sessionFlag);
  const afterItemId = readFlagValue(args, '--after');
  const rawWaitSeconds = readFlagValue(args, '--wait-seconds');
  const rawMaxPolls = readFlagValue(args, '--max-polls');
  const waitSeconds = Math.min(parsePositiveInteger(rawWaitSeconds, defaultWaitSeconds), maxWaitSeconds);
  const maxPolls = parsePositiveInteger(rawMaxPolls, defaultMaxPolls);

  if (sessionFlagIndex !== -1) {
    const sessionId = readFlagValue(args, sessionFlag);
    if (sessionId === undefined) {
      printUsageAndExit();
    }

    return { mode: 'session', target: sessionId, afterItemId, waitSeconds, maxPolls };
  }

  const story = args[0];
  if (story === undefined || story.startsWith('--')) {
    printUsageAndExit();
  }

  return { mode: 'story', target: story, afterItemId, waitSeconds, maxPolls };
}

function buildUrl(options: CliOptions): string {
  const query = new URLSearchParams({ waitSeconds: String(options.waitSeconds) });
  if (options.afterItemId !== undefined) {
    query.set('after', options.afterItemId);
  }

  if (options.mode === 'session') {
    return `http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(options.target)}/inbox?${query}`;
  }

  return `http://127.0.0.1:${port}/api/stories/${encodeURIComponent(options.target)}/agent-inbox?${query}`;
}

async function fetchInbox(url: string, options: CliOptions, agentToken: string | undefined): Promise<InboxPayload> {
  const headers: Record<string, string> = {};
  if (options.mode === 'story' && agentToken !== undefined) {
    headers.Authorization = `Bearer ${agentToken}`;
  }

  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout((options.waitSeconds + 10) * 1000),
  });

  if (response.status === 400 || response.status === 401 || response.status === 403 || response.status === 404 || response.status === 429) {
    console.error(`Agent inbox refused with HTTP ${response.status} for ${options.mode} "${options.target}".`);
    process.exit(2);
  }

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const answerText = await response.text();
  try {
    return JSON.parse(answerText) as InboxPayload;
  } catch {
    throw new Error(`non-JSON response: ${answerText.slice(0, 60)}`);
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const agentToken = process.env[tokenEnvName];
  if (options.mode === 'story' && (agentToken === undefined || agentToken.trim() === '')) {
    console.error(`Missing ${tokenEnvName} environment variable.`);
    process.exit(1);
  }

  const url = buildUrl(options);
  let failedPolls = 0;
  let completedPolls = 0;
  while (completedPolls < options.maxPolls && failedPolls < maxFailedPolls) {
    try {
      const payload = await fetchInbox(url, options, agentToken?.trim());
      failedPolls = 0;
      completedPolls += 1;

      const waitOutcomes = payload.waitOutcomes ?? [];
      const deadlockOutcomes = waitOutcomes.filter(outcome => outcome.outcome === deadlockStatus);
      if (deadlockOutcomes.length > 0) {
        console.log(JSON.stringify({ exit: deadlockStatus, waitOutcomes: deadlockOutcomes }));
        process.exit(4);
      }

      const targetEndedOutcomes = waitOutcomes.filter(outcome => outcome.outcome === targetEndedStatus);
      if (targetEndedOutcomes.length > 0) {
        console.log(JSON.stringify({ exit: targetEndedStatus, waitOutcomes: targetEndedOutcomes }));
        process.exit(5);
      }

      const items = payload.items ?? [];
      if (items.length > 0) {
        console.log(JSON.stringify({ exit: 'items', items }));
        process.exit(0);
      }
    } catch (error) {
      failedPolls += 1;
      console.error(`Poll failure ${failedPolls} of ${maxFailedPolls}: ${error instanceof Error ? error.message : String(error)}`);
      if (failedPolls < maxFailedPolls) {
        await sleep(retryDelayMilliseconds);
      }
    }
  }

  if (failedPolls >= maxFailedPolls) {
    console.error(`AiHub failed ${maxFailedPolls} calls in a row for ${options.mode} "${options.target}".`);
    process.exit(2);
  }

  console.log(JSON.stringify({ exit: 'timeout', mode: options.mode, target: options.target }));
  process.exit(3);
}

void main();
