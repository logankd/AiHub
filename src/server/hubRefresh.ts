import { randomUUID } from 'node:crypto';
import type { ConnectorRunResult } from './connectorRun.ts';
import { readHubConnectorCuts, readHubLinksSettings } from './config.ts';
import type { HubSettings } from './config.ts';
import * as diagnostics from './diagnostics.ts';
import { calendarSource, meetingSources, minimumMeetingRetentionDays, notesSource } from './hubStore.ts';
import type { HubItemInput, HubRunFailure, HubRunRow, HubStore, ReplaceWindow, RuleLinkInput, ThreadDetailInput } from './hubStore.ts';
import { matchLinks } from './linkMatch.ts';
import type { LinkMatchCalendarItem, LinkMatchContext, LinkMatchItem } from './linkMatch.ts';
import { slackSourcePrefix } from './slackAdapter.ts';
import type { ConnectorPlanCall } from './connectorHook.ts';
import type { ConnectorSourceAdapter } from './sourceAdapter.ts';

export interface HubRefreshOptions {
  store: HubStore;
  adapters: ConnectorSourceAdapter[];
  runConnector: (request: { calls: ConnectorPlanCall[]; runId: string; stage?: number; cuts: { oneTurn: boolean } }) => Promise<ConnectorRunResult>;
  readSettings: () => Promise<HubSettings>;
  port: number;
  pid: number;
  now: () => Date;
  leaseMilliseconds: number;
  summarize?: (context: { runId: string; startedAt: Date; retentionDays: number }) => Promise<{ costUsd: number }>;
  listStoryIds?: () => Promise<string[]>;
  manualFloorMinutes?: number;
}

export interface RefreshRequest {
  trigger: string;
  sources?: string[];
}

export interface FlooredSource {
  source: string;
  refreshedAt: string;
  ageSeconds: number;
}

export interface RefreshStarted {
  isFloored: false;
  flooredSources: FlooredSource[];
  runId: string;
  isJoined: boolean;
  sources: string[];
}

export interface RefreshFloored {
  isFloored: true;
  flooredSources: FlooredSource[];
  runId: null;
  isJoined: false;
  sources: [];
}

export type RefreshAnswer = RefreshStarted | RefreshFloored;

export interface HubRefresh {
  sourceNames: string[];
  refresh(request: RefreshRequest): RefreshAnswer;
  whenIdle(): Promise<void>;
}

type SourceFailure = HubRunFailure;

interface CallResult {
  call: ConnectorPlanCall;
  rawResult: string;
}

interface ParsedStage {
  items: HubItemInput[];
  replaceWindows: ReplaceWindow[];
  returnedCalls: CallResult[];
  failures: SourceFailure[];
  missingCalls: { call: ConnectorPlanCall; failure: string }[];
  threadDetails: { source: string; detail: ThreadDetailInput }[];
}

const meetingTitleLookAheadMilliseconds = 7 * 24 * 60 * 60 * 1000;
const meetingTitleLimit = 250;
const linkCalendarWindowMilliseconds = 14 * 24 * 60 * 60 * 1000;
const linkCalendarLimit = 500;
const millisecondsPerMinute = 60 * 1000;
const followUpFailureWord = 'follow_up_failed';
const knownFailureWords = ['not_json', 'tool_error', 'hook_missing', 'no_result', 'timed_out', 'interrupted', 'claude_not_resolved', 'store_failed', 'truncated', 'bad_shape'];
const scheduledTriggers = ['timer', 'view'];
export const defaultManualFloorMinutes = 2;

function isGoodRunForSource(run: HubRunRow, source: string): boolean {
  return (
    (run.status === 'success' || run.status === 'partial') &&
    !(run.error ?? []).some(sourceFailure => sourceFailure.source === source && sourceFailure.failure !== 'truncated' && sourceFailure.failure !== followUpFailureWord)
  );
}

