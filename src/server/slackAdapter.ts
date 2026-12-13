import type { HubSlackSettings } from './config.ts';
import type { ConnectorPlanCall } from './connectorHook.ts';
import * as diagnostics from './diagnostics.ts';
import type { HubRunRow } from './hubStore.ts';
import { badShapeFailure, parseSlackSearchResults } from './slackSearchParse.ts';
import type { SlackHit } from './slackSearchParse.ts';
import { createConnectorAdapter } from './sourceAdapter.ts';
import type { ConnectorSourceAdapter, HubItem, ResumeRange } from './sourceAdapter.ts';

const searchTool = 'mcp__claude_ai_Slack__slack_search_public_and_private';
const pageSize = 20;
const millisecondsPerHour = 60 * 60 * 1000;
const millisecondsPerDay = 24 * millisecondsPerHour;
const sinceOverlapMilliseconds = 5 * 60 * 1000;
const firstFetchMilliseconds = 2 * millisecondsPerDay;
const rangeLookbackMilliseconds = 7 * millisecondsPerDay;
const titleTextLength = 80;
const truncatedFailure = 'truncated';
const slackMinimumIntervalMinutes = 60;
const backfillSuffix = '-backfill';
const maxBackfillCallsPerRun = 2;
const maxBackfillFailCount = 3;
const firstFetchWindow = 'first_fetch';

export const baseSlackCallCount = 3;
export const slackSourcePrefix = 'slack:';

type SlackChannelKind = 'channel' | 'dm' | 'groupDm' | 'selfDm';

interface SlackRange {
  after: string;
  before: string;
  failCount: number;
}

interface SlackWindow {
  lastCleanRunAt: Date | undefined;
  resumeRanges: Map<string, SlackRange>;
}

interface SlackAdapterDependencies {
  readSlackWindow: () => SlackWindow;
  retentionDays: number;
}

export function pickSlackWindow(runs: HubRunRow[], source: string): SlackWindow {
  const cleanRuns = runs.filter(
    run =>
      (run.status === 'success' || run.status === 'partial') &&
      run.sources.includes(source) &&
      !(run.error ?? []).some(sourceFailure => sourceFailure.source === source && sourceFailure.failure !== truncatedFailure),
  );
  if (cleanRuns.length === 0) {
    return { lastCleanRunAt: undefined, resumeRanges: new Map() };
  }

  const lastCleanRun = cleanRuns.reduce((newestRun, run) => (new Date(run.startedAt).getTime() > new Date(newestRun.startedAt).getTime() ? run : newestRun));
  const resumeRanges = new Map<string, SlackRange>();
  for (const sourceFailure of lastCleanRun.error ?? []) {
    if (sourceFailure.source === source && sourceFailure.failure === truncatedFailure && sourceFailure.callId !== undefined && sourceFailure.after !== undefined && sourceFailure.before !== undefined) {
      resumeRanges.set(sourceFailure.callId, { after: sourceFailure.after, before: sourceFailure.before, failCount: sourceFailure.failCount ?? 0 });
    }
  }

  return { lastCleanRunAt: new Date(lastCleanRun.startedAt), resumeRanges };
}

function mergeRanges(headRange: SlackRange | undefined, backfillRange: SlackRange | undefined): SlackRange | undefined {
  if (headRange === undefined) {
    return backfillRange;
  }

  if (backfillRange === undefined) {
    return headRange;
  }

  return {
    after: String(Math.min(Number(headRange.after), Number(backfillRange.after))),
    before: String(Math.max(Number(headRange.before), Number(backfillRange.before))),
    failCount: Math.max(headRange.failCount, backfillRange.failCount),
  };
}

function readOldestSecond(hits: SlackHit[]): { oldestTs: string; oldestSecond: number } {
  const oldestTs = hits.map(hit => hit.messageTs).reduce((leftTs, rightTs) => (Number(rightTs) < Number(leftTs) ? rightTs : leftTs));
  return { oldestTs, oldestSecond: Math.floor(Number(oldestTs)) };
}

