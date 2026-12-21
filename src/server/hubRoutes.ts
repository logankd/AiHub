import type { Express } from 'express';
import type { HubSettings } from './config.ts';
import type { HubRefresh } from './hubRefresh.ts';
import { addDaysToDateText, toLocalDateText, toLocalMidnightIso } from './calendarEvents.ts';
import * as diagnostics from './diagnostics.ts';
import { calendarSource, notesSource } from './hubStore.ts';
import type { HubStore } from './hubStore.ts';
import { agendaFutureDays, agendaPastDays, buildAgenda } from './meetingsAgenda.ts';
import { registerSearchRoutes } from './searchRoutes.ts';
import type { OpenEvent } from './notifier.ts';
import { isStoryId } from './stories.ts';
import { mergeTasks } from './tasksMerge.ts';

export interface HubRoutesOptions {
  now?: () => Date;
  storeHolder: { store: HubStore | undefined };
  hubRefresh: HubRefresh | undefined;
  readSettings: () => Promise<HubSettings>;
  readOpenEvents?: () => Promise<OpenEvent[]>;
}

const taskTextMaximumLength = 300;
const mergedTasksMaximumLimit = 200;
const dueDatePattern = /^\d{4}-\d{2}-\d{2}$/;
const unavailableError = 'The hub store is not open; see hub_store_failed in the AiHub log';
const allowedTriggers = ['manual', 'view'];
const itemsDefaultLimit = 200;
const itemsMaximumLimit = 1000;
const runsDefaultLimit = 20;
const runsMaximumLimit = 200;
const meetingsListLimit = 1000;
const tasksDefaultLimit = 200;
const tasksMaximumLimit = 1000;
const itemStates = ['new', 'done', 'snoozed'];
const taskStates = ['open', 'done', 'snoozed'];
const itemKinds = ['meeting', 'tracker', 'ask', 'fyi', 'noise'];
const patchKeys = ['state', 'snoozeUntil', 'kindOverride'];
const linkStates = ['suggested', 'confirmed', 'rejected'];
const linkPatchStates = ['confirmed', 'rejected'];
const linksDefaultLimit = 200;
const linksMaximumLimit = 1000;

interface ValidPatch {
  state?: string;
  snoozeUntil?: string | null;
  kindOverride?: string | null;
}

function validatePatch(body: unknown, now: Date): { patch: ValidPatch } | { error: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { error: 'Body must be a JSON object' };
  }

  const fields = body as Record<string, unknown>;
  if (!patchKeys.some(key => fields[key] !== undefined)) {
    return { error: `Body must hold at least one of: ${patchKeys.join(', ')}` };
  }

  const patch: ValidPatch = {};
  if (fields.state !== undefined) {
    if (typeof fields.state !== 'string' || !itemStates.includes(fields.state)) {
      return { error: `Body state must be one of: ${itemStates.join(', ')}` };
    }

    patch.state = fields.state;
  }

  if (fields.kindOverride !== undefined) {
    if (fields.kindOverride !== null && (typeof fields.kindOverride !== 'string' || !itemKinds.includes(fields.kindOverride))) {
      return { error: `Body kindOverride must be null or one of: ${itemKinds.join(', ')}` };
    }

    patch.kindOverride = fields.kindOverride;
  }

  if (fields.snoozeUntil !== undefined && fields.snoozeUntil !== null && patch.state !== 'snoozed') {
    return { error: 'Body snoozeUntil needs state snoozed' };
  }

  if (patch.state === 'snoozed') {
    const snoozeTime = typeof fields.snoozeUntil === 'string' ? new Date(fields.snoozeUntil) : new Date(Number.NaN);
    if (Number.isNaN(snoozeTime.getTime()) || snoozeTime.getTime() <= now.getTime()) {
      return { error: 'Body snoozeUntil must be an ISO date time in the future when state is snoozed' };
    }

    patch.snoozeUntil = snoozeTime.toISOString();
  } else if (patch.state !== undefined) {
    patch.snoozeUntil = null;
  }

  return { patch };
}

