import type { ConnectorPlanCall } from './connectorHook.ts';
import type { ConnectorRunResult } from './connectorRun.ts';

export type RawResult = string;

export interface HubItem {
  externalId: string;
  threadId?: string;
  title: string;
  sender?: string;
  time: string;
  text?: string;
  url?: string;
  kind: string;
}

export interface ToItemsResult {
  items: HubItem[];
  hasNextPage: boolean;
}

export interface FetchContext {
  now: Date;
  timeZone: string;
  runConnector: (calls: ConnectorPlanCall[]) => Promise<ConnectorRunResult>;
}

export interface SourceAdapter {
  source: string;
  fetchSince(since: Date, context: FetchContext): Promise<RawResult[]>;
  toItems(rawResult: RawResult, timeZone: string): ToItemsResult;
}

export interface ConnectorSourceAdapter extends SourceAdapter {
  planCalls(since: Date, now: Date, timeZone: string): ConnectorPlanCall[];
}

export interface ConnectorAdapterDefinition {
  source: string;
  planCalls(since: Date, now: Date, timeZone: string): ConnectorPlanCall[];
  toItems(rawResult: RawResult, timeZone: string): ToItemsResult;
}

export function createConnectorAdapter(definition: ConnectorAdapterDefinition): ConnectorSourceAdapter {
  return {
    source: definition.source,
    planCalls: definition.planCalls,
    toItems: definition.toItems,
    async fetchSince(since, context) {
      const calls = definition.planCalls(since, context.now, context.timeZone);
      const run = await context.runConnector(calls);
      return calls.flatMap(call => run.results.get(call.callId) ?? []);
    },
  };
}