function readBackfillRange(hits: SlackHit[], callId: string | undefined, resumeAfter: string, resumeBefore: string): ResumeRange | undefined {
  const afterSeconds = Number(resumeAfter);
  const beforeSeconds = Number(resumeBefore);
  const offendingTs = hits.map(hit => hit.messageTs).filter(messageTs => Number(messageTs) > beforeSeconds + 1 || Number(messageTs) < afterSeconds - 1);
  if (offendingTs.length > 0) {
    diagnostics.warn('hub_slack_backfill_out_of_range', {
      callId,
      after: resumeAfter,
      before: resumeBefore,
      offendingTs,
      action: 'Slack ignored after or before for this search, so the range is closed and not planned again; the hits are still stored',
    });
    return undefined;
  }

  if (hits.length < pageSize) {
    diagnostics.log('hub_slack_backfill_closed', { callId, after: resumeAfter, before: resumeBefore, hitCount: hits.length });
    return undefined;
  }

  const { oldestTs, oldestSecond } = readOldestSecond(hits);
  let nextBefore = oldestSecond + 1;
  if (nextBefore >= beforeSeconds) {
    nextBefore = beforeSeconds - 1;
    diagnostics.warn('hub_slack_page_same_second', {
      callId,
      ts: oldestTs,
      before: resumeBefore,
      nextBefore,
      action: 'every hit of the full page is in the last second of the range, so the range end steps back 1 s; hits in that second beyond the 20 returned are lost',
    });
  }

  return { after: resumeAfter, before: String(nextBefore) };
}

function readHeadRange(hits: SlackHit[], call: ConnectorPlanCall | undefined): ResumeRange | undefined {
  const callContext = call?.context ?? {};
  const headAfter = call?.pinnedInput.after;
  let headRange: ResumeRange | undefined;
  if (hits.length >= pageSize) {
    if (callContext.window === firstFetchWindow) {
      diagnostics.log('hub_slack_first_fetch_range_skipped', { callId: call?.callId, after: headAfter, action: 'the first fetch opens no backfill range (G6), so hits older than this page are not fetched' });
    } else if (typeof headAfter === 'string') {
      headRange = { after: headAfter, before: String(readOldestSecond(hits).oldestSecond + 1) };
    }
  }

  if (callContext.carryAfter === undefined || callContext.carryBefore === undefined) {
    return headRange;
  }

  const carriedRange = { after: callContext.carryAfter, before: callContext.carryBefore, failCount: Number(callContext.carryFailCount ?? 0) };
  const mergedRange =
    headRange === undefined
      ? carriedRange
      : { after: String(Math.min(Number(headRange.after), Number(carriedRange.after))), before: String(Math.max(Number(headRange.before), Number(carriedRange.before))), failCount: carriedRange.failCount };
  diagnostics.log('hub_slack_range_carried', { callId: call?.callId, carriedRange, headRange: headRange ?? null, mergedRange });
  return mergedRange;
}

function readChannelKind(hit: SlackHit, userId: string): SlackChannelKind {
  if (hit.channelLabel === 'Group DM') {
    return 'groupDm';
  }

  if (hit.channelLabel !== 'DM') {
    return 'channel';
  }

  return hit.participantIds.length > 0 && hit.participantIds.every(participantId => participantId === userId) ? 'selfDm' : 'dm';
}

