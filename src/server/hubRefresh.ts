import { randomUUID } from 'node:crypto';
import type { ConnectorRunResult } from './connectorRun.ts';
import type { HubSettings } from './config.ts';
import * as diagnostics from './diagnostics.ts';
import { calendarSource, meetingSources, minimumMeetingRetentionDays } from './hubStore.ts';
import type { HubItemInput, HubRunFailure, HubStore, ReplaceWindow } from './hubStore.ts';
import type { ConnectorPlanCall } from './connectorHook.ts';
import type { ConnectorSourceAdapter } from './sourceAdapter.ts';

export interface HubRefreshOptions {
  store: HubStore;
  adapters: ConnectorSourceAdapter[];
  runConnector: (request: { calls: ConnectorPlanCall[]; runId: string }) => Promise<ConnectorRunResult>;
  readSettings: () => Promise<HubSettings>;
  port: number;
  pid: number;
  now: () => Date;
  leaseMilliseconds: number;
  summarize?: (context: { runId: string; startedAt: Date; retentionDays: number }) => Promise<{ costUsd: number }>;
}

export interface RefreshRequest {
  trigger: string;
  sources?: string[];
}

export interface RefreshStarted {
  runId: string;
  isJoined: boolean;
  sources: string[];
}

export interface HubRefresh {
  sourceNames: string[];
  refresh(request: RefreshRequest): RefreshStarted;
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
}

const meetingTitleLookAheadMilliseconds = 7 * 24 * 60 * 60 * 1000;
const meetingTitleLimit = 250;
const millisecondsPerMinute = 60 * 1000;
const followUpFailureWord = 'follow_up_failed';
const knownFailureWords = ['not_json', 'tool_error', 'hook_missing', 'no_result', 'timed_out', 'interrupted', 'claude_not_resolved', 'store_failed', 'truncated', 'bad_shape'];
const scheduledTriggers = ['timer', 'view'];

