import { fetchJsonIfAvailable } from './shared/api.ts';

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

export interface SearchResponse {
  query: string;
  groups: SearchGroup[];
}

export interface SearchRow {
  heading?: string;
  label: string;
  detail: string;
  link: string;
}

type ResolvedLink = { kind: 'route'; hash: string } | { kind: 'external'; url: string };

export function filterCommands<TItem extends { label: string }>(items: TItem[], filterText: string): TItem[] {
  const normalizedText = filterText.trim().toLowerCase();
  return items.filter(item => item.label.toLowerCase().includes(normalizedText));
}

export function toSearchRows(response: SearchResponse | undefined, maximumRows = 20): SearchRow[] {
  const rows: SearchRow[] = [];
  for (const group of response?.groups ?? []) {
    const heading = group.profile === null ? group.group : `${group.group} · ${group.profile}`;
    group.results.forEach((result, resultIndex) => {
      const row: SearchRow = { label: result.title, detail: result.snippet, link: result.link };
      if (resultIndex === 0) {
        row.heading = heading;
      }

      rows.push(row);
    });
  }

  return rows.slice(0, maximumRows);
}

export function resolveLink(link: string): ResolvedLink | undefined {
  if (link.startsWith('#/')) {
    return { kind: 'route', hash: link };
  }

  if (link.startsWith('https:')) {
    return { kind: 'external', url: link };
  }

  return undefined;
}

export async function fetchSearch(queryText: string): Promise<SearchResponse | undefined> {
  return await fetchJsonIfAvailable<SearchResponse>(`/api/hub/search?q=${encodeURIComponent(queryText)}`);
}

export function createLatestOnly(): { next(): number; isLatest(token: number): boolean } {
  let latestToken = 0;
  return {
    next: () => {
      latestToken += 1;
      return latestToken;
    },
    isLatest: token => token === latestToken,
  };
}
