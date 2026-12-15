import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isUnder } from './agentProfiles.ts';
import type { HubSettings, ModelPrice } from './config.ts';
import * as diagnostics from './diagnostics.ts';
import type { HubItemRow } from './hubStore.ts';
import type { OpenEvent } from './notifier.ts';
import type { RunEvent, RunView } from './runLog.ts';
import { isTokenTotals } from './storyCost.ts';
import type { AgentCostRead } from './storyCost.ts';
import type { StoryState } from './stories.ts';
import { readZonedParts } from './workHours.ts';

const newAsksPerSource = 5;
const millisecondsPerDay = 24 * 60 * 60 * 1000;
const meetingWindowMilliseconds = 7 * millisecondsPerDay;
const storyCostCacheMilliseconds = 30 * 1000;
const transcriptRoot = join(homedir(), '.claude', 'projects');

interface TodayMeeting {
  title: string;
  start: string;
  end: string | null;
  url: string | null;
}

interface TodayGate {
  kind: string;
  story: string | null;
  sessionId: string;
  text: string;
}

interface TodayRunningStory {
  id: string;
  phase: string;
  slice: string;
  sessionId: string;
  costUsd: number | null;
}

interface AgentSpend {
  costUsd: number;
  agentCount: number;
}

export interface TodayAskGroup {
  source: string;
  count: number;
  items: { title: string; sender: string | null; time: string; url: string | null }[];
}

export interface TodaySummary {
  now: string;
  timeZone: string;
  nextMeeting: { isHubEnabled: boolean; meeting: TodayMeeting | null };
  openGates: TodayGate[];
  runningStories: TodayRunningStory[];
  yesterdaySpend: { dayText: string; label: string; costUsd: number; agentCount: number };
  newAsks: TodayAskGroup[];
}

export interface TodaySummaryDeps {
  readSettings: () => Promise<HubSettings>;
  readNextMeeting: (afterIso: string) => HubItemRow | undefined;
  countNewAsks: () => { source: string; count: number }[];
  listNewAsks: (source: string, limit: number) => HubItemRow[];
  readOpenEvents: () => Promise<OpenEvent[]>;
  listStories: () => Promise<StoryState[]>;
  listLiveSessionIds: () => Promise<Set<string>>;
  listRunningAgentStoryIds: () => Set<string>;
  readRunViews: (storyFolder: string) => Promise<RunView[]>;
  readPrices: () => Promise<Record<string, ModelPrice>>;
  readStoryCostUsd: (story: StoryState, runEvents: RunEvent[], prices: Record<string, ModelPrice>) => Promise<number | undefined>;
  readAgentCost: (agentId: string, event: RunEvent & Record<string, unknown>, prices: Record<string, ModelPrice>) => Promise<Pick<AgentCostRead, 'costUsd'>>;
}

type ReadAgentCost = (agentId: string, event: RunEvent & Record<string, unknown>) => Promise<Pick<AgentCostRead, 'costUsd'>>;

let yesterdayCache: { dayText: string; spend: AgentSpend } | undefined;
const storyCostCache = new Map<string, { readAt: number; costUsd: number | null }>();

export async function isAgentTranscriptInsideRoot(agentId: string, event: RunEvent & Record<string, unknown>, warnEventName: string, action: string): Promise<boolean> {
  if (typeof event.transcriptPath !== 'string') {
    return true;
  }

  const resolvedPath = resolve(event.transcriptPath);
  const isLexicallyInside = isUnder(resolvedPath, transcriptRoot);
  let isInside = isLexicallyInside;
  let realPath: string | null = null;
  if (isLexicallyInside && existsSync(resolvedPath)) {
    realPath = await realpath(resolvedPath);
    isInside = isUnder(realPath, await realpath(transcriptRoot));
  }

  if (!isInside) {
    diagnostics.warn(warnEventName, {
      agentId,
      story: event.story,
      runId: event.runId,
      finishedAt: event.ts,
      transcriptPath: event.transcriptPath,
      resolvedPath,
      realPath,
      transcriptRoot,
      isLexicallyInside,
      reason: 'the agent_finished transcriptPath resolves outside the Claude projects folder, so it is never stat-ed or read',
      action,
    });
  }

  return isInside;
}

