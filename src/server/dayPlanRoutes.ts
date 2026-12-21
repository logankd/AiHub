import type { Express } from 'express';
import { addDaysToDateText, toLocalMidnightIso } from './calendarEvents.ts';
import { buildBriefBullets } from './brief.ts';
import type { HubSettings } from './config.ts';
import { findFreeGaps, fitPlan, nextWorkDay, pickNextMeeting, readBusyIntervals, readWorkWindow, sortPlanTasks } from './dayPlan.ts';
import * as diagnostics from './diagnostics.ts';
import { calendarSource } from './hubStore.ts';
import type { HubStore } from './hubStore.ts';
import type { TodaySummary } from './todaySummary.ts';

interface DayPlanRoutesOptions {
  now?: () => Date;
  storeHolder: { store: HubStore | undefined };
  readSettings: () => Promise<HubSettings>;
  readTodaySummary: () => Promise<TodaySummary>;
}

const unavailableError = 'The hub store is not open; see hub_store_failed in the AiHub log';
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const openTaskLimit = 200;
const calendarReadLimit = 500;
const minimumEstimateMinutes = 1;
const maximumEstimateMinutes = 720;
const maximumMoveTaskIds = 200;
const millisecondsPerHour = 60 * 60 * 1000;
const meetingLookBackHours = 12;
const meetingLookAheadHours = 24;
const planPatchKeys = ['estimateMinutes', 'plannedFor'];

