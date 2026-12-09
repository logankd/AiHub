import { setTimeout as sleep } from 'node:timers/promises';

const pollMilliseconds = 15000;
const callTimeoutMilliseconds = 5000;
const maxFailedPolls = 3;
const noLiveGraceMilliseconds = 60_000;
const noLivePollLimit = 2;
const port = Number(process.env.AIHUB_PORT ?? 4317);
const story = process.argv[2];
const afterFlagIndex = process.argv.indexOf('--after');
const afterItemId = afterFlagIndex === -1 ? undefined : process.argv[afterFlagIndex + 1];

if (story === undefined || story.startsWith('--') || (afterFlagIndex !== -1 && afterItemId === undefined)) {
  console.error('Usage: node scripts/wait-inbox.ts <story> [--after <itemId>]');
  console.error('Exit 0: unread inbox items, printed as one JSON line. Exit 1: bad arguments. Exit 2: unknown story, or AiHub did not answer 3 polls in a row.');
  console.error(`Exit 3: no agent of the story is live (none registered and not yet linked, linked and running, or a running headless or visible run), seen by ${noLivePollLimit} polls in a row and not before ${noLiveGraceMilliseconds / 1000} s after the start; prints one JSON line {"exit":"no-live-agents",...}.`);
  process.exit(1);
}

const startedMilliseconds = performance.now();
let failedPolls = 0;
let isFirstPoll = true;
let noLivePolls = 0;
let lastLiveOutcome = '';
while (failedPolls < maxFailedPolls) {
  if (!isFirstPoll) {
    await sleep(pollMilliseconds);
  }

  isFirstPoll = false;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/stories/${encodeURIComponent(story)}/inbox`, { signal: AbortSignal.timeout(callTimeoutMilliseconds) });
    if (response.status === 404) {
      console.error(`AiHub has no story ${story} (HTTP 404). Check the story id.`);
      process.exit(2);
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const answerText = await response.text();
    let inbox: { items: { id: string }[] };
    try {
      inbox = JSON.parse(answerText);
    } catch {
      throw new Error(`the answer is not JSON (an old AiHub answers unknown /api paths with the page): ${answerText.slice(0, 60)}`);
    }

    failedPolls = 0;
    const afterIndex = afterItemId === undefined ? -1 : inbox.items.findIndex(item => item.id === afterItemId);
    const unreadItems = inbox.items.slice(afterIndex + 1);
    if (unreadItems.length > 0) {
      console.log(JSON.stringify({ items: unreadItems }));
      process.exit(0);
    }

    let liveAnswer: { isAnyLive?: unknown; liveIdentityCount?: number; runningRowCount?: number; identities?: { agentId: string; label: string; isLive: boolean; reason: string }[] } | undefined;
    let liveProblem = '';
    try {
      const liveResponse = await fetch(`http://127.0.0.1:${port}/api/stories/${encodeURIComponent(story)}/live-agents`, { signal: AbortSignal.timeout(callTimeoutMilliseconds) });
      const liveText = await liveResponse.text();
      if (!liveResponse.ok) {
        liveProblem = `live-agents answered HTTP ${liveResponse.status}`;
      } else {
        try {
          liveAnswer = JSON.parse(liveText);
        } catch {
          liveProblem = `live-agents did not answer JSON (an AiHub started before this route was added answers with the page): ${liveText.slice(0, 60)}`;
        }
      }
    } catch (liveError) {
      liveProblem = `live-agents call failed: ${liveError instanceof Error ? liveError.message : String(liveError)}`;
    }

    if (liveAnswer !== undefined && typeof liveAnswer.isAnyLive !== 'boolean') {
      liveProblem = 'live-agents answered JSON without a boolean isAnyLive';
      liveAnswer = undefined;
    }

    const elapsedSeconds = Math.round((performance.now() - startedMilliseconds) / 1000);
    if (liveAnswer === undefined) {
      noLivePolls = 0;
      if (lastLiveOutcome !== liveProblem) {
        console.error(`Live-agent check skipped at ${elapsedSeconds} s (${liveProblem}); the no-live-agents count is reset and the waiter keeps polling the inbox. Later identical skips are not printed.`);
      }

      lastLiveOutcome = liveProblem;
    } else if (liveAnswer.isAnyLive === true) {
      if (lastLiveOutcome !== 'live' || noLivePolls > 0) {
        console.error(`Live-agent check at ${elapsedSeconds} s: ${liveAnswer.liveIdentityCount} live identity(ies), ${liveAnswer.runningRowCount} running agent_status row(s); waiting on.`);
      }

      noLivePolls = 0;
      lastLiveOutcome = 'live';
    } else {
      noLivePolls += 1;
      lastLiveOutcome = 'none';
      const isGraceOver = performance.now() - startedMilliseconds >= noLiveGraceMilliseconds;
      const endedIdentities = (liveAnswer.identities ?? []).map(identity => ({ agentId: identity.agentId, label: identity.label, reason: identity.reason }));
      console.error(`Live-agent check at ${elapsedSeconds} s: no live agent (poll ${noLivePolls} of ${noLivePollLimit} in a row; grace of ${noLiveGraceMilliseconds / 1000} s ${isGraceOver ? 'over' : 'not over'}). Ended identities: ${JSON.stringify(endedIdentities)}`);
      if (isGraceOver && noLivePolls >= noLivePollLimit) {
        console.log(JSON.stringify({ exit: 'no-live-agents', story, checkedAt: new Date().toISOString(), waitedSeconds: elapsedSeconds, noLivePolls, identities: endedIdentities }));
        process.exit(3);
      }
    }
  } catch (error) {
    failedPolls += 1;
    console.error(`Poll ${failedPolls} of ${maxFailedPolls} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

console.error(`AiHub did not answer ${maxFailedPolls} polls in a row for story ${story}`);
process.exit(2);
