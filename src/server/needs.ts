import { join } from 'node:path';
import { isWaitingForPanel, orchestratorName } from './agentComms.ts';
import type { AgentIdentity, CommsItem, RequestView, StoryRef } from './agentComms.ts';
import type { AgentRecord } from './agents.ts';
import type { HubSettings } from './config.ts';
import * as diagnostics from './diagnostics.ts';
import type { HostedChatRow } from './hostedChats.ts';
import { calendarSource } from './hubStore.ts';
import type { HubItemRow, HubStore } from './hubStore.ts';
import type { NeedsStore } from './needsStore.ts';
import type { NotificationView, OpenEvent } from './notifier.ts';
import { redactSecrets } from './redact.ts';
import { isQuestionText, parseOptions, readWhatLine } from './requestText.ts';
import type { StoryState } from './stories.ts';

export type NeedKind = 'request' | 'question' | 'gate' | 'review' | 'meeting' | 'slack' | 'mail';
type NeedAction = 'approve' | 'refuse' | 'reply' | 'done' | 'snooze' | 'open';
export type HubState = 'ok' | 'unavailable' | 'disabled';

export interface Need {
  id: string;
  kind: NeedKind;
  title: string;
  line: string;
  detail?: string;
  since: number | null;
  storyId?: string;
  sessionId?: string;
  agentId?: string;
  requestId?: string;
  requestKind?: string;
  target?: string;
  hasTarget?: boolean;
  itemId?: string;
  source?: string;
  externalId?: string;
  threadId?: string;
  url?: string;
  options?: string[];
  actions: NeedAction[];
}

export interface NeedsBuild {
  needs: Need[];
  candidateIds: Set<string>;
  countsByKind: Record<NeedKind, number>;
  droppedByKind: Record<NeedKind, number>;
  failedKinds: NeedKind[];
  sessionLostCount: number;
  hub: HubState;
}

export interface NeedsDeps {
  listStories: () => Promise<StoryState[]>;
  listRequests: (storyRef: StoryRef) => Promise<RequestView[]>;
  listAgents: (story: string) => Promise<AgentIdentity[]>;
  peekOrchestratorUnread: (storyRef: StoryRef) => Promise<CommsItem[]>;
  readOpenEvents: () => Promise<OpenEvent[]>;
  listNotifications: () => NotificationView[];
  listChats: () => Promise<HostedChatRow[]>;
  listRecords: () => AgentRecord[];
  listLiveSessionIds: () => Promise<Set<string>>;
  readSettings: () => Promise<HubSettings>;
  hubStore: () => HubStore | undefined;
  needsStore: NeedsStore;
}

const needKinds: NeedKind[] = ['request', 'question', 'gate', 'review', 'meeting', 'slack', 'mail'];
const hubKinds: NeedKind[] = ['meeting', 'slack', 'mail'];
const needKindRank: Record<NeedKind, number> = { request: 0, question: 0, gate: 1, review: 2, meeting: 3, slack: 4, mail: 5 };
const maximumNeedsPerKind = 20;
const maximumLineCharacters = 200;
const meetingWindowMilliseconds = 15 * 60 * 1000;
const reviewWindowMilliseconds = 24 * 60 * 60 * 1000;
const hubItemLimit = 50;
const importantLabels = ['STARRED', 'IMPORTANT'];
const slackSourcePrefix = 'slack:';
const gmailSourcePrefix = 'gmail:';

function countByKind(needs: Need[]): Record<NeedKind, number> {
  const counts = Object.fromEntries(needKinds.map(kind => [kind, 0])) as Record<NeedKind, number>;
  for (const need of needs) {
    counts[need.kind] += 1;
  }

  return counts;
}

function cutLine(text: string): string {
  return redactSecrets(text).slice(0, maximumLineCharacters);
}

function readStoryRef(story: StoryState): StoryRef {
  return { story: story.id, folder: join(story.root, story.id) };
}

function groupByThread(rows: HubItemRow[]): Map<string, HubItemRow[]> {
  const rowsByThread = new Map<string, HubItemRow[]>();
  for (const row of rows) {
    const threadId = row.threadId ?? row.externalId;
    rowsByThread.set(threadId, [...(rowsByThread.get(threadId) ?? []), row]);
  }

  return rowsByThread;
}

