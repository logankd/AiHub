import { randomUUID } from 'node:crypto';
import type { ConnectorRunResult } from './connectorRun.ts';
import type { HubSettings } from './config.ts';
import * as diagnostics from './diagnostics.ts';
import type { HubItemInput, HubStore } from './hubStore.ts';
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

interface SourceFailure {
  source: string;
  failure: string;
}

const knownFailureWords = ['not_json', 'tool_error', 'hook_missing', 'no_result', 'timed_out', 'interrupted', 'claude_not_resolved', 'store_failed', 'truncated', 'bad_shape'];

export function createHubRefresh(options: HubRefreshOptions): HubRefresh {
  let inFlight: { runId: string; sources: string[] } | undefined;
  let pendingPromise: Promise<void> = Promise.resolve();

  async function executeRun(runId: string, adapters: ConnectorSourceAdapter[], startedAt: Date): Promise<void> {
    const failures: SourceFailure[] = [];
    const itemCounts: Record<string, number> = {};
    let stage: 'connector' | 'store' = 'connector';
    let run: ConnectorRunResult | undefined;
    try {
      const timeZone = (await options.readSettings()).workHours.timeZone;
      const lastSuccess = options.store.readLastSuccess();
      const since = new Date(lastSuccess?.endedAt ?? startedAt);
      const calls = adapters.flatMap(adapter => adapter.planCalls(since, startedAt, timeZone));
      run = await options.runConnector({ calls, runId });
      const items: HubItemInput[] = [];
      for (const adapter of adapters) {
        itemCounts[adapter.source] = 0;
        for (const call of calls.filter(plannedCall => plannedCall.source === adapter.source)) {
          const rawResult = run.results.get(call.callId);
          if (rawResult === undefined) {
            const callFailure = run.failures.find(candidate => candidate.callId === call.callId)?.failure ?? 'no_result';
            failures.push({ source: adapter.source, failure: run.terminalReason === 'timed_out' ? 'timed_out' : callFailure });
            continue;
          }

          let parsedResult: ReturnType<typeof adapter.toItems>;
          try {
            parsedResult = adapter.toItems(rawResult, timeZone);
          } catch (error) {
            failures.push({ source: adapter.source, failure: error instanceof SyntaxError ? 'not_json' : 'bad_shape' });
            continue;
          }

          if (parsedResult.hasNextPage) {
            diagnostics.log('hub_source_truncated', { runId, source: adapter.source, hasNextPage: true });
            failures.push({ source: adapter.source, failure: 'truncated' });
          }

          itemCounts[adapter.source] += parsedResult.items.length;
          items.push(...parsedResult.items.map(item => ({ ...item, source: adapter.source, fetchedAt: startedAt.toISOString() })));
        }
      }

      stage = 'store';
      options.store.upsertItems(items);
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

    const failedSourceNames = new Set(failures.filter(sourceFailure => sourceFailure.failure !== 'truncated').map(sourceFailure => sourceFailure.source));
    const status = failures.length === 0 ? 'success' : failedSourceNames.size === adapters.length ? 'failed' : 'partial';
    const endedAt = options.now();
    const isFinished = options.store.finishRun({
      id: runId,
      status,
      endedAt: endedAt.toISOString(),
      attempt: run?.attempts ?? 1,
      costUsd: run?.costUsd,
      durationMs: endedAt.getTime() - startedAt.getTime(),
      itemCounts,
      error: failures.length === 0 ? undefined : failures,
    });
    if (!isFinished) {
      diagnostics.warn('hub_run_finish_lost', { runId, status, itemCounts, costUsd: run?.costUsd, action: 'the run row was no longer running (another AiHub start marked it interrupted), so this result is only in the log' });
    }

    diagnostics.log('hub_refresh_finished', { runId, status, itemCounts, failures, costUsd: run?.costUsd, durationMs: endedAt.getTime() - startedAt.getTime(), terminalReason: run?.terminalReason });
  }

  return {
    sourceNames: options.adapters.map(adapter => adapter.source),

    refresh(request) {
      const requestedSources = request.sources ?? options.adapters.map(adapter => adapter.source);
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
