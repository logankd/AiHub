import type { Express } from 'express';
import type { HubSettings } from './config.ts';
import type { HubRefresh } from './hubRefresh.ts';
import type { HubStore } from './hubStore.ts';

export interface HubRoutesOptions {
  storeHolder: { store: HubStore | undefined };
  hubRefresh: HubRefresh | undefined;
  readSettings: () => Promise<HubSettings>;
}

const unavailableError = 'The hub store is not open; see hub_store_failed in the AiHub log';
const allowedTriggers = ['manual', 'view'];
const itemsDefaultLimit = 200;
const itemsMaximumLimit = 1000;
const runsDefaultLimit = 20;
const runsMaximumLimit = 200;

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

    const source = typeof request.query.source === 'string' ? request.query.source : undefined;
    response.json(store.listItems({ source, since, limit }));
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

    response.status(202).json(hubRefresh.refresh({ trigger: body.trigger, sources }));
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
}