function buildThreadNeed(kind: 'slack' | 'mail', threadRows: HubItemRow[]): Need {
  const firstRow = threadRows[0];
  const threadId = firstRow.threadId ?? firstRow.externalId;
  const latestRow = threadRows.reduce((leftRow, rightRow) => (Date.parse(rightRow.time) > Date.parse(leftRow.time) ? rightRow : leftRow));
  const earliestTime = Math.min(...threadRows.map(row => Date.parse(row.time)));
  return {
    id: `${kind}:${firstRow.source}:${threadId}`,
    kind,
    title: redactSecrets(latestRow.title),
    line: cutLine(latestRow.summary ?? latestRow.title),
    detail: latestRow.text === null ? undefined : redactSecrets(latestRow.text),
    since: earliestTime,
    source: firstRow.source,
    externalId: latestRow.externalId,
    threadId,
    url: latestRow.url ?? undefined,
    actions: ['done', 'snooze', 'open'],
  };
}

export function rankNeeds(needs: Need[]): Need[] {
  return [...needs].sort((leftNeed, rightNeed) => {
    const rankDifference = needKindRank[leftNeed.kind] - needKindRank[rightNeed.kind];
    if (rankDifference !== 0) {
      return rankDifference;
    }

    if (leftNeed.since !== rightNeed.since) {
      if (leftNeed.since === null) {
        return 1;
      }

      if (rightNeed.since === null) {
        return -1;
      }

      return leftNeed.since - rightNeed.since;
    }

    return leftNeed.id.localeCompare(rightNeed.id);
  });
}

async function listRequestNeeds(deps: NeedsDeps, openStories: StoryState[]): Promise<Need[]> {
  const needs: Need[] = [];
  for (const story of openStories) {
    const waitingRequests = (await deps.listRequests(readStoryRef(story))).filter(isWaitingForPanel);
    if (waitingRequests.length === 0) {
      continue;
    }

    const agentById = new Map((await deps.listAgents(story.id)).map(agent => [agent.agentId, agent]));
    for (const request of waitingRequests) {
      const agent = agentById.get(request.from);
      const options = parseOptions(request.text, 'request');
      needs.push({
        id: `request:${request.requestId}`,
        kind: 'request',
        title: redactSecrets(`${agent?.label || agent?.role || request.from} wants ${request.requestKind}`),
        line: cutLine(readWhatLine(request.text)),
        detail: redactSecrets(request.text),
        since: Date.parse(request.requestedAt),
        storyId: story.id,
        sessionId: story.session,
        agentId: request.from,
        requestId: request.requestId,
        requestKind: request.requestKind,
        target: request.target === undefined ? undefined : redactSecrets(request.target),
        hasTarget: request.target !== undefined,
        options: options.length === 0 ? undefined : options.map(option => redactSecrets(option)),
        actions: ['approve', 'refuse', 'open'],
      });
    }
  }

  return needs;
}

async function listQuestionNeeds(deps: NeedsDeps, openStories: StoryState[]): Promise<Need[]> {
  const needs: Need[] = [];
  for (const story of openStories) {
    const questionItems = (await deps.peekOrchestratorUnread(readStoryRef(story))).filter(item => item.kind === 'message' && item.to === orchestratorName && isQuestionText(item.text));
    if (questionItems.length === 0) {
      continue;
    }

    const agentById = new Map((await deps.listAgents(story.id)).map(agent => [agent.agentId, agent]));
    for (const item of questionItems) {
      const agent = agentById.get(item.from);
      const questionLine = item.text.split('\n').map(line => line.trim()).find(line => /^question:/i.test(line) || line.endsWith('?')) as string;
      const options = parseOptions(item.text, 'question');
      needs.push({
        id: `question:${item.id}`,
        kind: 'question',
        title: redactSecrets(`${agent?.label || agent?.role || item.from} asks`),
        line: cutLine(questionLine),
        detail: redactSecrets(item.text),
        since: Date.parse(item.ts),
        storyId: story.id,
        sessionId: story.session,
        agentId: item.from,
        itemId: item.id,
        options: options.length === 0 ? undefined : options.map(option => redactSecrets(option)),
        actions: ['reply', 'open'],
      });
    }
  }

  return needs;
}

