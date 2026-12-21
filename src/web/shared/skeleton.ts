import { createElement } from './dom.ts';

export function createSkeleton(rowCount: number, label: string): HTMLElement {
  const skeletonElement = createElement('div', 'skeleton-rows');
  skeletonElement.setAttribute('role', 'status');
  skeletonElement.setAttribute('aria-busy', 'true');
  skeletonElement.setAttribute('aria-label', `Loading ${label}`);
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    skeletonElement.append(createElement('span', 'skeleton'));
  }

  return skeletonElement;
}

export function logSkeletonCleared(view: string, startedAt: number): void {
  console.debug('AiHub skeleton: cleared', { view, milliseconds: Math.round(performance.now() - startedAt) });
}

export function createSkeletonClock(view: string): { start(): void; clear(): void } {
  let startedAt: number | undefined;
  let isFinished = false;
  return {
    start() {
      if (startedAt === undefined && !isFinished) {
        startedAt = performance.now();
      }
    },
    clear() {
      if (startedAt !== undefined) {
        logSkeletonCleared(view, startedAt);
        startedAt = undefined;
        isFinished = true;
      }
    },
  };
}
