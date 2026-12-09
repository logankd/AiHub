import { setTimeout as sleep } from 'node:timers/promises';

const pollMilliseconds = 15000;
const callTimeoutMilliseconds = 5000;
const maxFailedPolls = 3;
const port = Number(process.env.AIHUB_PORT ?? 4317);
const agentId = process.argv[2];

if (agentId === undefined) {
  console.error('Usage: node scripts/wait-agent.ts <agentId>');
  process.exit(1);
}

let failedPolls = 0;
while (failedPolls < maxFailedPolls) {
  await sleep(pollMilliseconds);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/agents/${encodeURIComponent(agentId)}`, { signal: AbortSignal.timeout(callTimeoutMilliseconds) });
    if (response.status === 404) {
      console.error(`AiHub has no agent ${agentId} in its registry (HTTP 404). Check the agent id.`);
      process.exit(2);
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const status = await response.json();
    failedPolls = 0;
    if (status.isFinal) {
      console.log(JSON.stringify(status));
      process.exit(0);
    }
  } catch (error) {
    failedPolls += 1;
    console.error(`Poll ${failedPolls} of ${maxFailedPolls} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

console.error(`AiHub did not answer ${maxFailedPolls} polls in a row for agent ${agentId}`);
process.exit(2);
