import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CostSummary } from './cost.ts';
import * as diagnostics from './diagnostics.ts';
import type { HubRunRow } from './hubStore.ts';
import type { RunEvent, RunView } from './runLog.ts';
import { sessionIdPattern } from './sources/claudeSource.ts';
import type { StoryState } from './stories.ts';
import { isTokenTotals } from './storyCost.ts';
import type { AgentCostRead } from './storyCost.ts';
import { isAgentTranscriptInsideRoot } from './todaySummary.ts';
import { readZonedParts } from './workHours.ts';

export const fetchRunReadLimit = 20000;

const millisecondsPerDay = 24 * 60 * 60 * 1000;
const unknownText = 'unknown';
const orchestratorSource = 'orchestrator';
const hubFetchSource = 'hub-fetch';
const phaseTransitionPattern = /^Phase: (.+?) -> (.+)$/;
const profileLinePattern = /^Profile:[ \t]*(\S.*)$/m;

export type SpendSource = 'agent' | 'orchestrator' | 'hub-fetch';

export interface SpendRow {
  day: string;
  source: SpendSource;
  story: string;
  profile: string;
  role: string;
  model: string;
  costUsd: number;
}

export interface SpendGroup {
  key: string;
  agentUsd: number;
  orchestratorUsd: number;
  hubFetchUsd: number;
  totalUsd: number;
  rowCount: number;
}

export interface StoryPhaseTime {
  story: string;
  phases: { phase: string; milliseconds: number; segmentCount: number }[];
  countedMilliseconds: number;
  runMilliseconds: number;
}

export interface SpendReport {
  days: number;
  timeZone: string;
  fromDay: string;
  toDay: string;
  generatedAt: string;
  totalUsd: number;
  byDay: SpendGroup[];
  byProfile: SpendGroup[];
  byStory: SpendGroup[];
  byRole: SpendGroup[];
  byModel: SpendGroup[];
  phases: StoryPhaseTime[];
  notes: {
    unparsedPhaseEvents: number;
    unpricedAgents: number;
    skippedAgents: number;
    missingSessions: number;
    unpricedSessionModels: number;
    sharedSessions: number;
    isFetchRunListCut: boolean;
  };
}

export interface SpendReportDeps {
  listStories: () => Promise<Pick<StoryState, 'id' | 'root' | 'session'>[]>;
  readRunViews: (storyFolder: string) => Promise<RunView[]>;
  readTimeZone: () => Promise<string>;
  readAgentCost: (agentId: string, event: RunEvent & Record<string, unknown>) => Promise<Pick<AgentCostRead, 'costUsd'>>;
  readSessionCost: (sessionId: string) => Promise<CostSummary | undefined>;
  listFetchRuns: () => HubRunRow[];
}

export interface PhaseSegment {
  phase: string;
  startMilliseconds: number;
  milliseconds: number;
}

export interface PhaseMeasure {
  segments: PhaseSegment[];
  runs: { startMilliseconds: number; milliseconds: number }[];
  unparsedPhaseEvents: number;
}

interface StoryRead {
  id: string;
  profile: string;
  runFileCount: number;
  eventCount: number;
  events: RunEvent[];
  runViews: RunView[];
  sessionLastTimestamps: Map<string, string>;
}

export function parseProfile(stateText: string): string {
  const match = profileLinePattern.exec(stateText);
  return match === null ? 'none' : match[1].trim();
}

export function shiftDay(dayText: string, deltaDays: number): string {
  return new Date(Date.parse(`${dayText}T00:00:00Z`) + deltaDays * millisecondsPerDay).toISOString().slice(0, 10);
}

function createEmptyGroup(key: string): SpendGroup {
  return { key, agentUsd: 0, orchestratorUsd: 0, hubFetchUsd: 0, totalUsd: 0, rowCount: 0 };
}