export function createHubRefresh(options: HubRefreshOptions): HubRefresh {
  let inFlight: { runId: string; sources: string[] } | undefined;
  let pendingPromise: Promise<void> = Promise.resolve();

  function isWithinMinimumInterval(adapter: ConnectorSourceAdapter, now: Date): boolean {
    if (adapter.minimumIntervalMinutes === undefined) {
      return false;
    }

    const windowStart = new Date(now.getTime() - adapter.minimumIntervalMinutes * millisecondsPerMinute).toISOString();
    return options.store.listRunsWithSourceSince(adapter.source, windowStart).some(run => isGoodRunForSource(run, adapter.source));
  }

  function findFlooredSource(source: string, now: Date): FlooredSource | undefined {
    if (options.manualFloorMinutes === undefined) {
      return undefined;
    }

    const floorMilliseconds = options.manualFloorMinutes * millisecondsPerMinute;
    const windowStart = new Date(now.getTime() - floorMilliseconds - options.leaseMilliseconds).toISOString();
    const floorStart = now.getTime() - floorMilliseconds;
    const newest = options.store
      .listRunsWithSourceSince(source, windowStart)
      .filter(run => run.endedAt !== null && Date.parse(run.endedAt) >= floorStart && isGoodRunForSource(run, source))
      .sort((leftRun, rightRun) => Date.parse(rightRun.endedAt as string) - Date.parse(leftRun.endedAt as string))[0];
    if (newest === undefined) {
      return undefined;
    }

    const endedAt = newest.endedAt as string;
    return { source, refreshedAt: endedAt, ageSeconds: Math.max(0, Math.round((now.getTime() - Date.parse(endedAt)) / 1000)) };
  }

  async function buildLinkContext(settings: HubSettings, parsed: ParsedStage, startedAt: Date, runId: string): Promise<LinkMatchContext> {
    const storyIdPattern = readHubLinksSettings(settings).storyIdPattern;
    let knownStoryIds: string[] = [];
    if (options.listStoryIds !== undefined) {
      try {
        knownStoryIds = await options.listStoryIds();
      } catch (error) {
        diagnostics.warn('hub_links_story_ids_failed', { runId, errorName: error instanceof Error ? error.name : 'unknown', action: 'story id links are skipped for this stage; the other matchers still run' });
      }
    }

    const calendarById = new Map<string, LinkMatchCalendarItem>();
    const storedCalendarItems = options.store.listItems({
      source: calendarSource,
      since: new Date(startedAt.getTime() - linkCalendarWindowMilliseconds).toISOString(),
      until: new Date(startedAt.getTime() + linkCalendarWindowMilliseconds).toISOString(),
      limit: linkCalendarLimit,
    });
    for (const calendarItem of storedCalendarItems) {
      calendarById.set(calendarItem.externalId, { externalId: calendarItem.externalId, title: calendarItem.title, time: calendarItem.time });
    }

    for (const batchItem of parsed.items.filter(item => item.source === calendarSource)) {
      calendarById.set(batchItem.externalId, { externalId: batchItem.externalId, title: batchItem.title, time: batchItem.time ?? startedAt.toISOString() });
    }

    return {
      storyIdPattern: storyIdPattern === undefined ? undefined : new RegExp(storyIdPattern, 'gi'),
      knownStoryIds,
      calendarItems: [...calendarById.values()],
      referenceTime: startedAt,
      findSlackItem: externalId =>
        parsed.items.find(item => item.source.startsWith(slackSourcePrefix) && item.externalId === externalId) ?? options.store.findSlackItem(externalId),
    };
  }

  function toRuleLinks(item: LinkMatchItem, context: LinkMatchContext): RuleLinkInput[] {
    return matchLinks(item, context).map(match => ({ source: item.source, externalId: item.externalId, ...match }));
  }

  function countByRule(links: RuleLinkInput[]): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const link of links) {
      counts[link.rule] = (counts[link.rule] ?? 0) + 1;
    }

    return counts;
  }

  async function executeRun(runId: string, adapters: ConnectorSourceAdapter[], startedAt: Date): Promise<void> {
    const failures: SourceFailure[] = [];
    const itemCounts: Record<string, number> = {};
    let stage: 'connector' | 'store' = 'connector';
    let attempts = 0;
    let costUsd: number | undefined;
    let terminalReason: string | undefined;

    async function runStage(stageNumber: number, stageCalls: ConnectorPlanCall[], cuts: { oneTurn: boolean }): Promise<ConnectorRunResult | undefined> {
      if (stageCalls.length === 0) {
        return undefined;
      }

      const stageRun = await options.runConnector({ calls: stageCalls, runId, stage: stageNumber, cuts });
      attempts += stageRun.attempts;
      costUsd = (costUsd ?? 0) + stageRun.costUsd;
      terminalReason = stageRun.terminalReason;
      diagnostics.log('hub_stage_finished', { runId, stage: stageNumber, callCount: stageCalls.length, resultCount: stageRun.results.size, costUsd: stageRun.costUsd, durationMs: stageRun.durationMs });
      return stageRun;
    }

    function keepResumeRange(source: string, call: ConnectorPlanCall, failure: string, resumeAfter: string, resumeBefore: string): SourceFailure {
      const failCount = Number(call.context?.resumeFailCount ?? 0) + 1;
      diagnostics.warn('hub_slack_backfill_failed', {
        runId,
        source,
        callId: call.callId,
        failure,
        failCount,
        after: resumeAfter,
        before: resumeBefore,
        action: 'the planned range is stored again as truncated with a higher failCount, so the source stays clean and its watermark moves; the range is dropped after 3 failures',
      });
      return { source, failure: 'truncated', callId: call.callId, after: resumeAfter, before: resumeBefore, failCount };
    }

    function parseStage(stageCalls: ConnectorPlanCall[], stageRun: ConnectorRunResult, timeZone: string, settings: HubSettings, storedMeetingTitles: string[]): ParsedStage {
      const parsed: ParsedStage = { items: [], replaceWindows: [], returnedCalls: [], failures: [], missingCalls: [], threadDetails: [] };
      for (const adapter of adapters) {
        for (const call of stageCalls.filter(plannedCall => plannedCall.source === adapter.source)) {
          const resumeAfter = call.context?.resumeAfter;
          const resumeBefore = call.context?.resumeBefore;
          const rawResult = stageRun.results.get(call.callId);
          if (rawResult === undefined) {
            const callFailure = stageRun.failures.find(candidate => candidate.callId === call.callId)?.failure ?? 'no_result';
            const failure = stageRun.terminalReason === 'timed_out' ? 'timed_out' : callFailure;
            if (resumeAfter !== undefined && resumeBefore !== undefined && failure !== 'timed_out') {
              parsed.failures.push(keepResumeRange(adapter.source, call, failure, resumeAfter, resumeBefore));
            } else {
              parsed.failures.push({ source: adapter.source, failure });
            }

            parsed.missingCalls.push({ call, failure });
            continue;
          }

          let parsedResult: ReturnType<typeof adapter.toItems>;
          try {
            const meetingTitles = [...storedMeetingTitles, ...parsed.items.filter(item => item.source === calendarSource).map(item => item.title)];
            parsedResult = adapter.toItems(rawResult, timeZone, { call, settings, meetingTitles });
          } catch (error) {
            const failure = error instanceof SyntaxError ? 'not_json' : 'bad_shape';
            if (resumeAfter !== undefined && resumeBefore !== undefined) {
              parsed.failures.push(keepResumeRange(adapter.source, call, failure, resumeAfter, resumeBefore));
            } else {
              parsed.failures.push({ source: adapter.source, failure });
            }

            continue;
          }

          parsed.returnedCalls.push({ call, rawResult });
          if (parsedResult.hasNextPage) {
            const resumeEntry = parsedResult.resumeRange === undefined ? {} : { callId: call.callId, ...parsedResult.resumeRange };
            diagnostics.log('hub_source_truncated', { runId, source: adapter.source, hasNextPage: true, callId: call.callId, resumeRange: parsedResult.resumeRange ?? null });
            parsed.failures.push({ source: adapter.source, failure: 'truncated', ...resumeEntry });
          } else if (parsedResult.replaceWindow !== undefined) {
            parsed.replaceWindows.push(parsedResult.replaceWindow);
          }

          parsed.items.push(...parsedResult.items.map(item => ({ ...item, source: item.source ?? adapter.source, fetchedAt: startedAt.toISOString() })));
          parsed.threadDetails.push(...(parsedResult.threadDetails ?? []).map(detail => ({ source: adapter.source, detail })));
        }
      }

      return parsed;
    }

    async function storeStage(parsed: ParsedStage): Promise<void> {
      for (const item of parsed.items) {
        itemCounts[item.source] = (itemCounts[item.source] ?? 0) + 1;
      }

      const storeSettings = await options.readSettings();
      const retentionDays = storeSettings.retentionDays;
      const linkContext = await buildLinkContext(storeSettings, parsed, startedAt, runId);
      for (const sourceName of new Set([...parsed.items.map(item => item.source), ...parsed.replaceWindows.map(replaceWindow => replaceWindow.source)])) {
        const isMeetingSource = meetingSources.includes(sourceName);
        const retention = { now: startedAt, retentionDays: isMeetingSource ? Math.max(retentionDays, minimumMeetingRetentionDays) : retentionDays };
        const sourceItems = parsed.items.filter(item => item.source === sourceName);
        const links = sourceItems.flatMap(item => toRuleLinks(item, linkContext));
        const nextSteps = sourceItems
          .filter(item => item.source === notesSource && item.details?.summary !== null && Array.isArray(item.details?.nextSteps))
          .map(item => ({ source: item.source, externalId: item.externalId, texts: item.details?.nextSteps as string[] }));
        const { deletedIds } = options.store.upsertItems(
          sourceItems,
          retention,
          parsed.replaceWindows.filter(replaceWindow => replaceWindow.source === sourceName),
          { links, nextSteps },
        );
        diagnostics.log('hub_links_matched', { runId, source: sourceName, linkCount: links.length, countsByRule: countByRule(links) });
        if (deletedIds.length > 0) {
          diagnostics.log('hub_items_deleted_missing', { runId, source: sourceName, count: deletedIds.length, externalIds: deletedIds.map(deletedId => deletedId.externalId) });
        }
      }

      for (const sourceName of new Set(parsed.threadDetails.map(threadDetail => threadDetail.source))) {
        const isMeetingSource = meetingSources.includes(sourceName);
        const retention = { now: startedAt, retentionDays: isMeetingSource ? Math.max(retentionDays, minimumMeetingRetentionDays) : retentionDays };
        const sourceDetails = parsed.threadDetails.filter(threadDetail => threadDetail.source === sourceName).map(threadDetail => threadDetail.detail);
        const detailLinks: RuleLinkInput[] = [];
        for (const sourceDetail of sourceDetails) {
          const storedRow = options.store.readItem(sourceName, sourceDetail.externalId);
          if (storedRow !== undefined) {
            detailLinks.push(...toRuleLinks({ source: sourceName, externalId: storedRow.externalId, threadId: storedRow.threadId, title: storedRow.title, text: sourceDetail.text, time: sourceDetail.time ?? storedRow.time }, linkContext));
          }
        }

        const detailCount = options.store.setThreadDetails(sourceName, sourceDetails, retention, detailLinks);
        diagnostics.log('hub_thread_details_stored', { runId, source: sourceName, detailCount });
        diagnostics.log('hub_links_matched', { runId, source: sourceName, stage: 'thread_details', linkCount: detailLinks.length, countsByRule: countByRule(detailLinks) });
      }
    }

    try {
      const settings = await options.readSettings();
      const timeZone = settings.workHours.timeZone;
      const cuts = readHubConnectorCuts(settings);
      const calls = adapters.flatMap(adapter => adapter.planCalls(options.store.readLastFetchedAt(adapter.source), startedAt, timeZone));
      const storedMeetingTitles = options.store
        .listItems({ source: calendarSource, since: startedAt.toISOString(), until: new Date(startedAt.getTime() + meetingTitleLookAheadMilliseconds).toISOString(), limit: meetingTitleLimit })
        .map(meetingItem => meetingItem.title);
      for (const adapter of adapters) {
        itemCounts[adapter.source] = 0;
      }

      const stageOneRun = await runStage(1, calls, cuts);
      const stageOne = stageOneRun === undefined ? undefined : parseStage(calls, stageOneRun, timeZone, settings, storedMeetingTitles);
      if (stageOne !== undefined) {
        failures.push(...stageOne.failures);
        stage = 'store';
        await storeStage(stageOne);
        stage = 'connector';
      }

      const followUpAdapters = adapters.filter(adapter => adapter.planFollowUpCalls !== undefined && !failures.some(sourceFailure => sourceFailure.source === adapter.source && sourceFailure.failure !== 'truncated'));
      for (const adapter of followUpAdapters) {
        try {
          const results = (stageOne?.returnedCalls ?? []).filter(returnedCall => returnedCall.call.source === adapter.source).map(returnedCall => ({ call: returnedCall.call, rawResult: returnedCall.rawResult }));
          const followUpCalls = (adapter.planFollowUpCalls as NonNullable<typeof adapter.planFollowUpCalls>)({
            results,
            now: startedAt,
            timeZone,
            listItems: query => options.store.listItems(query),
            listItemsWithoutDetails: query => options.store.listItemsWithoutDetails(query),
          });
          const stageTwoRun = await runStage(2, followUpCalls, cuts);
          if (stageTwoRun !== undefined) {
            const stageTwo = parseStage(followUpCalls, stageTwoRun, timeZone, settings, storedMeetingTitles);
            for (const missingCall of stageTwo.missingCalls) {
              if (adapter.reportFollowUpMissing !== undefined && stageTwoRun.results.size > 0) {
                adapter.reportFollowUpMissing(missingCall.call, missingCall.failure);
              }

              if (adapter.toFollowUpFailureItem !== undefined) {
                diagnostics.warn('hub_notes_read_missing', { runId, callId: missingCall.call.callId, docId: missingCall.call.context?.docId, failure: missingCall.failure, action: 'a failure row is stored for this doc version, so it is read again only when its modified time changes' });
                stageTwo.items.push({ ...adapter.toFollowUpFailureItem(missingCall.call, missingCall.failure), source: adapter.source, fetchedAt: startedAt.toISOString() });
              }
            }

            if (stageTwoRun.results.size === 0) {
              failures.push({ source: adapter.source, failure: followUpFailureWord });
            }

            stage = 'store';
            await storeStage(stageTwo);
            stage = 'connector';
          }
        } catch (error) {
          diagnostics.warn('hub_follow_up_failed', { runId, source: adapter.source, errorName: error instanceof Error ? error.name : 'unknown', action: 'the stage one rows stay stored and the run is recorded as partial' });
          failures.push({ source: adapter.source, failure: followUpFailureWord });
        }
      }

      if (options.summarize !== undefined) {
        try {
          const summary = await options.summarize({ runId, startedAt, retentionDays: settings.retentionDays });
          costUsd = (costUsd ?? 0) + summary.costUsd;
        } catch (error) {
          diagnostics.warn('hub_summary_failed', { runId, errorName: error instanceof Error ? error.name : 'unknown', action: 'the stored rows and the run status stay as they are; the threads are retried on the next refresh that brings new mail' });
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const failure = knownFailureWords.includes(message) ? message : stage === 'store' ? 'store_failed' : 'no_result';
      diagnostics.warn('hub_refresh_failed', { runId, stage, failure, errorName: error instanceof Error ? error.name : 'unknown', action: 'the run is recorded as failed with this failure word' });
      failures.length = 0;
      for (const adapter of adapters) {
        itemCounts[adapter.source] = 0;
        failures.push({ source: adapter.source, failure });
      }
    }

    const failedSourceNames = new Set(failures.filter(sourceFailure => sourceFailure.failure !== 'truncated' && sourceFailure.failure !== followUpFailureWord).map(sourceFailure => sourceFailure.source));
    const status = failures.length === 0 ? 'success' : failedSourceNames.size === adapters.length ? 'failed' : 'partial';
    const endedAt = options.now();
    const isFinished = options.store.finishRun({
      id: runId,
      status,
      endedAt: endedAt.toISOString(),
      attempt: attempts > 0 ? attempts : 1,
      costUsd,
      durationMs: endedAt.getTime() - startedAt.getTime(),
      itemCounts,
      error: failures.length === 0 ? undefined : failures,
    });
    if (!isFinished) {
      diagnostics.warn('hub_run_finish_lost', { runId, status, itemCounts, costUsd, action: 'the run row was no longer running (another AiHub start marked it interrupted), so this result is only in the log' });
    }

    diagnostics.log('hub_refresh_finished', { runId, status, itemCounts, failures, costUsd, durationMs: endedAt.getTime() - startedAt.getTime(), terminalReason });
  }

  return {
    sourceNames: options.adapters.map(adapter => adapter.source),

    refresh(request) {
      const isScheduled = scheduledTriggers.includes(request.trigger) && request.sources === undefined;
      const requestedSources =
        request.sources ??
        options.adapters
          .filter(adapter => {
            const isLeftOut = isScheduled && isWithinMinimumInterval(adapter, options.now());
            if (isLeftOut) {
              diagnostics.log('hub_adapter_left_out', { source: adapter.source, trigger: request.trigger, minimumIntervalMinutes: adapter.minimumIntervalMinutes });
            }

            return !isLeftOut;
          })
          .map(adapter => adapter.source);
      let dueSources = requestedSources;
      let flooredSources: FlooredSource[] = [];
      if (request.trigger === 'manual' && options.manualFloorMinutes !== undefined) {
        const checkedAt = options.now();
        flooredSources = requestedSources.flatMap(source => findFlooredSource(source, checkedAt) ?? []);
        dueSources = requestedSources.filter(source => !flooredSources.some(flooredSource => flooredSource.source === source));
        if (flooredSources.length > 0) {
          diagnostics.log('hub_refresh_floored', {
            trigger: request.trigger,
            floorMinutes: options.manualFloorMinutes,
            flooredSources,
            dueSources,
            meaning: dueSources.length === 0 ? 'no connector run started; the client reloads from the store' : 'the floored sources are left out; the run covers only the due sources',
          });
        }

        if (dueSources.length === 0) {
          return { isFloored: true, runId: null, isJoined: false, sources: [], flooredSources };
        }
      }

      if (inFlight !== undefined) {
        diagnostics.log('hub_refresh_joined', { runId: inFlight.runId, trigger: request.trigger, holder: 'this_process' });
        return { isFloored: false, flooredSources, runId: inFlight.runId, isJoined: true, sources: inFlight.sources };
      }

      const runId = randomUUID();
      const startedAt = options.now();
      const lock = options.store.tryAcquireLock({ runId, pid: options.pid, port: options.port, leaseMilliseconds: options.leaseMilliseconds, now: startedAt });
      if (!lock.isAcquired) {
        const holderSources = options.store.readRun(lock.holderRunId)?.sources ?? [];
        diagnostics.log('hub_refresh_joined', { runId: lock.holderRunId, trigger: request.trigger, holder: 'other_process', requestedSources: dueSources, holderSources });
        return { isFloored: false, flooredSources, runId: lock.holderRunId, isJoined: true, sources: holderSources };
      }

      try {
        options.store.startRun({ id: runId, trigger: request.trigger, sources: dueSources, startedAt: startedAt.toISOString(), attempt: 1 });
      } catch (error) {
        options.store.releaseLock(runId);
        throw error;
      }

      diagnostics.log('hub_refresh_started', { runId, trigger: request.trigger, sources: dueSources });
      const adapters = options.adapters.filter(adapter => dueSources.includes(adapter.source));
      inFlight = { runId, sources: dueSources };
      pendingPromise = executeRun(runId, adapters, startedAt)
        .catch(error => {
          diagnostics.warn('hub_refresh_crashed', { runId, errorName: error instanceof Error ? error.name : 'unknown', action: 'the run row may stay running until the next start closes it' });
        })
        .finally(() => {
          options.store.releaseLock(runId);
          inFlight = undefined;
        });
      return { isFloored: false, flooredSources, runId, isJoined: false, sources: dueSources };
    },

    whenIdle() {
      return pendingPromise;
    },
  };
}