export function createSlackAdapter(settings: HubSlackSettings, dependencies: SlackAdapterDependencies): ConnectorSourceAdapter {
  const source = `${slackSourcePrefix}${settings.workspaceAlias}`;
  const mentionToken = `<@${settings.userId}>`;
  const mentionTokenWithName = `<@${settings.userId}|`;

  return createConnectorAdapter({
    source,
    minimumIntervalMinutes: slackMinimumIntervalMinutes,

    planCalls(since, now) {
      const slackWindow = dependencies.readSlackWindow();
      const lastCleanRunAt = slackWindow.lastCleanRunAt;
      const afterDate = lastCleanRunAt === undefined ? new Date(now.getTime() - firstFetchMilliseconds) : new Date(lastCleanRunAt.getTime() - sinceOverlapMilliseconds);
      const sharedInput = {
        response_format: 'detailed',
        sort: 'timestamp',
        sort_dir: 'desc',
        limit: pageSize,
        include_context: false,
        content_types: 'messages',
        after: String(Math.floor(afterDate.getTime() / 1000)),
      };
      const mentionsCall: ConnectorPlanCall = { callId: 'slack-mentions', source, tool: searchTool, pinnedInput: { ...sharedInput, keywords: [mentionToken] } };
      const dmsCall: ConnectorPlanCall = { callId: 'slack-dms', source, tool: searchTool, pinnedInput: { ...sharedInput, channel_types: 'im,mpim' } };
      const threadsCall: ConnectorPlanCall = { callId: 'slack-threads', source, tool: searchTool, pinnedInput: { ...sharedInput, filters: `is:thread with:${mentionToken}` } };
      const channelCalls: ConnectorPlanCall[] = settings.channels.map(channelName => ({ callId: `slack-channel-${channelName}`, source, tool: searchTool, pinnedInput: { ...sharedInput, filters: `in:#${channelName}` } }));
      const headCalls = [mentionsCall, dmsCall, threadsCall, ...channelCalls];
      if (lastCleanRunAt === undefined) {
        for (const headCall of headCalls) {
          headCall.context = { window: firstFetchWindow };
        }
      }

      const headCallIds = new Set(headCalls.map(headCall => headCall.callId));
      for (const [rangeCallId, range] of slackWindow.resumeRanges) {
        const baseCallId = rangeCallId.endsWith(backfillSuffix) ? rangeCallId.slice(0, -backfillSuffix.length) : rangeCallId;
        if (!headCallIds.has(baseCallId)) {
          diagnostics.warn('hub_slack_range_dropped', { callId: rangeCallId, reason: 'search_removed', after: range.after, before: range.before, action: 'the search of this range is no longer in the Slack settings, so its unfetched hits are not fetched' });
        }
      }

      const cutoffSeconds = Math.floor(Math.max(now.getTime() - rangeLookbackMilliseconds, now.getTime() - dependencies.retentionDays * millisecondsPerDay) / 1000);
      const backfillCalls: ConnectorPlanCall[] = [];
      const rangeLines: Record<string, unknown>[] = [];
      for (const headCall of [dmsCall, mentionsCall, threadsCall, ...channelCalls]) {
        const range = mergeRanges(slackWindow.resumeRanges.get(headCall.callId), slackWindow.resumeRanges.get(`${headCall.callId}${backfillSuffix}`));
        if (range === undefined) {
          continue;
        }

        if (range.failCount >= maxBackfillFailCount) {
          diagnostics.warn('hub_slack_range_dropped', { callId: headCall.callId, reason: 'failed_3_times', after: range.after, before: range.before, failCount: range.failCount, action: 'the backfill call failed 3 times, so this range is not planned again and its unfetched hits are lost' });
          continue;
        }

        if (Number(range.before) <= cutoffSeconds) {
          diagnostics.warn('hub_slack_range_dropped', { callId: headCall.callId, reason: 'lookback', after: range.after, before: range.before, cutoffSeconds, action: 'the whole range is older than the 7-day lookback or the retention, so it is not planned again' });
          continue;
        }

        const rangeAfter = String(Math.max(Number(range.after), cutoffSeconds));
        if (backfillCalls.length < maxBackfillCallsPerRun) {
          const backfillCallId = `${headCall.callId}${backfillSuffix}`;
          backfillCalls.push({
            callId: backfillCallId,
            source,
            tool: searchTool,
            pinnedInput: { ...headCall.pinnedInput, after: rangeAfter, before: range.before },
            context: { resumeAfter: rangeAfter, resumeBefore: range.before, resumeFailCount: String(range.failCount) },
          });
          const rangeHours = Math.round(((Number(range.before) - Number(rangeAfter)) * 1000 * 10) / millisecondsPerHour) / 10;
          diagnostics.log('hub_slack_backfill_planned', { callId: backfillCallId, after: rangeAfter, before: range.before, rangeHours, failCount: range.failCount });
          rangeLines.push({ callId: headCall.callId, after: rangeAfter, before: range.before, failCount: range.failCount, action: 'planned' });
        } else {
          headCall.context = { carryAfter: rangeAfter, carryBefore: range.before, carryFailCount: String(range.failCount) };
          rangeLines.push({ callId: headCall.callId, after: rangeAfter, before: range.before, failCount: range.failCount, action: 'carried' });
        }
      }

      const calls = [...headCalls, ...backfillCalls];
      diagnostics.log('hub_slack_window', {
        hasCleanRun: lastCleanRunAt !== undefined,
        afterIso: afterDate.toISOString(),
        storeSinceIso: since?.toISOString() ?? null,
        storedRangeCount: slackWindow.resumeRanges.size,
        ranges: rangeLines,
        backfillCallCount: backfillCalls.length,
        callCount: calls.length,
      });
      return calls;
    },

    toItems(rawResult, _timeZone, context) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawResult);
      } catch {
        throw new SyntaxError('not_json');
      }

      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || typeof parsed.results !== 'string') {
        throw new Error(badShapeFailure);
      }

      const hits = parseSlackSearchResults(parsed.results);
      const kindCounts: Record<string, number> = {};
      const channelKindCounts: Record<string, number> = {};
      const items: HubItem[] = hits.map(hit => {
        const channelKind = readChannelKind(hit, settings.userId);
        const isMention = hit.text.includes(mentionToken) || hit.text.includes(mentionTokenWithName);
        let kind: HubItem['kind'] = 'fyi';
        if (channelKind === 'selfDm' && hit.senderId === settings.userId && hit.text.startsWith('AiHub')) {
          kind = 'aihub';
        } else if (!hit.isBot && hit.senderId !== settings.userId && (channelKind !== 'channel' || isMention)) {
          kind = 'ask';
        }

        kindCounts[kind] = (kindCounts[kind] ?? 0) + 1;
        channelKindCounts[channelKind] = (channelKindCounts[channelKind] ?? 0) + 1;
        const oneLineText = hit.text.replace(/\s+/g, ' ').trim().slice(0, titleTextLength);
        return {
          externalId: `${hit.channelId}:${hit.messageTs}`,
          threadId: `${hit.channelId}:${hit.threadTs ?? hit.messageTs}`,
          title: oneLineText === '' ? hit.channelLabel : `${hit.channelLabel}: ${oneLineText}`,
          sender: hit.senderName,
          time: new Date(Math.round(Number(hit.messageTs) * 1000)).toISOString(),
          text: hit.text,
          url: hit.permalink,
          kind,
          details: { channelId: hit.channelId, channelLabel: hit.channelLabel, channelKind, participantNames: hit.participantNames, participantIds: hit.participantIds, senderId: hit.senderId, isBot: hit.isBot, isMention },
        };
      });

      const isPageFull = hits.length >= pageSize;
      const call = context?.call;
      const callId = call?.callId;
      const resumeAfter = call?.context?.resumeAfter;
      const resumeBefore = call?.context?.resumeBefore;
      const isBackfill = resumeAfter !== undefined && resumeBefore !== undefined;
      diagnostics.log('hub_slack_parsed', { callId, hitCount: hits.length, kindCounts, channelKindCounts, isPageFull, isBackfill });
      if (isPageFull) {
        diagnostics.log('hub_slack_page_full', { callId, oldestTs: readOldestSecond(hits).oldestTs, after: call?.pinnedInput.after, before: call?.pinnedInput.before ?? null });
      }

      const resumeRange = isBackfill ? readBackfillRange(hits, callId, resumeAfter, resumeBefore) : readHeadRange(hits, call);
      return { items, hasNextPage: isPageFull || resumeRange !== undefined, resumeRange };
    },
  });
}
