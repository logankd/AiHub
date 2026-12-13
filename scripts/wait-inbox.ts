import { setTimeout as sleep } from 'node:timers/promises';

const waitSeconds = 60;
const callTimeoutMilliseconds = (waitSeconds + 10) * 1000;
const retryDelayMilliseconds = 15000;
const maxFailedPolls = 3;
const noLiveGraceMilliseconds = 60_000;
const noLivePollLimit = 2;
const port = Number(process.env.AIHUB_PORT ?? 4317);
const story = process.argv[2];
const afterFlagIndex = process.argv.indexOf('--after');
const afterItemId = afterFlagIndex === -1 ? undefined : process.argv[afterFlagIndex + 1];

if (story === undefined || story.startsWith('--') || (afterFlagIndex !== -1 && afterItemId === undefined)) {
  console.error('Usage: node scripts/wait-inbox.ts <story> [--after <itemId>]');
  console.error(`Each call long-polls the story inbox for up to ${waitSeconds} s and wakes as soon as an item arrives. Without --after, AiHub starts after the last item read_inbox returned (its server-side cursor).`);
  console.error('Exit 0: unread inbox items, printed as one JSON line. Exit 1: bad arguments. Exit 2: unknown story, or AiHub did not answer 3 calls in a row.');
  console.error(`Exit 3: no agent of the story is live (none registered and not yet linked, linked and running, or a running headless or visible run), seen by ${noLivePollLimit} answers in a row and not before ${noLiveGraceMilliseconds / 1000} s after the start; prints one JSON line {"exit":"no-live-agents",...}.`);
  process.exit(1);
}

interface InboxAnswer {
  items: { id: string }[];
  isAnyLive?: unknown;
  runningRowCount?: number;
  liveAgentId?: string | null;
  liveReason?: string | null;
  endedIdentities?: { agentId: string; label: string; reason: string }[];
  afterItemId?: string | null;
  afterSource?: string;
}

function buildInboxUrl(): string {
  const query = new URLSearchParams({ waitSeconds: String(waitSeconds) });
  if (afterItemId !== undefined) {
    query.set('after', afterItemId);
  }

  return `http://127.0.0.1:${port}/api/stories/${encodeURIComponent(story)}/inbox?${query}`;
}

async function callInbox(): Promise<InboxAnswer> {
  const response = await fetch(buildInboxUrl(), { signal: AbortSignal.timeout(callTimeoutMilliseconds) });
  if (response.status === 404) {
    console.error(`AiHub has no story ${story} (HTTP 404). Check the story id.`);
    process.exit(2);
  }

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const answerText = await response.text();
  try {
    return JSON.parse(answerText);
  } catch {
    throw new Error(`the answer is not JSON (an old AiHub answers unknown /api paths with the page): ${answerText.slice(0, 60)}`);
  }
}

const startedMilliseconds = performance.now();
let failedPolls = 0;
let isRetryDelayNeeded = false;
let isCursorPrinted = false;
let noLivePolls = 0;
let lastLiveOutcome = '';
while (failedPolls < maxFailedPolls) {
  if (isRetryDelayNeeded) {
    await sleep(retryDelayMilliseconds);
  }

  isRetryDelayNeeded = false;
  try {
    const inbox = await callInbox();
    failedPolls = 0;
    if (!isCursorPrinted) {
      console.error(`Inbox cursor: after ${inbox.afterItemId ?? 'nothing'} (source: ${inbox.afterSource ?? 'unknown'}).`);
      isCursorPrinted = true;
    }

    if (inbox.items.length > 0) {
      console.log(JSON.stringify({ items: inbox.items }));
      process.exit(0);
    }

    const elapsedSeconds = Math.round((performance.now() - startedMilliseconds) / 1000);
    if (typeof inbox.isAnyLive !== 'boolean') {
      const liveProblem = 'the inbox answer has no boolean isAnyLive (an AiHub started before the long-poll inbox answers at once)';
      noLivePolls = 0;
      isRetryDelayNeeded = true;
      if (lastLiveOutcome !== liveProblem) {
        console.error(`Live-agent check skipped at ${elapsedSeconds} s (${liveProblem}); the no-live-agents count is reset and the waiter calls again every ${retryDelayMilliseconds / 1000} s. Later identical skips are not printed.`);
      }

      lastLiveOutcome = liveProblem;
    } else if (inbox.isAnyLive) {
      if (lastLiveOutcome !== 'live' || noLivePolls > 0) {
        console.error(`Live-agent check at ${elapsedSeconds} s: live (${inbox.liveReason ?? 'no reason given'}${inbox.liveAgentId ? `, agent ${inbox.liveAgentId}` : ''}; ${inbox.runningRowCount} running agent_status row(s)); waiting on.`);
      }

      noLivePolls = 0;
      lastLiveOutcome = 'live';
    } else {
      noLivePolls += 1;
      lastLiveOutcome = 'none';
      const isGraceOver = performance.now() - startedMilliseconds >= noLiveGraceMilliseconds;
      const endedIdentities = inbox.endedIdentities ?? [];
      console.error(`Live-agent check at ${elapsedSeconds} s: no live agent (answer ${noLivePolls} of ${noLivePollLimit} in a row; grace of ${noLiveGraceMilliseconds / 1000} s ${isGraceOver ? 'over' : 'not over'}). Ended identities: ${JSON.stringify(endedIdentities)}`);
      if (isGraceOver && noLivePolls >= noLivePollLimit) {
        console.log(JSON.stringify({ exit: 'no-live-agents', story, checkedAt: new Date().toISOString(), waitedSeconds: elapsedSeconds, noLivePolls, identities: endedIdentities }));
        process.exit(3);
      }
    }
  } catch (error) {
    failedPolls += 1;
    isRetryDelayNeeded = true;
    console.error(`Call ${failedPolls} of ${maxFailedPolls} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

console.error(`AiHub did not answer ${maxFailedPolls} calls in a row for story ${story}`);
process.exit(2);
