import type { HubRunRow } from '../../server/hubStore.ts';

const agoIntervalMilliseconds = 30000;
const millisecondsPerSecond = 1000;
const secondsPerMinute = 60;
const minutesPerHour = 60;
const goodRunStatuses = ['success', 'partial'];
const toleratedFailures = ['truncated', 'follow_up_failed'];

function hasGoodSource(run: HubRunRow, sources: string[]): boolean {
  return run.sources.some(source => sources.includes(source) && !(run.error ?? []).some(sourceFailure => sourceFailure.source === source && !toleratedFailures.includes(sourceFailure.failure)));
}

export function findLastRefreshedAt(runs: HubRunRow[], sources: string[]): string | undefined {
  const endedAtTimes = runs
    .filter((run): run is HubRunRow & { endedAt: string } => run.endedAt !== null && goodRunStatuses.includes(run.status) && hasGoodSource(run, sources))
    .map(run => run.endedAt);
  return endedAtTimes.sort((leftTime, rightTime) => rightTime.localeCompare(leftTime))[0];
}

export function formatRefreshedAgo(endedAt: string | undefined, now: number): string {
  if (endedAt === undefined) {
    return 'not refreshed yet';
  }

  const totalSeconds = Math.max(0, Math.floor((now - new Date(endedAt).getTime()) / millisecondsPerSecond));
  if (totalSeconds < secondsPerMinute) {
    return `refreshed ${totalSeconds} s ago`;
  }

  const totalMinutes = Math.floor(totalSeconds / secondsPerMinute);
  if (totalMinutes < minutesPerHour) {
    return `refreshed ${totalMinutes} min ago`;
  }

  return `refreshed ${Math.floor(totalMinutes / minutesPerHour)} h ago`;
}

export function startAgoText(element: HTMLElement, readEndedAt: () => string | undefined): () => void {
  function renderText(): void {
    element.textContent = formatRefreshedAgo(readEndedAt(), Date.now());
  }

  renderText();
  const timer = setInterval(renderText, agoIntervalMilliseconds);
  return () => clearInterval(timer);
}

export async function readFlooredText(response: Response): Promise<string | undefined> {
  if (response.status !== 200) {
    return undefined;
  }

  const body = await response.json() as { isFloored?: boolean; flooredSources?: { refreshedAt: string }[] };
  if (body.isFloored !== true) {
    return undefined;
  }

  const newestRefreshedAt = (body.flooredSources ?? []).map(flooredSource => flooredSource.refreshedAt).sort((leftTime, rightTime) => rightTime.localeCompare(leftTime))[0];
  const agoText = formatRefreshedAgo(newestRefreshedAt, Date.now());
  return `${agoText.charAt(0).toUpperCase()}${agoText.slice(1)}; showing stored data`;
}