async function listGateNeeds(deps: NeedsDeps): Promise<Need[]> {
  const gateEvents = (await deps.readOpenEvents()).filter(event => event.kind === 'gate');
  const notifiedAtByKey = new Map(deps.listNotifications().map(view => [view.key, Date.parse(view.notifiedAt)]));
  return gateEvents.map(event => ({
    id: event.key,
    kind: 'gate',
    title: redactSecrets(event.story ?? 'chat'),
    line: cutLine(event.text),
    detail: redactSecrets(event.text),
    since: notifiedAtByKey.get(event.key) ?? null,
    storyId: event.story,
    sessionId: event.sessionId,
    actions: ['open'],
  }));
}

async function listChatReviewNeeds(deps: NeedsDeps): Promise<Need[]> {
  return (await deps.listChats())
    .filter(row => row.state === 'live' && row.lastLine === 'done' && row.sessionId !== undefined)
    .map(row => ({
      id: `review:chat:${row.sessionId}`,
      kind: 'review',
      title: redactSecrets(row.story?.id ?? row.cwd.split(/[\\/]/).filter(part => part.length > 0).at(-1) ?? row.cwd),
      line: 'this chat finished its turn and is ready for review',
      since: null,
      storyId: row.story?.id,
      sessionId: row.sessionId,
      actions: ['open', 'done'],
    }));
}

async function listRunReviewNeeds(deps: NeedsDeps, storyList: StoryState[], now: Date): Promise<Need[]> {
  const liveSessionIds = await deps.listLiveSessionIds();
  const storyById = new Map(storyList.map(story => [story.id, story]));
  return deps.listRecords()
    .filter(record => {
      if (record.state !== 'finished' || record.finishedAt === undefined || now.getTime() - Date.parse(record.finishedAt) > reviewWindowMilliseconds) {
        return false;
      }

      const story = storyById.get(record.story);
      return story === undefined || (!story.isDone && !liveSessionIds.has(story.session));
    })
    .map(record => ({
      id: `review:run:${record.agentId}`,
      kind: 'review',
      title: redactSecrets(`${record.role} (${record.story})`),
      line: cutLine(record.summary),
      since: Date.parse(record.finishedAt as string),
      storyId: record.story,
      sessionId: record.sessionId,
      agentId: record.agentId,
      actions: ['open', 'done'],
    }));
}

async function readHubState(deps: NeedsDeps): Promise<{ hub: HubState; store: HubStore | undefined }> {
  const store = deps.hubStore();
  if (store === undefined) {
    return { hub: 'unavailable', store };
  }

  const settings = await deps.readSettings();
  return { hub: settings.isEnabled ? 'ok' : 'disabled', store };
}

function listMeetingNeed(store: HubStore, now: Date): Need[] {
  const item = store.readNextItem(calendarSource, now.toISOString());
  const startsAt = item === undefined ? 0 : Date.parse(item.time);
  if (item === undefined || startsAt - now.getTime() > meetingWindowMilliseconds) {
    return [];
  }

  return [{
    id: `meeting:${item.externalId}`,
    kind: 'meeting',
    title: redactSecrets(item.title),
    line: `starts at ${item.time}`,
    since: startsAt - meetingWindowMilliseconds,
    source: item.source,
    externalId: item.externalId,
    url: item.url ?? undefined,
    actions: ['open'],
  }];
}

function listSlackNeeds(store: HubStore): Need[] {
  const needs: Need[] = [];
  for (const source of store.listItemSources().filter(candidate => candidate.startsWith(slackSourcePrefix))) {
    const rows = store.listItems({ source, state: 'new', kind: 'ask', limit: hubItemLimit })
      .filter(row => row.details?.isMention === true || row.details?.channelKind !== 'channel');
    for (const threadRows of groupByThread(rows).values()) {
      needs.push(buildThreadNeed('slack', threadRows));
    }
  }

  return needs;
}

function listMailNeeds(store: HubStore, inboxOpenedAt: string | undefined): Need[] {
  const needs: Need[] = [];
  for (const source of store.listItemSources().filter(candidate => candidate.startsWith(gmailSourcePrefix))) {
    const rows = store.listItems({ source, state: 'new', kind: 'ask', since: inboxOpenedAt, limit: hubItemLimit });
    const importantRows = rows.filter(row => Array.isArray(row.details?.labels) && row.details.labels.some(label => importantLabels.includes(String(label))));
    for (const threadRows of groupByThread(importantRows.length > 0 ? importantRows : rows).values()) {
      needs.push(buildThreadNeed('mail', threadRows));
    }
  }

  return needs;
}

