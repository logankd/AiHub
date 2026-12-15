import type { HubSettings } from './config.ts';
import * as diagnostics from './diagnostics.ts';
import type { HubRefresh } from './hubRefresh.ts';
import { minimumMeetingRetentionDays, retentionDaysForSource } from './hubStore.ts';
import type { HubStore } from './hubStore.ts';
import { isRefreshDue } from './workHours.ts';

export const timerPort = 4317;
const tickMilliseconds = 60 * 1000;

export interface HubSchedulerOptions {
  port: number;
  store: HubStore;
  hubRefresh: HubRefresh;
  readSettings: () => Promise<HubSettings>;
  setIntervalFunction?: (callback: () => void, milliseconds: number) => { unref(): unknown };
  now?: () => Date;
}

export interface HubScheduler {
  tick(): Promise<void>;
}

export function startHubScheduler(options: HubSchedulerOptions): HubScheduler {
  const setIntervalFunction = options.setIntervalFunction ?? ((callback, milliseconds) => setInterval(callback, milliseconds));
  const now = options.now ?? (() => new Date());
  const isTimerPort = options.port === timerPort;
  let lastAttemptAt: Date | undefined;
  let wasEnabled = false;
  let isFirstTick = true;

  // Every source, including sources no adapter serves any more, follows the one rule in retentionDaysForSource.
  function applyRetention(tickAt: Date, retentionDays: number): void {
    const deletedBySource: Record<string, { deletedCount: number; retentionDays: number }> = {};
    let deletedCount = 0;
    for (const source of options.store.listItemSources()) {
      const sourceRetentionDays = retentionDaysForSource(source, retentionDays);
      const sourceDeletedCount = options.store.deleteExpiredItems(tickAt, sourceRetentionDays, [source]);
      if (sourceDeletedCount > 0) {
        deletedBySource[source] = { deletedCount: sourceDeletedCount, retentionDays: sourceRetentionDays };
        deletedCount += sourceDeletedCount;
      }
    }

    if (deletedCount > 0) {
      diagnostics.log('hub_retention_applied', {
        deletedCount,
        deletedBySource,
        retentionDays,
        meetingRetentionDays: Math.max(retentionDays, minimumMeetingRetentionDays),
        timeBasis: 'item end time, else item time',
        meaning: 'rows whose own time passed their source retention were deleted whole with their links; text is never blanked on a kept row',
      });
    }
  }

  async function tick(): Promise<void> {
    const settings = await options.readSettings();
    const tickAt = now();
    applyRetention(tickAt, settings.retentionDays);

    const wokenCount = options.store.wakeSnoozedItems(tickAt);
    if (wokenCount > 0) {
      diagnostics.log('hub_snooze_woken', { wokenCount });
    }

    const wokenTaskCount = options.store.wakeSnoozedTasks(tickAt);
    if (wokenTaskCount > 0) {
      diagnostics.log('hub_task_snooze_woken', { wokenCount: wokenTaskCount });
    }

    options.store.search.drainInBackground(isFirstTick ? 'startup' : 'tick');
    isFirstTick = false;

    if (!isTimerPort) {
      if (settings.isEnabled && !wasEnabled) {
        diagnostics.log('hub_timer_not_started', { port: options.port, reason: `only port ${timerPort} runs the refresh timer` });
      }

      wasEnabled = settings.isEnabled;
      return;
    }

    const lastSuccess = options.store.readLastSuccess();
    const lastSuccessAt = lastSuccess === undefined ? undefined : new Date(lastSuccess.startedAt);
    if (isRefreshDue({ now: tickAt, settings, lastSuccessAt, lastAttemptAt })) {
      lastAttemptAt = tickAt;
      diagnostics.log('hub_timer_refresh', { port: options.port, lastSuccessAt: lastSuccessAt?.toISOString() ?? null });
      options.hubRefresh.refresh({ trigger: 'timer' });
    }
  }

  const logTickFailure = (error: unknown) => {
    diagnostics.warn('hub_tick_failed', { errorName: error instanceof Error ? error.name : 'unknown', action: 'this tick is skipped; the next tick runs in one minute' });
  };
  void tick().catch(logTickFailure);
  setIntervalFunction(() => void tick().catch(logTickFailure), tickMilliseconds).unref();
  return { tick };
}
