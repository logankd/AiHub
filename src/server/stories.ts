import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { pathExists } from './asyncFs.ts';
import * as config from './config.ts';
import { dropIdleEntries, idleCacheMilliseconds, registerIdleCachePruner } from './idleCaches.ts';

export interface ParsedState {
  session: string;
  phase: string;
  slice: string;
  gate: string;
  done: string;
  skipped: string;
  next: string;
  openQuestions: string[];
  unparsedLines: string[];
}

export interface StoryState extends ParsedState {
  id: string;
  root: string;
  isDone: boolean;
  hasFindings: boolean;
}

const storyIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const parsedStateByPath = new Map<string, { mtimeMs: number; parsedState: ParsedState; lastSeenAt: number }>();
const sharedStoriesMilliseconds = 1000;
let sharedStories: { takenAt: number; promise: Promise<StoryState[]> } | undefined;

// Every story under a configured root is seen on each scan, so a state.md not seen for an hour was deleted, moved or
// its root was removed from the config. Unchanged stories that are still there are kept, so they are not re-parsed.
registerIdleCachePruner('stories.parsedStateByPath', nowMilliseconds => dropIdleEntries(
  parsedStateByPath,
  entry => nowMilliseconds - entry.lastSeenAt > idleCacheMilliseconds,
  'state.md not seen by a story scan in the last hour',
));

export function isStoryId(value: string): boolean {
  return storyIdPattern.test(value);
}

export function parseState(text: string): ParsedState {
  const fields = new Map<string, string>();
  const openQuestions: string[] = [];
  const unparsedLines: string[] = [];
  let isInOpenQuestions = false;

  for (const line of text.split(/\r?\n/)) {
    if (isInOpenQuestions && line.startsWith('- ')) {
      openQuestions.push(line.slice(2));
      continue;
    }

    isInOpenQuestions = false;
    const fieldMatch = /^([A-Za-z][A-Za-z ]*):\s*(.*)$/.exec(line);
    if (fieldMatch === null) {
      if (line.trim() !== '') {
        unparsedLines.push(line);
      }

      continue;
    }

    const key = fieldMatch[1].toLowerCase();
    if (fields.has(key)) {
      continue;
    }

    fields.set(key, fieldMatch[2]);
    isInOpenQuestions = key === 'open questions';
  }

  return {
    session: fields.get('session') ?? '',
    phase: fields.get('phase') ?? '',
    slice: fields.get('slice') ?? '',
    gate: fields.get('gate') ?? '',
    done: fields.get('done') ?? '',
    skipped: fields.get('skipped') ?? '',
    next: fields.get('next') ?? '',
    openQuestions,
    unparsedLines,
  };
}

export function listStories(): Promise<StoryState[]> {
  if (sharedStories === undefined || Date.now() - sharedStories.takenAt >= sharedStoriesMilliseconds) {
    sharedStories = { takenAt: Date.now(), promise: readStories() };
  }

  return sharedStories.promise;
}

export function clearSharedStories(): void {
  sharedStories = undefined;
}

async function readStories(): Promise<StoryState[]> {
  const { config: currentConfig } = await config.readConfig();
  const stories: StoryState[] = [];

  for (const storyRoot of currentConfig.storyRoots) {
    if (!(await pathExists(storyRoot))) {
      continue;
    }

    const entries = await readdir(storyRoot, { withFileTypes: true });
    for (const entry of entries) {
      const statePath = join(storyRoot, entry.name, 'state.md');
      if (!isStoryId(entry.name) || !entry.isDirectory()) {
        continue;
      }

      let mtimeMs: number;
      try {
        ({ mtimeMs } = await stat(statePath));
      } catch {
        continue;
      }

      let cached = parsedStateByPath.get(statePath);
      if (cached === undefined || cached.mtimeMs !== mtimeMs) {
        cached = { mtimeMs, parsedState: parseState(await readFile(statePath, 'utf8')), lastSeenAt: 0 };
        parsedStateByPath.set(statePath, cached);
      }

      cached.lastSeenAt = Date.now();

      if (cached.parsedState.session === '') {
        continue;
      }

      stories.push({
        ...cached.parsedState,
        id: entry.name,
        root: storyRoot,
        isDone: /^done\b/i.test(cached.parsedState.phase),
        hasFindings: await pathExists(join(storyRoot, entry.name, 'findings.md')),
      });
    }
  }

  return stories;
}

export async function readFindings(storyId: string): Promise<string | undefined> {
  const { config: currentConfig } = await config.readConfig();
  for (const storyRoot of currentConfig.storyRoots) {
    const findingsPath = join(storyRoot, storyId, 'findings.md');
    if (await pathExists(findingsPath)) {
      if (!(await realpath(findingsPath)).startsWith(`${await realpath(storyRoot)}${sep}`)) {
        continue;
      }

      return await readFile(findingsPath, 'utf8');
    }
  }

  return undefined;
}
