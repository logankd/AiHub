import * as diagnostics from './diagnostics.ts';

// Small in-memory caches register here, and the hourly registry prune in agents.ts runs them all with one call, so
// memory stays flat over uptimes of several days. Each pruner drops its own idle keys and returns what it did.

export const idleCacheMilliseconds = 60 * 60 * 1000;

export interface IdleCachePruneResult {
  droppedCount: number;
  keptCount: number;
  rule: string;
}

type IdleCachePruner = (nowMilliseconds: number) => IdleCachePruneResult;

const prunersByCacheName = new Map<string, IdleCachePruner>();

export function registerIdleCachePruner(cacheName: string, pruner: IdleCachePruner): void {
  prunersByCacheName.set(cacheName, pruner);
}

// Drops every key whose entry the test calls idle; the map keeps its other entries in their order.
export function dropIdleEntries<TKey, TValue>(entries: Map<TKey, TValue>, isIdle: (value: TValue) => boolean, rule: string): IdleCachePruneResult {
  let droppedCount = 0;
  for (const [key, value] of [...entries]) {
    if (isIdle(value)) {
      entries.delete(key);
      droppedCount += 1;
    }
  }

  return { droppedCount, keptCount: entries.size, rule };
}

// For caches whose keys carry no time: keeps the newest maximumCount keys in insertion order and drops the oldest.
export function capInsertionOrder<TKey>(entries: Map<TKey, unknown> | Set<TKey>, maximumCount: number, rule: string): IdleCachePruneResult {
  let droppedCount = 0;
  for (const key of [...entries.keys()]) {
    if (entries.size <= maximumCount) {
      break;
    }

    entries.delete(key);
    droppedCount += 1;
  }

  return { droppedCount, keptCount: entries.size, rule };
}

export function pruneIdleCaches(trigger: string): void {
  const startedAt = performance.now();
  const nowMilliseconds = Date.now();
  const droppedByCache: Record<string, number> = {};
  const keptByCache: Record<string, number> = {};
  const ruleByCache: Record<string, string> = {};
  const failedByCache: Record<string, string> = {};
  let totalDroppedCount = 0;
  for (const [cacheName, pruner] of prunersByCacheName) {
    try {
      const result = pruner(nowMilliseconds);
      droppedByCache[cacheName] = result.droppedCount;
      keptByCache[cacheName] = result.keptCount;
      ruleByCache[cacheName] = result.rule;
      totalDroppedCount += result.droppedCount;
    } catch (error) {
      failedByCache[cacheName] = String(error);
    }
  }

  diagnostics.log('idle_caches_pruned', {
    trigger,
    cacheCount: prunersByCacheName.size,
    totalDroppedCount,
    droppedByCache,
    keptByCache,
    ruleByCache,
    failedByCache: Object.keys(failedByCache).length > 0 ? failedByCache : undefined,
    idleMinutes: idleCacheMilliseconds / 60_000,
    milliseconds: Math.round(performance.now() - startedAt),
    reason: 'hourly prune of in-memory caches that would otherwise grow with every session, agent or story seen since boot; a dropped key is rebuilt on its next use',
  });
}