function parseLimit(value: unknown, defaultLimit: number, maximumLimit: number): number | undefined {
  if (value === undefined) {
    return defaultLimit;
  }

  const limit = Number(value);
  if (typeof value !== 'string' || !Number.isInteger(limit) || limit < 1) {
    return undefined;
  }

  return Math.min(limit, maximumLimit);
}

export function registerHubRoutes(app: Express, options: HubRoutesOptions): void {
  app.get('/api/hub/items', (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const limit = parseLimit(request.query.limit, itemsDefaultLimit, itemsMaximumLimit);
    if (limit === undefined) {
      response.status(400).json({ error: 'Query limit must be a positive whole number' });
      return;
    }

    let since: string | undefined;
    if (request.query.since !== undefined) {
      const sinceTime = typeof request.query.since === 'string' ? new Date(request.query.since) : new Date(Number.NaN);
      if (Number.isNaN(sinceTime.getTime())) {
        response.status(400).json({ error: 'Query since must be an ISO date time' });
        return;
      }

      since = sinceTime.toISOString();
    }

    let state: string | undefined;
    if (request.query.state !== undefined) {
      if (typeof request.query.state !== 'string' || !itemStates.includes(request.query.state)) {
        response.status(400).json({ error: `Query state must be one of: ${itemStates.join(', ')}` });
        return;
      }

      state = request.query.state;
    }

    let kind: string | undefined;
    if (request.query.kind !== undefined) {
      if (typeof request.query.kind !== 'string' || !itemKinds.includes(request.query.kind)) {
        response.status(400).json({ error: `Query kind must be one of: ${itemKinds.join(', ')}` });
        return;
      }

      kind = request.query.kind;
    }

    const source = typeof request.query.source === 'string' ? request.query.source : undefined;
    response.json(store.listItems({ source, since, state, kind, limit }));
  });

  app.patch('/api/hub/items/:source/:externalId', (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const validation = validatePatch(request.body, (options.now ?? (() => new Date()))());
    if ('error' in validation) {
      response.status(400).json({ error: validation.error });
      return;
    }

    const item = store.patchItem(request.params.source, request.params.externalId, validation.patch);
    if (item === undefined) {
      response.status(404).json({ error: 'Item not found' });
      return;
    }

    response.json(item);
  });

  app.get('/api/hub/items/:source/:externalId/links', (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    if (store.readItem(request.params.source, request.params.externalId) === undefined) {
      response.status(404).json({ error: 'Item not found' });
      return;
    }

    response.json(store.listLinks(request.params.source, request.params.externalId));
  });

  app.get('/api/hub/tasks', (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const limit = parseLimit(request.query.limit, tasksDefaultLimit, tasksMaximumLimit);
    if (limit === undefined) {
      response.status(400).json({ error: 'Query limit must be a positive whole number' });
      return;
    }

    let state: string | undefined;
    if (request.query.state !== undefined) {
      if (typeof request.query.state !== 'string' || !taskStates.includes(request.query.state)) {
        response.status(400).json({ error: `Query state must be one of: ${taskStates.join(', ')}` });
        return;
      }

      state = request.query.state;
    }

    response.json(store.listTasks({ state, limit }));
  });

  app.get('/api/hub/tasks/merged', async (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const limit = parseLimit(request.query.limit, mergedTasksMaximumLimit, mergedTasksMaximumLimit);
    if (limit === undefined) {
      response.status(400).json({ error: 'Query limit must be a positive whole number' });
      return;
    }

    let state: string | undefined;
    if (request.query.state !== undefined) {
      if (typeof request.query.state !== 'string' || !taskStates.includes(request.query.state)) {
        response.status(400).json({ error: `Query state must be one of: ${taskStates.join(', ')}` });
        return;
      }

      state = request.query.state;
    }

    const openEvents = options.readOpenEvents === undefined ? [] : await options.readOpenEvents();
    const taskRows = store.listTasksWithItems({ state, limit });
    if (taskRows.length === limit) {
      diagnostics.warn('hub_list_limit_reached', { state: state ?? 'all', limit, route: 'tasks/merged' });
    }

    response.json(mergeTasks(taskRows, openEvents, state));
  });

  app.post('/api/hub/tasks', (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const body: unknown = request.body;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      response.status(400).json({ error: 'Body must be a JSON object' });
      return;
    }

    const fields = body as Record<string, unknown>;
    if (typeof fields.text !== 'string' || fields.text.trim() === '' || fields.text.length > taskTextMaximumLength) {
      response.status(400).json({ error: `Body text must be 1 to ${taskTextMaximumLength} characters` });
      return;
    }

    if (fields.due !== undefined && fields.due !== null && (typeof fields.due !== 'string' || !dueDatePattern.test(fields.due) || Number.isNaN(new Date(fields.due).getTime()) || new Date(fields.due).toISOString().slice(0, 10) !== fields.due)) {
      response.status(400).json({ error: 'Body due must be a date as YYYY-MM-DD' });
      return;
    }

    response.status(201).json(store.insertManualTask({ text: fields.text, due: (fields.due as string | null | undefined) ?? null, now: (options.now ?? (() => new Date()))() }));
  });

  app.patch('/api/hub/tasks/:id', (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const body: unknown = request.body;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      response.status(400).json({ error: 'Body must be a JSON object' });
      return;
    }

    const fields = body as Record<string, unknown>;
    if (typeof fields.state !== 'string' || !taskStates.includes(fields.state)) {
      response.status(400).json({ error: `Body state must be one of: ${taskStates.join(', ')}` });
      return;
    }

    let snoozeUntil: string | null = null;
    if (fields.state === 'snoozed') {
      const snoozeTime = typeof fields.snoozeUntil === 'string' ? new Date(fields.snoozeUntil) : new Date(Number.NaN);
      if (Number.isNaN(snoozeTime.getTime())) {
        response.status(400).json({ error: 'Body snoozeUntil must be an ISO date time when state is snoozed' });
        return;
      }

      snoozeUntil = snoozeTime.toISOString();
    }

    const task = store.patchTask(request.params.id, { state: fields.state, snoozeUntil });
    if (task === undefined) {
      response.status(404).json({ error: 'Task not found' });
      return;
    }

    response.json(task);
  });

  app.get('/api/hub/meetings', async (_request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const now = (options.now ?? (() => new Date()))();
    const timeZone = (await options.readSettings()).workHours.timeZone;
    const todayText = toLocalDateText(now, timeZone);
    const since = toLocalMidnightIso(addDaysToDateText(todayText, -agendaPastDays), timeZone);
    const until = toLocalMidnightIso(addDaysToDateText(todayText, agendaFutureDays), timeZone);
    const events = store.listItems({ source: calendarSource, since, until, limit: meetingsListLimit });
    const notesRows = store.listItems({ source: notesSource, since, until, limit: meetingsListLimit });
    for (const [source, rows] of [[calendarSource, events], [notesSource, notesRows]] as const) {
      if (rows.length === meetingsListLimit) {
        diagnostics.warn('hub_list_limit_reached', { source, limit: meetingsListLimit, route: 'meetings' });
      }
    }

    response.json(buildAgenda(events, notesRows, now, timeZone));
  });

  app.post('/api/hub/refresh', async (request, response) => {
    const hubRefresh = options.hubRefresh;
    if (options.storeHolder.store === undefined || hubRefresh === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const body = request.body ?? {};
    if (!allowedTriggers.includes(body.trigger)) {
      response.status(400).json({ error: `Body trigger must be one of: ${allowedTriggers.join(', ')}` });
      return;
    }

    if (body.trigger === 'view' && !(await options.readSettings()).isEnabled) {
      response.status(409).json({ error: 'hub is disabled' });
      return;
    }

    const sources = body.sources;
    if (sources !== undefined && (!Array.isArray(sources) || sources.length === 0 || sources.some(source => !hubRefresh.sourceNames.includes(source)))) {
      response.status(400).json({ error: `Body sources must be a non-empty list of: ${hubRefresh.sourceNames.join(', ')}` });
      return;
    }

    const answer = hubRefresh.refresh({ trigger: body.trigger, sources });
    response.status(answer.isFloored ? 200 : 202).json(answer);
  });

  app.get('/api/hub/runs', (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const limit = parseLimit(request.query.limit, runsDefaultLimit, runsMaximumLimit);
    if (limit === undefined) {
      response.status(400).json({ error: 'Query limit must be a positive whole number' });
      return;
    }

    response.json(store.listRuns(limit));
  });

  app.get('/api/hub/counts', async (_request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    if (!(await options.readSettings()).isEnabled) {
      response.json({ newAsks: [] });
      return;
    }

    response.json({ newAsks: store.countNewAsks() });
  });

  app.patch('/api/hub/threads/:source/:threadId', (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const body = request.body;
    if (typeof body === 'object' && body !== null && !Array.isArray(body) && (body as Record<string, unknown>).kindOverride !== undefined) {
      response.status(400).json({ error: 'Body kindOverride is not allowed on a thread' });
      return;
    }

    const validation = validatePatch(body, (options.now ?? (() => new Date()))());
    if ('error' in validation) {
      response.status(400).json({ error: validation.error });
      return;
    }

    if (validation.patch.state === undefined) {
      response.status(400).json({ error: 'Body state is required' });
      return;
    }

    const untilTime = typeof body.untilTime === 'string' ? new Date(body.untilTime) : new Date(Number.NaN);
    if (Number.isNaN(untilTime.getTime())) {
      response.status(400).json({ error: 'Body untilTime must be an ISO date time' });
      return;
    }

    const updatedCount = store.patchThread(
      request.params.source,
      request.params.threadId,
      { state: validation.patch.state, snoozeUntil: validation.patch.snoozeUntil ?? null },
      untilTime.toISOString(),
    );
    response.json({ updatedCount });
  });

  app.patch('/api/hub/links', (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const body: unknown = request.body;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      response.status(400).json({ error: 'Body must be a JSON object' });
      return;
    }

    const fields = body as Record<string, unknown>;
    const keyNames = ['source', 'externalId', 'targetKind', 'targetId'];
    const missingName = keyNames.find(keyName => typeof fields[keyName] !== 'string' || fields[keyName] === '');
    if (missingName !== undefined) {
      response.status(400).json({ error: `Body ${missingName} must be a non-empty string` });
      return;
    }

    if (typeof fields.status !== 'string' || !linkPatchStates.includes(fields.status)) {
      response.status(400).json({ error: `Body status must be one of: ${linkPatchStates.join(', ')}` });
      return;
    }

    const link = store.patchLink(
      { source: fields.source as string, externalId: fields.externalId as string, targetKind: fields.targetKind as string, targetId: fields.targetId as string },
      fields.status as 'confirmed' | 'rejected',
    );
    if (link === undefined) {
      response.status(404).json({ error: 'Link not found' });
      return;
    }

    if (link === 'refused') {
      response.status(409).json({ error: 'A rejected link cannot move to another status' });
      return;
    }

    response.json(link);
  });

  app.get('/api/hub/links', (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    if (typeof request.query.source !== 'string' || request.query.source === '') {
      response.status(400).json({ error: 'Query source is required' });
      return;
    }

    const limit = parseLimit(request.query.limit, linksDefaultLimit, linksMaximumLimit);
    if (limit === undefined) {
      response.status(400).json({ error: 'Query limit must be a positive whole number' });
      return;
    }

    let status: string | undefined;
    if (request.query.status !== undefined) {
      if (typeof request.query.status !== 'string' || !linkStates.includes(request.query.status)) {
        response.status(400).json({ error: `Query status must be one of: ${linkStates.join(', ')}` });
        return;
      }

      status = request.query.status;
    }

    response.json(store.listLinksBySource(request.query.source, status, limit));
  });

  app.get('/api/hub/links/counts', (_request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    response.json({ storyLinks: store.countStoryLinks() });
  });

  app.get('/api/hub/links/story/:id', (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    if (!isStoryId(request.params.id)) {
      response.status(400).json({ error: 'Story id is not valid' });
      return;
    }

    const links = store.listStoryLinks(request.params.id);
    response.json({ confirmed: links.filter(link => link.status === 'confirmed'), suggested: links.filter(link => link.status === 'suggested') });
  });

  registerSearchRoutes(app, options);
}
