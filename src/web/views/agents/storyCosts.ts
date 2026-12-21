import { fetchJsonIfAvailable } from '../../shared/api.ts';

interface TodayCosts {
  runningStories: { id: string; costUsd: number | null }[];
}

const refreshIntervalMilliseconds = 30000;

let costs = new Map<string, number>();
let lastRequestAt = Number.NEGATIVE_INFINITY;
let inFlight: Promise<void> | undefined;

async function refreshCosts(): Promise<void> {
  const today = await fetchJsonIfAvailable<TodayCosts>('/api/today');
  if (today === undefined) {
    console.debug('AiHub story costs: /api/today unavailable, chips left out', { costCount: costs.size });
    return;
  }

  const fresh = new Map<string, number>();
  for (const story of today.runningStories) {
    if (typeof story.costUsd === 'number') {
      fresh.set(story.id, story.costUsd);
    }
  }

  costs = fresh;
  console.debug('AiHub story costs: refreshed', { costCount: fresh.size });
}

export function getStoryCostUsd(storyId: string): number | undefined {
  if (inFlight === undefined && Date.now() - lastRequestAt >= refreshIntervalMilliseconds) {
    lastRequestAt = Date.now();
    inFlight = refreshCosts().finally(() => {
      inFlight = undefined;
    });
  }

  return costs.get(storyId);
}
