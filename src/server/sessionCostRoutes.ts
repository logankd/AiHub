import type { Express, Response } from 'express';
import type { SessionCostEntry } from '../web/shared/types.ts';
import { maximumSessionCostIds } from '../web/shared/routes.ts';
import type { ModelPrice } from './config.ts';
import type { CostSummary } from './cost.ts';
import * as diagnostics from './diagnostics.ts';
import { dropIdleEntries, idleCacheMilliseconds, registerIdleCachePruner } from './idleCaches.ts';
import { readSessionCost } from './sessionTranscript.ts';
import { isConversationId } from './sources/agySource.ts';

type SessionCost = (CostSummary & { tool: 'claude' | 'agy' }) | undefined;

export interface SessionCostRoutesDeps {
  readPrices: () => Promise<Record<string, ModelPrice>>;
  readSessionCost?: (sessionId: string, prices: Record<string, ModelPrice>) => Promise<SessionCost>;
}

const lastRoundedCostBySessionId = new Map<string, { roundedCost: string; seenAt: number }>();

registerIdleCachePruner('sessionCostRoutes.lastRoundedCostBySessionId', nowMilliseconds => dropIdleEntries(
  lastRoundedCostBySessionId,
  entry => nowMilliseconds - entry.seenAt > idleCacheMilliseconds,
  'session cost not polled in the last hour',
));

function refuse(response: Response, query: unknown, reason: string): void {
  diagnostics.detail('session_costs_refused', { query, reason, meaning: 'the chat cost request was refused with a 400 and no transcript was read' });
  response.status(400).json({ error: reason });
}

export function registerSessionCostRoutes(app: Express, deps: SessionCostRoutesDeps): void {
  const readCostOfSession = deps.readSessionCost ?? readSessionCost;

  app.get('/api/session-costs', async (request, response) => {
    const rawIds = request.query.ids;
    if (typeof rawIds !== 'string' || rawIds === '') {
      refuse(response, rawIds, 'Query ids must be a comma separated list of session ids');
      return;
    }

    const ids = [...new Set(rawIds.split(','))];
    if (ids.length > maximumSessionCostIds) {
      refuse(response, rawIds, `Query ids holds ${ids.length} ids, at most ${maximumSessionCostIds} are read per request`);
      return;
    }

    const badId = ids.find(id => !isConversationId(id));
    if (badId !== undefined) {
      refuse(response, rawIds, `Query ids holds "${badId}", which is not a session id (a UUID)`);
      return;
    }

    const startedAt = Date.now();
    const prices = await deps.readPrices();
    const costs: Record<string, SessionCostEntry> = {};
    const tools: Record<string, string> = {};
    let missingCount = 0;
    for (const id of ids) {
      const cost = await readCostOfSession(id, prices);
      if (cost === undefined) {
        costs[id] = { missing: true };
        missingCount += 1;
        continue;
      }

      costs[id] = { tool: cost.tool, costUsd: cost.costUsd ?? null, isEstimated: cost.isEstimated, unpricedModels: cost.unpricedModels, outputTokens: cost.tokens.output };
      tools[id] = cost.tool;
      const roundedCost = cost.costUsd === undefined ? 'unpriced' : cost.costUsd.toFixed(2);
      const previous = lastRoundedCostBySessionId.get(id);
      if (previous !== undefined && previous.roundedCost !== roundedCost) {
        diagnostics.detail('session_cost_changed', { sessionId: id, tool: cost.tool, from: previous.roundedCost, to: roundedCost, meaning: 'the rounded cost shown on this chat tab moved since the last poll' });
      }

      lastRoundedCostBySessionId.set(id, { roundedCost, seenAt: Date.now() });
    }

    diagnostics.detail('session_costs_read', { idCount: ids.length, missingCount, tools, milliseconds: Date.now() - startedAt, meaning: 'the chat tab costs were read one transcript after another' });
    response.json({ costs, generatedAt: new Date().toISOString() });
  });
}
