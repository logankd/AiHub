import type { Express, Request, Response } from 'express';
import * as config from './config.ts';
import * as diagnostics from './diagnostics.ts';
import type { HubRoutesOptions } from './hubRoutes.ts';
import { calendarSource, notesSource, retentionDaysForSource } from './hubStore.ts';
import { itemKind, noteKind, retentionCutoff, searchScopes } from './searchIndex.ts';
import { slackSourcePrefix } from './slackAdapter.ts';
import type { SearchHit } from './searchIndex.ts';

const unavailableError = 'The hub store is not open; see hub_store_failed in the AiHub log';
const defaultLimit = 30;
const maximumLimit = 100;
const maximumQueryLength = 200;
const hubItemsGroup = 'Hub items';
const meetingNotesGroup = 'Meeting notes';
const storyFilesGroup = 'Story files';
const groupNames = [hubItemsGroup, meetingNotesGroup, storyFilesGroup];
const fullTextSyntaxErrorPrefix = 'fts5:';

interface SearchResult {
  kind: string;
  ref: string;
  title: string;
  snippet: string;
  link: string;
  time: string;
}

interface SearchGroup {
  group: string;
  profile: string | null;
  results: SearchResult[];
}

function readGroupName(kind: string): string {
  if (kind === noteKind) {
    return meetingNotesGroup;
  }

  if (kind === itemKind) {
    return hubItemsGroup;
  }

  return storyFilesGroup;
}

function buildResult(hit: SearchHit): SearchResult {
  const result: SearchResult = { kind: hit.kind, ref: hit.ref, title: hit.title, snippet: hit.snippet, link: '', time: hit.time };
  if (hit.kind === itemKind || hit.kind === noteKind) {
    if (hit.url !== null && hit.url.startsWith('https:')) {
      result.link = hit.url;
    } else if (hit.source !== null && hit.source.startsWith(slackSourcePrefix)) {
      result.link = '#/slack';
    } else if (hit.source === calendarSource || hit.source === notesSource) {
      result.link = '#/meetings';
    } else {
      result.link = '#/inbox';
    }

    return result;
  }

  const [storyId] = hit.ref.split('/');
  result.link = `#/stories?story=${storyId}`;
  return result;
}

export function groupHits(hits: SearchHit[]): SearchGroup[] {
  const groupsByKey = new Map<string, SearchGroup>();
  for (const hit of hits) {
    const group = readGroupName(hit.kind);
    const groupKey = `${group}\n${hit.profile ?? '\u0000none'}`;
    let existing = groupsByKey.get(groupKey);
    if (existing === undefined) {
      existing = { group, profile: hit.profile, results: [] };
      groupsByKey.set(groupKey, existing);
    }

    existing.results.push(buildResult(hit));
  }

  return [...groupsByKey.values()].sort((leftGroup, rightGroup) => {
    const groupOrder = groupNames.indexOf(leftGroup.group) - groupNames.indexOf(rightGroup.group);
    if (groupOrder !== 0) {
      return groupOrder;
    }

    if (leftGroup.profile === null || rightGroup.profile === null) {
      return Number(leftGroup.profile === null) - Number(rightGroup.profile === null);
    }

    return leftGroup.profile.localeCompare(rightGroup.profile);
  });
}

function parseLimit(value: unknown): number | undefined {
  if (value === undefined) {
    return defaultLimit;
  }

  const limit = Number(value);
  if (typeof value !== 'string' || !Number.isInteger(limit) || limit < 1) {
    return undefined;
  }

  return Math.min(limit, maximumLimit);
}

async function readConfiguredStoryRoots(): Promise<string[]> {
  return (await config.readConfig()).config.storyRoots;
}

export function createSearchHandler(options: HubRoutesOptions, readStoryRoots: () => Promise<string[]> = readConfiguredStoryRoots) {
  return async function handleSearch(request: Request, response: Response): Promise<void> {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const scope = typeof request.query.scope === 'string' ? request.query.scope : undefined;
    if (request.query.scope !== undefined && (scope === undefined || !searchScopes.includes(scope))) {
      response.status(400).json({ error: `Query scope must be one of: ${searchScopes.join(', ')}` });
      return;
    }

    const queryText = typeof request.query.q === 'string' ? request.query.q.trim() : '';
    if (queryText === '') {
      response.json({ query: '', groups: [], scope });
      return;
    }

    if (queryText.length > maximumQueryLength) {
      response.status(400).json({ error: `Query q must be at most ${maximumQueryLength} characters` });
      return;
    }

    const limit = parseLimit(request.query.limit);
    if (limit === undefined) {
      response.status(400).json({ error: 'Query limit must be a positive whole number' });
      return;
    }

    try {
      await store.search.syncStoryFiles(await readStoryRoots());
    } catch (error) {
      diagnostics.log('search_sync_failed', { error: String(error), meaning: 'the search runs on the index as it is' });
    }

    const now = (options.now ?? (() => new Date()))();
    const settings = await options.readSettings();
    try {
      // The scheduler tick deletes each row at its own source retention; this cutoff only has to admit the longest one (meetings).
      const itemCutoff = retentionCutoff(now, retentionDaysForSource(calendarSource, settings.retentionDays));
      const hits = store.search.search(queryText, { limit, itemCutoff, scope });
      if (scope !== undefined) {
        diagnostics.detail('search_scoped', { scope, hitCount: hits.length });
      }

      response.json({ query: queryText, groups: groupHits(hits), scope });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      diagnostics.log('search_query_failed', { queryLength: queryText.length, scope, error: errorMessage, stack: error instanceof Error ? error.stack : undefined });
      if (errorMessage.startsWith(fullTextSyntaxErrorPrefix)) {
        response.status(400).json({ error: 'The search text could not be used as a query' });
      } else {
        response.status(503).json({ error: 'The search index is unavailable; see search_query_failed in the AiHub log' });
      }
    }
  };
}

export function registerSearchRoutes(
  app: Express,
  options: HubRoutesOptions,
  readStoryRoots: () => Promise<string[]> = readConfiguredStoryRoots,
): void {
  const startupStore = options.storeHolder.store;
  if (startupStore !== undefined) {
    readStoryRoots()
      .then(storyRoots => startupStore.search.syncStoryFiles(storyRoots))
      .catch(error => diagnostics.log('search_startup_sync_failed', { error: String(error), meaning: 'the story files are indexed by the first search instead' }));
  }

  app.get('/api/hub/search', createSearchHandler(options, readStoryRoots));
}