export function createHubRefresh(options: HubRefreshOptions): HubRefresh {
  let inFlight: { runId: string; sources: string[] } | undefined;
  let pendingPromise: Promise<void> = Promise.resolve();

  function isWithinMinimumInterval(adapter: ConnectorSourceAdapter, now: Date): boolean {
    if (adapter.minimumIntervalMinutes === undefined) {
      return false;
    }

    const windowStart = new Date(now.getTime() - adapter.minimumIntervalMinutes * millisecondsPerMinute).toISOString();
    return options.store.listRunsWithSourceSince(adapter.source, windowStart).some(
      run =>
        (run.status === 'success' || run.status === 'partial') &&
        !(run.error ?? []).some(sourceFailure => sourceFailure.source === adapter.source && sourceFailure.failure !== 'truncated' && sourceFailure.failure !== followUpFailureWord),
    );
  }

  async function executeRun(runId: string, adapters: ConnectorSourceAdapter[], startedAt: Date): Promise<void> {
    const failures: SourceFailure[] = [];
    const itemCounts: Record<string, number> = {};
    let stage: 'connector' | 'store' = 'connector';
    let attempts = 0;
    let costUsd: number | undefined;
    let terminalReason: string | undefined;

    async function runStage(stageNumber: number, stageCalls: ConnectorPlanCall[]): Promise<ConnectorRunResult | undefined> {
      if (stageCalls.length === 0) {
        return undefined;
      }

      const stageRun = await options.runConnector({ calls: stageCalls, runId });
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
      const parsed: ParsedStage = { items: [], replaceWindows: [], returnedCalls: [], failures: [], missingCalls: [] };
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
        }
      }

      return parsed;
    }

    async function storeStage(parsed: ParsedStage): Promise<void> {
      for (const item of parsed.items) {
        itemCounts[item.source] = (itemCounts[item.source] ?? 0) + 1;
      }

      const retentionDays = (await options.readSettings()).retentionDays;
      for (const sourceName of new Set([...parsed.items.map(item => item.source), ...parsed.replaceWindows.map(replaceWindow => replaceWindow.source)])) {
        const isMeetingSource = meetingSources.includes(sourceName);
        const retention = { now: startedAt, retentionDays: isMeetingSource ? Math.max(retentionDays, minimumMeetingRetentionDays) : retentionDays };
        const { deletedIds } = options.store.upsertItems(
          parsed.items.filter(item => item.source === sourceName),
          retention,
          parsed.replaceWindows.filter(replaceWindow => replaceWindow.source === sourceName),
        );
        if (deletedIds.length > 0) {
          diagnostics.log('hub_items_deleted_missing', { runId, source: sourceName, count: deletedIds.length, externalIds: deletedIds.map(deletedId => deletedId.externalId) });
        }
      }
    }

    try {
      const settings = await options.readSettings();
      const timeZone = settings.workHours.timeZone;
      const calls = adapters.flatMap(adapter => adapter.planCalls(options.store.readLastFetchedAt(adapter.source), startedAt, timeZone));
      const storedMeetingTitles = options.store
        .listItems({ source: calendarSource, since: startedAt.toISOString(), until: new Date(startedAt.getTime() + meetingTitleLookAheadMilliseconds).toISOString(), limit: meetingTitleLimit })
        .map(meetingItem => meetingItem.title);
      for (const adapter of adapters) {
        itemCounts[adapter.source] = 0;
      }

      const stageOneRun = await runStage(1, calls);
      const stageOne = stageOneRun === undefined ? undefined : parseStage(calls, stageOneRun, timeZone, settings, storedMeetingTitles);
      if (stageOne !== undefined) {
        failures.push(...stageOne.failures);
        stage = 'store';
        await storeStage(stageOne);
        stage = 'connector';
      }

      const followUpAdapters = adapters.filter(adapter => adapter.planFollowUpCalls !== undefined && !failures.some(sourceFailure => sourceFailure.source === adapter.source && sourceFailure.failure !== 'truncated'));
      try {
        const followUpCalls = followUpAdapters.flatMap(adapter => {
          if (adapter.planFollowUpCalls === undefined) {
            return [];
          }

          const results = (stageOne?.returnedCalls ?? []).filter(returnedCall => returnedCall.call.source === adapter.source).map(returnedCall => ({ call: returnedCall.call, rawResult: returnedCall.rawResult }));
          return adapter.planFollowUpCalls({ results, now: startedAt, timeZone, listItems: query => options.store.listItems(query) });
        });
        const stageTwoRun = await runStage(2, followUpCalls);
        if (stageTwoRun !== undefined) {
          const stageTwo = parseStage(followUpCalls, stageTwoRun, timeZone, settings, storedMeetingTitles);
          for (const adapter of followUpAdapters) {
            if (adapter.toFollowUpFailureItem === undefined) {
              continue;
            }

            for (const missingCall of stageTwo.missingCalls.filter(candidate => candidate.call.source === adapter.source)) {
              diagnostics.warn('hub_notes_read_missing', { runId, callId: missingCall.call.callId, docId: missingCall.call.context?.docId, failure: missingCall.failure, action: 'a failure row is stored for this doc version, so it is read again only when its modified time changes' });
              stageTwo.items.push({ ...adapter.toFollowUpFailureItem(missingCall.call, missingCall.failure), source: adapter.source, fetchedAt: startedAt.toISOString() });
            }
          }

          if (stageTwoRun.results.size === 0) {
            for (const followUpSource of new Set(followUpCalls.map(call => call.source))) {
              failures.push({ source: followUpSource, failure: followUpFailureWord });
            }
          }

          stage = 'store';
          await storeStage(stageTwo);
        }
      } catch (error) {
        diagnostics.warn('hub_follow_up_failed', { runId, errorName: error instanceof Error ? error.name : 'unknown', action: 'the stage one rows stay stored and the run is recorded as partial' });
        for (const adapter of followUpAdapters) {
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
      if (inFlight !== undefined) {
        diagnostics.log('hub_refresh_joined', { runId: inFlight.runId, trigger: request.trigger, holder: 'this_process' });
        return { runId: inFlight.runId, isJoined: true, sources: inFlight.sources };
      }

      const runId = randomUUID();
      const startedAt = options.now();
      const lock = options.store.tryAcquireLock({ runId, pid: options.pid, port: options.port, leaseMilliseconds: options.leaseMilliseconds, now: startedAt });
      if (!lock.isAcquired) {
        const holderSources = options.store.readRun(lock.holderRunId)?.sources ?? [];
        diagnostics.log('hub_refresh_joined', { runId: lock.holderRunId, trigger: request.trigger, holder: 'other_process', requestedSources, holderSources });
        return { runId: lock.holderRunId, isJoined: true, sources: holderSources };
      }

      try {
        options.store.startRun({ id: runId, trigger: request.trigger, sources: requestedSources, startedAt: startedAt.toISOString(), attempt: 1 });
      } catch (error) {
        options.store.releaseLock(runId);
        throw error;
      }

      diagnostics.log('hub_refresh_started', { runId, trigger: request.trigger, sources: requestedSources });
      const adapters = options.adapters.filter(adapter => requestedSources.includes(adapter.source));
      inFlight = { runId, sources: requestedSources };
      pendingPromise = executeRun(runId, adapters, startedAt)
        .catch(error => {
          diagnostics.warn('hub_refresh_crashed', { runId, errorName: error instanceof Error ? error.name : 'unknown', action: 'the run row may stay running until the next start closes it' });
        })
        .finally(() => {
          options.store.releaseLock(runId);
          inFlight = undefined;
        });
      return { runId, isJoined: false, sources: requestedSources };
    },

    whenIdle() {
      return pendingPromise;
    },
  };
}