export async function sumAgentSpendForDay(events: RunEvent[], dayText: string, timeZone: string, readCost: ReadAgentCost): Promise<AgentSpend> {
  const finishedByAgentId = new Map<string, RunEvent & Record<string, unknown>>();
  for (const event of events.filter(candidate => candidate.kind === 'agent_finished') as (RunEvent & Record<string, unknown>)[]) {
    if (typeof event.agentId === 'string' && isTokenTotals(event.tokens)) {
      finishedByAgentId.set(event.agentId, event);
    }
  }

  let costUsd = 0;
  let agentCount = 0;
  for (const [agentId, event] of finishedByAgentId) {
    if (readZonedParts(new Date(event.ts), timeZone).dayText !== dayText) {
      continue;
    }

    if (!(await isAgentTranscriptInsideRoot(agentId, event, 'today_agent_transcript_outside_root', 'this agent is left out of the yesterday spend sum'))) {
      continue;
    }

    const agentCost = await readCost(agentId, event);
    costUsd += agentCost.costUsd ?? 0;
    agentCount += 1;
  }

  return { costUsd, agentCount };
}

function subtractOneDay(dayText: string): string {
  return new Date(Date.parse(`${dayText}T00:00:00Z`) - millisecondsPerDay).toISOString().slice(0, 10);
}

export function buildNewAsks(deps: Pick<TodaySummaryDeps, 'countNewAsks' | 'listNewAsks'>): TodayAskGroup[] {
  return deps.countNewAsks().map(askCount => ({
    source: askCount.source,
    count: askCount.count,
    items: deps.listNewAsks(askCount.source, newAsksPerSource).map(row => ({ title: row.title, sender: row.sender, time: row.time, url: row.url })),
  }));
}

export async function buildTodaySummary(deps: TodaySummaryDeps, now: Date): Promise<TodaySummary> {
  const settings = await deps.readSettings();
  const timeZone = settings.workHours.timeZone;
  const nowMilliseconds = now.getTime();
  const prices = await deps.readPrices();

  const nextItem = settings.isEnabled ? deps.readNextMeeting(now.toISOString()) : undefined;
  const isMeetingInWindow = nextItem !== undefined && Date.parse(nextItem.time) <= nowMilliseconds + meetingWindowMilliseconds;
  const meeting: TodayMeeting | null = isMeetingInWindow ? { title: nextItem.title, start: nextItem.time, end: nextItem.endAt, url: nextItem.url } : null;

  const openGates: TodayGate[] = (await deps.readOpenEvents())
    .filter(event => event.kind === 'gate' || event.kind === 'request')
    .map(event => ({ kind: event.kind, story: event.story ?? null, sessionId: event.sessionId, text: event.text }));

  const storyList = await deps.listStories();
  const liveSessionIds = await deps.listLiveSessionIds();
  const runningAgentStoryIds = deps.listRunningAgentStoryIds();
  const runningStories: TodayRunningStory[] = [];
  for (const story of storyList.filter(candidate => !candidate.isDone && (liveSessionIds.has(candidate.session) || runningAgentStoryIds.has(candidate.id)))) {
    let costUsd: number | null;
    const cached = storyCostCache.get(story.id);
    if (cached !== undefined && nowMilliseconds - cached.readAt < storyCostCacheMilliseconds) {
      costUsd = cached.costUsd;
    } else {
      const runViews = await deps.readRunViews(join(story.root, story.id));
      costUsd = (await deps.readStoryCostUsd(story, runViews.flatMap(runView => runView.events), prices)) ?? null;
      storyCostCache.set(story.id, { readAt: nowMilliseconds, costUsd });
    }

    runningStories.push({ id: story.id, phase: story.phase, slice: story.slice, sessionId: story.session, costUsd });
  }

  const yesterdayText = subtractOneDay(readZonedParts(now, timeZone).dayText);
  if (yesterdayCache === undefined || yesterdayCache.dayText !== yesterdayText) {
    const runViews = (await Promise.all(storyList.map(story => deps.readRunViews(join(story.root, story.id))))).flat();
    const events = runViews.flatMap(runView => runView.events);
    const spend = await sumAgentSpendForDay(events, yesterdayText, timeZone, (agentId, event) => deps.readAgentCost(agentId, event, prices));
    yesterdayCache = { dayText: yesterdayText, spend };
    diagnostics.log('today_yesterday_spend_read', {
      dayText: yesterdayText,
      timeZone,
      storyCount: storyList.length,
      runFileCount: runViews.length,
      eventCount: events.length,
      agentCount: spend.agentCount,
      costUsd: spend.costUsd,
      reason: 'the first Today read of this day sums the last agent_finished cost per agent across every story run log; the value is cached until the date changes',
    });
  }

  return {
    now: now.toISOString(),
    timeZone,
    nextMeeting: { isHubEnabled: settings.isEnabled, meeting },
    openGates,
    runningStories,
    yesterdaySpend: { dayText: yesterdayText, label: 'agent spend', costUsd: yesterdayCache.spend.costUsd, agentCount: yesterdayCache.spend.agentCount },
    newAsks: settings.isEnabled ? buildNewAsks(deps) : [],
  };
}