function isValidDayText(value: unknown): value is string {
  if (typeof value !== 'string' || !dayPattern.test(value)) {
    return false;
  }

  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function registerDayPlanRoutes(app: Express, options: DayPlanRoutesOptions): void {
  const readNow = options.now ?? (() => new Date());

  app.get('/api/today/plan', async (_request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const startedAt = Date.now();
    const now = readNow();
    const workHours = (await options.readSettings()).workHours;
    const window = readWorkWindow(now, workHours);
    const since = new Date(new Date(toLocalMidnightIso(window.dayText, workHours.timeZone)).getTime() - meetingLookBackHours * millisecondsPerHour).toISOString();
    const until = toLocalMidnightIso(addDaysToDateText(window.dayText, 1), workHours.timeZone);
    const events = store.listItems({ source: calendarSource, since, until, limit: calendarReadLimit });
    if (events.length === calendarReadLimit) {
      diagnostics.warn('hub_list_limit_reached', { source: calendarSource, limit: calendarReadLimit, route: 'today/plan' });
    }

    const busyRead = readBusyIntervals(events);
    const gaps = findFreeGaps(window, busyRead.intervals);
    const freeMinutes = gaps.reduce((total, gap) => total + gap.minutes, 0);
    const openTasks = store.listTasksWithItems({ state: 'open', limit: openTaskLimit });
    if (openTasks.length === openTaskLimit) {
      diagnostics.warn('day_plan_task_limit_reached', { limit: openTaskLimit, action: 'only the newest open tasks are planned' });
    }

    const tasks = sortPlanTasks(openTasks);
    const pickedTasks = tasks.filter(task => task.plannedFor === window.dayText);
    const fit = fitPlan(pickedTasks, freeMinutes);
    const bullets = buildBriefBullets(await options.readTodaySummary());
    const nextDay = nextWorkDay(window.dayText, workHours);
    diagnostics.log('day_plan_read', {
      day: window.dayText,
      window: { start: new Date(window.startMs).toISOString(), end: new Date(window.endMs).toISOString(), isWorkDay: window.isWorkDay },
      gapCount: gaps.length,
      freeMinutes,
      taskCount: tasks.length,
      pickedCount: pickedTasks.length,
      plannedMinutes: fit.plannedMinutes,
      unestimatedCount: fit.unestimatedCount,
      overflowCount: fit.overflowTaskIds.length,
      eventCount: events.length,
      allDaySkipped: busyRead.allDaySkipped,
      missingEndCount: busyRead.missingEndCount,
      milliseconds: Date.now() - startedAt,
    });
    response.json({
      day: window.dayText,
      nextWorkDay: nextDay,
      timeZone: workHours.timeZone,
      window: { start: new Date(window.startMs).toISOString(), end: new Date(window.endMs).toISOString(), isWorkDay: window.isWorkDay },
      gaps: gaps.map(gap => ({ start: new Date(gap.startMs).toISOString(), end: new Date(gap.endMs).toISOString(), minutes: gap.minutes })),
      fit,
      bullets,
      tasks,
    });
  });

  app.patch('/api/today/plan/tasks/:id', (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const body: unknown = request.body;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      diagnostics.warn('day_plan_task_patch_rejected', { id: request.params.id, field: 'body', reason: 'not a JSON object' });
      response.status(400).json({ error: 'Body must be a JSON object' });
      return;
    }

    const fields = body as Record<string, unknown>;
    if (!planPatchKeys.some(key => fields[key] !== undefined)) {
      diagnostics.warn('day_plan_task_patch_rejected', { id: request.params.id, field: 'body', reason: 'no known field' });
      response.status(400).json({ error: `Body must hold at least one of: ${planPatchKeys.join(', ')}` });
      return;
    }

    const patch: { estimateMinutes?: number | null; plannedFor?: string | null } = {};
    if (fields.estimateMinutes !== undefined) {
      const estimate = fields.estimateMinutes;
      if (estimate !== null && (typeof estimate !== 'number' || !Number.isInteger(estimate) || estimate < minimumEstimateMinutes || estimate > maximumEstimateMinutes)) {
        diagnostics.warn('day_plan_task_patch_rejected', { id: request.params.id, field: 'estimateMinutes', reason: 'not a whole number from 1 to 720 or null', received: estimate });
        response.status(400).json({ error: `Body estimateMinutes must be a whole number from ${minimumEstimateMinutes} to ${maximumEstimateMinutes}, or null` });
        return;
      }

      patch.estimateMinutes = estimate;
    }

    if (fields.plannedFor !== undefined) {
      if (fields.plannedFor !== null && !isValidDayText(fields.plannedFor)) {
        diagnostics.warn('day_plan_task_patch_rejected', { id: request.params.id, field: 'plannedFor', reason: 'not a YYYY-MM-DD date or null', received: fields.plannedFor });
        response.status(400).json({ error: 'Body plannedFor must be a date as YYYY-MM-DD, or null' });
        return;
      }

      patch.plannedFor = fields.plannedFor;
    }

    const task = store.patchTaskPlan(request.params.id, patch);
    if (task === undefined) {
      diagnostics.warn('day_plan_task_patch_rejected', { id: request.params.id, field: 'id', reason: 'task not found' });
      response.status(404).json({ error: 'Task not found' });
      return;
    }

    diagnostics.log('day_plan_task_patched', { id: request.params.id, fields: Object.keys(patch), estimateMinutes: task.estimateMinutes, plannedFor: task.plannedFor });
    response.json(task);
  });

  app.post('/api/today/plan/move', async (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const body: unknown = request.body;
    const taskIds = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>).taskIds : undefined;
    if (!Array.isArray(taskIds) || taskIds.length < 1 || taskIds.length > maximumMoveTaskIds || taskIds.some(taskId => typeof taskId !== 'string' || taskId === '')) {
      diagnostics.warn('day_plan_move_rejected', { field: 'taskIds', reason: `not a list of 1 to ${maximumMoveTaskIds} task ids`, receivedLength: Array.isArray(taskIds) ? taskIds.length : null });
      response.status(400).json({ error: `Body taskIds must be a list of 1 to ${maximumMoveTaskIds} task ids` });
      return;
    }

    const workHours = (await options.readSettings()).workHours;
    const plannedFor = nextWorkDay(readWorkWindow(readNow(), workHours).dayText, workHours);
    const movedCount = store.planTasks(taskIds as string[], plannedFor);
    diagnostics.log('day_plan_moved', { requestedCount: taskIds.length, movedCount, plannedFor });
    response.json({ movedCount, plannedFor });
  });

  app.get('/api/today/next-meeting', async (_request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const now = readNow();
    const settings = await options.readSettings();
    const since = new Date(now.getTime() - meetingLookBackHours * millisecondsPerHour).toISOString();
    const until = new Date(now.getTime() + meetingLookAheadHours * millisecondsPerHour).toISOString();
    const items = store.listItems({ source: calendarSource, since, until, limit: calendarReadLimit });
    const { meeting, skippedAllDay } = pickNextMeeting(items, now);
    diagnostics.log('next_meeting_read', { found: meeting !== null, isInProgress: meeting?.isInProgress ?? false, hasJoinUrl: meeting !== null && meeting.joinUrl !== null, skippedAllDay });
    response.json({ isHubEnabled: settings.isEnabled, timeZone: settings.workHours.timeZone, meeting });
  });
}