export function groupRows(rows: SpendRow[], readKey: (row: SpendRow) => string): SpendGroup[] {
  const groupsByKey = new Map<string, SpendGroup>();
  for (const row of rows) {
    const key = readKey(row);
    let group = groupsByKey.get(key);
    if (group === undefined) {
      group = createEmptyGroup(key);
      groupsByKey.set(key, group);
    }

    if (row.source === 'agent') {
      group.agentUsd += row.costUsd;
    } else if (row.source === orchestratorSource) {
      group.orchestratorUsd += row.costUsd;
    } else {
      group.hubFetchUsd += row.costUsd;
    }

    group.totalUsd += row.costUsd;
    group.rowCount += 1;
  }

  return [...groupsByKey.values()].sort((leftGroup, rightGroup) => rightGroup.totalUsd - leftGroup.totalUsd);
}

export function measurePhases(runViews: RunView[]): PhaseMeasure {
  const measure: PhaseMeasure = { segments: [], runs: [], unparsedPhaseEvents: 0 };
  for (const runView of runViews) {
    if (runView.events.length === 0) {
      continue;
    }

    let openPhase: { phase: string; startMilliseconds: number } | undefined;
    const closeOpenPhase = (endMilliseconds: number): void => {
      if (openPhase !== undefined) {
        measure.segments.push({ phase: openPhase.phase, startMilliseconds: openPhase.startMilliseconds, milliseconds: endMilliseconds - openPhase.startMilliseconds });
        openPhase = undefined;
      }
    };

    for (const event of runView.events) {
      const eventMilliseconds = Date.parse(event.ts);
      if (event.kind === 'run_ended') {
        closeOpenPhase(eventMilliseconds);
        continue;
      }

      if (event.kind !== 'phase') {
        continue;
      }

      const text = typeof event.text === 'string' ? event.text : '';
      const transitionMatch = text
        .replace(/^set(-file)?: /, '')
        .split('; ')
        .map(part => phaseTransitionPattern.exec(part))
        .find(match => match !== null);
      const details = event.details as Record<string, unknown> | undefined;
      const detailsPhase = details?.phase;
      const detailsTo = details?.to;
      let toPhase: string | undefined;
      if (transitionMatch !== undefined && transitionMatch !== null) {
        toPhase = transitionMatch[2].trim();
      } else if (typeof detailsTo === 'string') {
        toPhase = detailsTo.trim();
      }

      if (toPhase !== undefined) {
        closeOpenPhase(eventMilliseconds);
        if (toPhase !== 'done') {
          openPhase = { phase: toPhase, startMilliseconds: eventMilliseconds };
        }
      } else if (typeof detailsPhase === 'string') {
        if (openPhase?.phase !== detailsPhase) {
          closeOpenPhase(eventMilliseconds);
          openPhase = { phase: detailsPhase, startMilliseconds: eventMilliseconds };
        }
      } else if (/^post-run:\S+ start$/.test(text)) {
        closeOpenPhase(eventMilliseconds);
        openPhase = { phase: text.slice(0, -' start'.length), startMilliseconds: eventMilliseconds };
      } else if (/^post-run:\S+ end$/.test(text)) {
        if (openPhase?.phase === text.slice(0, -' end'.length)) {
          closeOpenPhase(eventMilliseconds);
        }
      } else {
        measure.unparsedPhaseEvents += 1;
      }
    }

    const firstMilliseconds = Date.parse(runView.events[0].ts);
    const lastMilliseconds = Date.parse(runView.events[runView.events.length - 1].ts);
    closeOpenPhase(lastMilliseconds);
    measure.runs.push({ startMilliseconds: firstMilliseconds, milliseconds: lastMilliseconds - firstMilliseconds });
  }

  return measure;
}

function readText(value: unknown): string {
  return typeof value === 'string' && value !== '' ? value : unknownText;
}

