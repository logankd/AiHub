import type { HubSettings } from './config.ts';
import type { ConnectorPlanCall } from './connectorHook.ts';
import type { HubStore, ReplaceWindow, ThreadDetailInput } from './hubStore.ts';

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

export interface ResumeRange {
  after: string;
  before: string;
  failCount?: number;
}

export interface ToItemsResult {
  items: HubItem[];
  hasNextPage: boolean;
  replaceWindow?: ReplaceWindow;
  resumeRange?: ResumeRange;
  threadDetails?: ThreadDetailInput[];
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
  listItemsWithoutDetails?: HubStore['listItemsWithoutDetails'];
}

export interface SourceAdapter {
  source: string;
  toItems(rawResult: RawResult, timeZone: string, context?: ToItemsContext): ToItemsResult;
}

export interface ConnectorSourceAdapter extends SourceAdapter {
  minimumIntervalMinutes?: number;
  planCalls(since: Date | undefined, now: Date, timeZone: string): ConnectorPlanCall[];
  planFollowUpCalls?(context: FollowUpContext): ConnectorPlanCall[];
  toFollowUpFailureItem?(call: ConnectorPlanCall, failure: string): HubItem;
  reportFollowUpMissing?(call: ConnectorPlanCall, failure: string): void;
}

export interface ConnectorAdapterDefinition {
  source: string;
  minimumIntervalMinutes?: number;
  planFollowUpCalls?(context: FollowUpContext): ConnectorPlanCall[];
  toFollowUpFailureItem?(call: ConnectorPlanCall, failure: string): HubItem;
  reportFollowUpMissing?(call: ConnectorPlanCall, failure: string): void;
  planCalls(since: Date | undefined, now: Date, timeZone: string): ConnectorPlanCall[];
  toItems(rawResult: RawResult, timeZone: string, context?: ToItemsContext): ToItemsResult;
}

export function createConnectorAdapter(definition: ConnectorAdapterDefinition): ConnectorSourceAdapter {
  return {
    source: definition.source,
    minimumIntervalMinutes: definition.minimumIntervalMinutes,
    planFollowUpCalls: definition.planFollowUpCalls,
    toFollowUpFailureItem: definition.toFollowUpFailureItem,
    reportFollowUpMissing: definition.reportFollowUpMissing,
    planCalls: definition.planCalls,
    toItems: definition.toItems,
  };
}
