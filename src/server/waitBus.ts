type WaitOutcome = 'woken' | 'timeout' | 'aborted';

export interface WaitSubscription {
  wait(timeoutMilliseconds: number, signal: AbortSignal): Promise<WaitOutcome>;
  close(): void;
}

export function storyRecipientWaitKey(story: string, recipient: string): string {
  return `story:${story}:${recipient}`;
}

export function createWaitBus() {
  const waitersByKey = new Map<string, Set<() => void>>();

  function subscribe(key: string): WaitSubscription {
    let isNotified = false;
    let isClosed = false;
    let wakePending: (() => void) | undefined;
    const onNotify = () => {
      isNotified = true;
      wakePending?.();
    };
    const waiters = waitersByKey.get(key) ?? new Set<() => void>();
    waitersByKey.set(key, waiters);
    waiters.add(onNotify);

    function close(): void {
      if (isClosed) {
        return;
      }

      isClosed = true;
      waiters.delete(onNotify);
      if (waiters.size === 0) {
        waitersByKey.delete(key);
      }
    }

    function wait(timeoutMilliseconds: number, signal: AbortSignal): Promise<WaitOutcome> {
      if (isNotified) {
        isNotified = false;
        return Promise.resolve('woken');
      }

      if (signal.aborted) {
        return Promise.resolve('aborted');
      }

      if (timeoutMilliseconds <= 0) {
        return Promise.resolve('timeout');
      }

      return new Promise(resolve => {
        const finish = (outcome: WaitOutcome) => {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          wakePending = undefined;
          if (outcome === 'woken') {
            isNotified = false;
          }

          resolve(outcome);
        };
        const onAbort = () => finish('aborted');
        const timer = setTimeout(() => finish('timeout'), timeoutMilliseconds);
        wakePending = () => finish('woken');
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }

    return { wait, close };
  }

  function notify(key: string): number {
    const waiters = waitersByKey.get(key);
    if (waiters === undefined || waiters.size === 0) {
      return 0;
    }

    const targets = [...waiters];
    for (const wake of targets) {
      wake();
    }

    return targets.length;
  }

  function countWaiters(key: string): number {
    return waitersByKey.get(key)?.size ?? 0;
  }

  return { subscribe, notify, countWaiters };
}
