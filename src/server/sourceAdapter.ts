import type { HubSettings } from './config.ts';
import type { ConnectorPlanCall } from './connectorHook.ts';
import type { ConnectorRunResult } from './connectorRun.ts';
import type { HubStore, ReplaceWindow } from './hubStore.ts';

export type RawResult = string;

export interface HubItem {
  source?: string;
  externalId: string;
  threadId?: string;
  title: string;
  sender?: string;
  time?: string;
  text?: string;
  url?: string;
  kind: string;
  endAt?: string;
  details?: Record<string, unknown>;
}

export interface ToItemsResult {
  items: HubItem[];
  hasNextPage: boolean;
  replaceWindow?: ReplaceWindow;
}

export interface ToItemsContext {
  call?: ConnectorPlanCall;
  settings?: HubSettings;
  meetingTitles?: string[];
}

interface FollowUpContext {
  results: { call: ConnectorPlanCall; rawResult: RawResult }[];
  now: Date;
  timeZone: string;
  listItems: HubStore['listItems'];
}

export interface FetchContext {
  now: Date;
  timeZone: string;
  runConnector: (calls: ConnectorPlanCall[]) => Promise<ConnectorRunResult>;
}

export interface SourceAdapter {
  source: string;
  fetchSince(since: Date, context: FetchContext): Promise<RawResult[]>;
  toItems(rawResult: RawResult, timeZone: string, context?: ToItemsContext): ToItemsResult;
}

export interface ConnectorSourceAdapter extends SourceAdapter {
  minimumIntervalMinutes?: number;
  planCalls(since: Date | undefined, now: Date, timeZone: string): ConnectorPlanCall[];
  planFollowUpCalls?(context: FollowUpContext): ConnectorPlanCall[];
  toFollowUpFailureItem?(call: ConnectorPlanCall, failure: string): HubItem;
}

export interface ConnectorAdapterDefinition {
  source: string;
  minimumIntervalMinutes?: number;
  planFollowUpCalls?(context: FollowUpContext): ConnectorPlanCall[];
  toFollowUpFailureItem?(call: ConnectorPlanCall, failure: string): HubItem;
  planCalls(since: Date | undefined, now: Date, timeZone: string): ConnectorPlanCall[];
  toItems(rawResult: RawResult, timeZone: string, context?: ToItemsContext): ToItemsResult;
}

export function createConnectorAdapter(definition: ConnectorAdapterDefinition): ConnectorSourceAdapter {
  return {
    source: definition.source,
    minimumIntervalMinutes: definition.minimumIntervalMinutes,
    planFollowUpCalls: definition.planFollowUpCalls,
    toFollowUpFailureItem: definition.toFollowUpFailureItem,
    planCalls: definition.planCalls,
    toItems: definition.toItems,
    async fetchSince(since, context) {
      const calls = definition.planCalls(since, context.now, context.timeZone);
      const run = await context.runConnector(calls);
      return calls.flatMap(call => run.results.get(call.callId) ?? []);
    },
  };
}
