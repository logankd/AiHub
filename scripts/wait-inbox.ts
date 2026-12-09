import { setTimeout as sleep } from 'node:timers/promises';

const pollMilliseconds = 15000;
const callTimeoutMilliseconds = 5000;
const maxFailedPolls = 3;
const port = Number(process.env.AIHUB_PORT ?? 4317);
const story = process.argv[2];
const afterFlagIndex = process.argv.indexOf('--after');
const afterItemId = afterFlagIndex === -1 ? undefined : process.argv[afterFlagIndex + 1];

if (story === undefined || story.startsWith('--') || (afterFlagIndex !== -1 && afterItemId === undefined)) {
  console.error('Usage: node scripts/wait-inbox.ts <story> [--after <itemId>]');
  process.exit(1);
}

let failedPolls = 0;
let isFirstPoll = true;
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
  } catch (error) {
    failedPolls += 1;
    console.error(`Poll ${failedPolls} of ${maxFailedPolls} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

console.error(`AiHub did not answer ${maxFailedPolls} polls in a row for story ${story}`);
process.exit(2);
