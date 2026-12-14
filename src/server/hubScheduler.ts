import type { HubSettings } from './config.ts';
import * as diagnostics from './diagnostics.ts';
import type { HubRefresh } from './hubRefresh.ts';
import { meetingSources, minimumMeetingRetentionDays } from './hubStore.ts';
import type { HubStore } from './hubStore.ts';
import { slackSourcePrefix } from './slackAdapter.ts';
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

  async function tick(): Promise<void> {
    const settings = await options.readSettings();
    const tickAt = now();
    const clearedCount = options.store.clearExpiredText(tickAt, settings.retentionDays);
    if (clearedCount > 0) {
      diagnostics.log('hub_retention_cleared', { clearedCount, retentionDays: settings.retentionDays });
    }

    const meetingRetentionDays = Math.max(settings.retentionDays, minimumMeetingRetentionDays);
    const deletedCount = options.store.deleteExpiredItems(tickAt, meetingRetentionDays, meetingSources);
    if (deletedCount > 0) {
      diagnostics.log('hub_items_deleted_expired', { deletedCount, sources: meetingSources, retentionDays: meetingRetentionDays });
    }

    const slackSources = options.hubRefresh.sourceNames.filter(sourceName => sourceName.startsWith(slackSourcePrefix));
    if (slackSources.length > 0) {
      const deletedSlackCount = options.store.deleteExpiredItems(tickAt, settings.retentionDays, slackSources);
      if (deletedSlackCount > 0) {
        diagnostics.log('hub_items_deleted_expired', { deletedCount: deletedSlackCount, sources: slackSources, retentionDays: settings.retentionDays });
      }
    }

    const wokenCount = options.store.wakeSnoozedItems(tickAt);
    if (wokenCount > 0) {
      diagnostics.log('hub_snooze_woken', { wokenCount });
    }

    const wokenTaskCount = options.store.wakeSnoozedTasks(tickAt);
    if (wokenTaskCount > 0) {
      diagnostics.log('hub_task_snooze_woken', { wokenCount: wokenTaskCount });
    }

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
