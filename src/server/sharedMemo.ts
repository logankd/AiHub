import * as diagnostics from './diagnostics.ts';

export function createSharedMemo<Value>(name: string, read: () => Promise<Value>, reuseMilliseconds: number): () => Promise<Value> {
  let cached: { settledAt: number | undefined; promise: Promise<Value> } | undefined;
  return () => {
    if (cached !== undefined && (cached.settledAt === undefined || Date.now() - cached.settledAt < reuseMilliseconds)) {
      return cached.promise;
    }

    const startedAt = performance.now();
    const promise = read().then(value => {
      entry.settledAt = Date.now();

      diagnostics.detail('shared_read_done', { name, durationMilliseconds: Math.round(performance.now() - startedAt), reuseMilliseconds, meaning: 'one fresh heavy read; callers while it runs and within the reuse window after it settles share its result and log nothing' });
      return value;
    });
    const entry: { settledAt: number | undefined; promise: Promise<Value> } = { settledAt: undefined, promise };
    cached = entry;
    promise.catch(() => {
      if (cached === entry) {
        cached = undefined;
      }
    });
    return promise;
  };
}