export async function buildSpendReport(deps: SpendReportDeps, days: number, now: Date): Promise<SpendReport> {
  const startedAtMilliseconds = Date.now();
  const timeZone = await deps.readTimeZone();
  const toDay = readZonedParts(now, timeZone).dayText;
  const fromDay = shiftDay(toDay, -(days - 1));
  const readDay = (timestamp: string | number): string => readZonedParts(new Date(timestamp), timeZone).dayText;
  const isDayInRange = (dayText: string): boolean => dayText >= fromDay && dayText <= toDay;
  const notes: SpendReport['notes'] = { unparsedPhaseEvents: 0, unpricedAgents: 0, skippedAgents: 0, missingSessions: 0, unpricedSessionModels: 0, sharedSessions: 0, isFetchRunListCut: false };

  const storyReads: StoryRead[] = [];
  const sessionOwners = new Map<string, { storyId: string; lastTimestamp: string; storyCount: number }>();
  for (const story of await deps.listStories()) {
    const storyFolder = join(story.root, story.id);
    const runViews = await deps.readRunViews(storyFolder);
    const events = runViews.flatMap(runView => runView.events);
    const profile = parseProfile(await readFile(join(storyFolder, 'state.md'), 'utf8'));

    const sessionLastTimestamps = new Map<string, string>();
    let storyLastTimestamp = '';
    for (const event of events) {
      if (event.ts > storyLastTimestamp) {
        storyLastTimestamp = event.ts;
      }

      if (sessionIdPattern.test(event.sessionId) && event.ts > (sessionLastTimestamps.get(event.sessionId) ?? '')) {
        sessionLastTimestamps.set(event.sessionId, event.ts);
      }
    }

    if (storyLastTimestamp !== '' && sessionIdPattern.test(story.session) && !sessionLastTimestamps.has(story.session)) {
      sessionLastTimestamps.set(story.session, storyLastTimestamp);
    }

    for (const [sessionId, lastTimestamp] of sessionLastTimestamps) {
      const owner = sessionOwners.get(sessionId);
      if (owner === undefined) {
        sessionOwners.set(sessionId, { storyId: story.id, lastTimestamp, storyCount: 1 });
      } else if (lastTimestamp > owner.lastTimestamp) {
        sessionOwners.set(sessionId, { storyId: story.id, lastTimestamp, storyCount: owner.storyCount + 1 });
      } else {
        owner.storyCount += 1;
      }
    }

    storyReads.push({ id: story.id, profile, runFileCount: runViews.length, eventCount: events.length, events, runViews, sessionLastTimestamps });
  }

  notes.sharedSessions = [...sessionOwners.values()].filter(owner => owner.storyCount > 1).length;

  const rows: SpendRow[] = [];
  const phases: StoryPhaseTime[] = [];
  const rowCounts: Record<SpendSource, number> = { agent: 0, [orchestratorSource]: 0, [hubFetchSource]: 0 };
  for (const storyRead of storyReads) {
    const storyRowStart = rows.length;
    const finishedByAgentId = new Map<string, RunEvent & Record<string, unknown>>();
    for (const event of storyRead.events) {
      if (event.kind === 'agent_finished' && typeof event.agentId === 'string' && isTokenTotals(event.tokens)) {
        finishedByAgentId.set(event.agentId, event);
      }
    }

    let agentRowCount = 0;
    for (const [agentId, event] of finishedByAgentId) {
      const day = readDay(event.ts);
      if (!isDayInRange(day)) {
        continue;
      }

      if (!(await isAgentTranscriptInsideRoot(agentId, event, 'spend_agent_transcript_outside_root', 'this agent is left out of the spend report'))) {
        notes.skippedAgents += 1;
        continue;
      }

      const agentCost = await deps.readAgentCost(agentId, event);
      if (agentCost.costUsd === undefined) {
        notes.unpricedAgents += 1;
        continue;
      }

      rows.push({ day, source: 'agent', story: storyRead.id, profile: storyRead.profile, role: readText(event.role), model: readText(event.model), costUsd: agentCost.costUsd });
      agentRowCount += 1;
    }

    const sessionDetails: { sessionId: string; day: string; isDroppedAsShared: boolean; isOutOfRange: boolean }[] = [];
    let sessionRowCount = 0;
    for (const [sessionId, lastTimestamp] of storyRead.sessionLastTimestamps) {
      const day = readDay(lastTimestamp);
      const isDroppedAsShared = sessionOwners.get(sessionId)!.storyId !== storyRead.id;
      const isOutOfRange = !isDayInRange(day);
      sessionDetails.push({ sessionId, day, isDroppedAsShared, isOutOfRange });
      if (isDroppedAsShared || isOutOfRange) {
        continue;
      }

      const sessionCost = await deps.readSessionCost(sessionId);
      if (sessionCost === undefined) {
        notes.missingSessions += 1;
        continue;
      }

      for (const modelCost of sessionCost.models) {
        if (typeof modelCost.costUsd !== 'number') {
          notes.unpricedSessionModels += 1;
          continue;
        }

        rows.push({ day, source: orchestratorSource, story: storyRead.id, profile: storyRead.profile, role: orchestratorSource, model: modelCost.model, costUsd: modelCost.costUsd });
        sessionRowCount += 1;
      }
    }

    const measure = measurePhases(storyRead.runViews);
    notes.unparsedPhaseEvents += measure.unparsedPhaseEvents;
    const phaseTotals = new Map<string, { phase: string; milliseconds: number; segmentCount: number }>();
    let countedMilliseconds = 0;
    for (const segment of measure.segments.filter(candidate => isDayInRange(readDay(candidate.startMilliseconds)))) {
      const phaseTotal = phaseTotals.get(segment.phase) ?? { phase: segment.phase, milliseconds: 0, segmentCount: 0 };
      phaseTotal.milliseconds += segment.milliseconds;
      phaseTotal.segmentCount += 1;
      phaseTotals.set(segment.phase, phaseTotal);
      countedMilliseconds += segment.milliseconds;
    }

    const runMilliseconds = measure.runs
      .filter(run => isDayInRange(readDay(run.startMilliseconds)))
      .reduce((sum, run) => sum + run.milliseconds, 0);
    if (phaseTotals.size > 0 || runMilliseconds > 0) {
      phases.push({ story: storyRead.id, phases: [...phaseTotals.values()], countedMilliseconds, runMilliseconds });
    }

    rowCounts.agent += agentRowCount;
    rowCounts.orchestrator += sessionRowCount;
    diagnostics.detail('spend_story_read', {
      story: storyRead.id,
      profile: storyRead.profile,
      runFileCount: storyRead.runFileCount,
      eventCount: storyRead.eventCount,
      finishedAgentCount: finishedByAgentId.size,
      agentRowCount,
      sessionRowCount,
      rowCount: rows.length - storyRowStart,
      sessions: sessionDetails,
      phaseSegmentCount: measure.segments.length,
      countedMilliseconds,
      runMilliseconds,
    });
  }

  const fetchRuns = deps.listFetchRuns();
  notes.isFetchRunListCut = fetchRuns.length === fetchRunReadLimit;
  for (const fetchRun of fetchRuns) {
    const day = readDay(fetchRun.startedAt);
    if (typeof fetchRun.costUsd === 'number' && fetchRun.costUsd > 0 && isDayInRange(day)) {
      rows.push({ day, source: hubFetchSource, story: 'hub fetch', profile: 'hub', role: hubFetchSource, model: 'haiku', costUsd: fetchRun.costUsd });
      rowCounts[hubFetchSource] += 1;
    }
  }

  const dayGroups = new Map(groupRows(rows, row => row.day).map(group => [group.key, group]));
  const byDay: SpendGroup[] = [];
  for (let dayText = fromDay; dayText <= toDay; dayText = shiftDay(dayText, 1)) {
    byDay.push(dayGroups.get(dayText) ?? createEmptyGroup(dayText));
  }

  const report: SpendReport = {
    days,
    timeZone,
    fromDay,
    toDay,
    generatedAt: now.toISOString(),
    totalUsd: rows.reduce((sum, row) => sum + row.costUsd, 0),
    byDay,
    byProfile: groupRows(rows, row => row.profile),
    byStory: groupRows(rows, row => row.story),
    byRole: groupRows(rows, row => row.role),
    byModel: groupRows(rows, row => row.model),
    phases: phases.sort((leftPhases, rightPhases) => rightPhases.countedMilliseconds - leftPhases.countedMilliseconds),
    notes,
  };
  diagnostics.log('spend_report_built', {
    days,
    fromDay,
    toDay,
    timeZone,
    storyCount: storyReads.length,
    runFileCount: storyReads.reduce((sum, storyRead) => sum + storyRead.runFileCount, 0),
    eventCount: storyReads.reduce((sum, storyRead) => sum + storyRead.eventCount, 0),
    rowCounts,
    totalUsd: report.totalUsd,
    notes,
    milliseconds: Date.now() - startedAtMilliseconds,
  });
  return report;
}