export async function buildNeeds(deps: NeedsDeps, now: Date): Promise<NeedsBuild> {
  const startedAt = performance.now();
  const nowIso = now.toISOString();
  const failedKinds = new Set<NeedKind>();

  async function runSource<Result>(sourceName: string, kinds: NeedKind[], fallback: Result, read: () => Promise<Result> | Result): Promise<Result> {
    try {
      return await read();
    } catch (error) {
      diagnostics.warn('needs_source_failed', {
        source: sourceName,
        kinds,
        reason: String(error),
        stack: error instanceof Error ? error.stack : undefined,
        action: 'the other sources are still returned; its stored first-seen times are kept',
      });
      for (const kind of kinds) {
        failedKinds.add(kind);
      }

      return fallback;
    }
  }

  const storyList = await runSource('stories', ['request', 'question', 'review'], [] as StoryState[], () => deps.listStories());
  const openStories = storyList.filter(story => !story.isDone);
  const hubRead = await runSource('hub', hubKinds, { hub: 'unavailable' as HubState, store: undefined as HubStore | undefined }, () => readHubState(deps));
  const isHubReadable = hubRead.hub === 'ok' && hubRead.store !== undefined;
  const hubStore = hubRead.store as HubStore;

  const candidates: Need[] = [
    ...(await runSource('request', ['request'], [] as Need[], () => listRequestNeeds(deps, openStories))),
    ...(await runSource('question', ['question'], [] as Need[], () => listQuestionNeeds(deps, openStories))),
    ...(await runSource('gate', ['gate'], [] as Need[], () => listGateNeeds(deps))),
    ...(await runSource('review_chats', ['review'], [] as Need[], () => listChatReviewNeeds(deps))),
    ...(await runSource('review_runs', ['review'], [] as Need[], () => listRunReviewNeeds(deps, storyList, now))),
    ...(isHubReadable ? await runSource('meeting', ['meeting'], [] as Need[], () => listMeetingNeed(hubStore, now)) : []),
    ...(isHubReadable ? await runSource('slack', ['slack'], [] as Need[], () => listSlackNeeds(hubStore)) : []),
    ...(isHubReadable ? await runSource('mail', ['mail'], [] as Need[], () => listMailNeeds(hubStore, deps.needsStore.readInboxOpenedAt())) : []),
  ];

  const candidateIds = new Set(candidates.map(candidate => candidate.id));
  const keptKinds = new Set<string>(failedKinds);
  if (!isHubReadable) {
    for (const kind of hubKinds) {
      keptKinds.add(kind);
    }
  }

  await deps.needsStore.touch(candidateIds, keptKinds, nowIso);

  const visibleNeeds = candidates
    .filter(candidate => !deps.needsStore.isSeen(candidate.id))
    .map(candidate => {
      const firstSeenAt = deps.needsStore.readFirstSeenAt(candidate.id);
      return { ...candidate, since: candidate.since ?? (firstSeenAt === undefined ? null : Date.parse(firstSeenAt)) };
    });

  const needs: Need[] = [];
  const keptCounts = countByKind([]);
  const droppedByKind = countByKind([]);
  for (const need of rankNeeds(visibleNeeds)) {
    if (keptCounts[need.kind] >= maximumNeedsPerKind) {
      droppedByKind[need.kind] += 1;
      continue;
    }

    keptCounts[need.kind] += 1;
    needs.push(need);
  }

  const countsByKind = countByKind(needs);
  const sessionLostCount = deps.listNotifications().filter(view => view.kind === 'session_lost').length;
  diagnostics.detail('needs_built', {
    countsByKind,
    total: needs.length,
    droppedByKind,
    failedKinds: [...failedKinds],
    sessionLostCount,
    hub: hubRead.hub,
    storyCount: storyList.length,
    candidateCount: candidates.length,
    seenCount: candidates.length - visibleNeeds.length,
    durationMs: Math.round(performance.now() - startedAt),
    meaning: 'one ranked list of everything waiting on the user; a source in failedKinds returned nothing this build and kept its stored first-seen times; sessionLostCount is counted here and is not a need',
  });

  return { needs, candidateIds, countsByKind, droppedByKind, failedKinds: [...failedKinds], sessionLostCount, hub: hubRead.hub };
}
