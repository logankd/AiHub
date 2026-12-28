import { fetchJsonIfAvailable, patchJson, postJson } from './api.ts';

export type { MergedTask } from '../../server/tasksMerge.ts';
import type { MergedTask } from '../../server/tasksMerge.ts';
export type { HubItemRow, HubLinkRow, HubTaskRow } from '../../server/hubStore.ts';
import type { HubItemRow, HubLinkRow, HubTaskRow, StoryLinkCount } from '../../server/hubStore.ts';

interface HubItemsQuery {
  source: string;
  state?: string;
  kind?: string;
  limit: number;
}

export interface InboxConfig {
  hub?: { inbox?: { accountAlias?: string } };
}

const defaultInboxAccountAlias = 'default';
const tasksLimit = 1000;
const linksLimit = 1000;
const mergedTasksLimit = 200;

export function readInboxSource(config: InboxConfig): string {
  return `gmail:${config.hub?.inbox?.accountAlias ?? defaultInboxAccountAlias}`;
}

export function listHubItems(query: HubItemsQuery): Promise<HubItemRow[] | undefined> {
  const parameters = new URLSearchParams({ source: query.source, limit: String(query.limit) });
  if (query.state !== undefined) {
    parameters.set('state', query.state);
  }

  if (query.kind !== undefined) {
    parameters.set('kind', query.kind);
  }

  return fetchJsonIfAvailable<HubItemRow[]>(`/api/hub/items?${parameters.toString()}`);
}

export function listHubTasks(): Promise<HubTaskRow[] | undefined> {
  return fetchJsonIfAvailable<HubTaskRow[]>(`/api/hub/tasks?limit=${tasksLimit}`);
}

export function listHubLinks(source: string): Promise<HubLinkRow[] | undefined> {
  return fetchJsonIfAvailable<HubLinkRow[]>(`/api/hub/links?source=${encodeURIComponent(source)}&limit=${linksLimit}`);
}

export function patchHubLink(link: HubLinkRow, status: 'confirmed' | 'rejected'): Promise<Response> {
  return patchJson('/api/hub/links', { source: link.source, externalId: link.externalId, targetKind: link.targetKind, targetId: link.targetId, status });
}

export function readLinkCounts(): Promise<{ storyLinks: StoryLinkCount[] } | undefined> {
  return fetchJsonIfAvailable<{ storyLinks: StoryLinkCount[] }>('/api/hub/links/counts');
}

export function patchHubItem(source: string, externalId: string, body: object): Promise<Response> {
  return patchJson(`/api/hub/items/${encodeURIComponent(source)}/${encodeURIComponent(externalId)}`, body);
}

export function listMergedTasks(state: string | undefined): Promise<MergedTask[] | undefined> {
  const stateQuery = state === undefined ? '' : `&state=${encodeURIComponent(state)}`;
  return fetchJsonIfAvailable<MergedTask[]>(`/api/hub/tasks/merged?limit=${mergedTasksLimit}${stateQuery}`);
}

export function postTask(text: string, due: string | undefined): Promise<Response> {
  return postJson('/api/hub/tasks', due === undefined ? { text } : { text, due });
}

export function patchTask(id: string, body: object): Promise<Response> {
  return patchJson(`/api/hub/tasks/${encodeURIComponent(id)}`, body);
}
