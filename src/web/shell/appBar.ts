import { startMeetingPill } from './meetingPill.ts';

const barElement = document.querySelector<HTMLElement>('#app-bar')!;
const bannerElement = document.querySelector<HTMLElement>('#server-banner')!;
const pillElement = document.querySelector<HTMLElement>('#app-bar-pill')!;

let isReachable = true;

function refreshBarVisibility(): void {
  barElement.hidden = bannerElement.hidden && pillElement.hidden;
}

export function setServerReachable(nextIsReachable: boolean, reason: string): void {
  bannerElement.hidden = nextIsReachable;
  bannerElement.textContent = nextIsReachable ? '' : `AiHub server unreachable: ${reason}. Retrying.`;
  refreshBarVisibility();
  if (nextIsReachable === isReachable) {
    return;
  }

  isReachable = nextIsReachable;
  console.info('AiHub app bar: server reachability changed', {
    isReachable: nextIsReachable,
    reason,
    at: new Date().toISOString(),
  });
}

export function setAppBarPill(element: HTMLElement | undefined): void {
  pillElement.replaceChildren(...(element ? [element] : []));
  pillElement.hidden = !element;
  refreshBarVisibility();
}

export function startAppBar(): void {
  refreshBarVisibility();
  startMeetingPill();
}
