const bannerId = 'server-banner';
const pillId = 'app-bar-pill';

let isReachable = true;
let consecutiveFailures = 0;
let lastUrl = '';

function appBarElement(): HTMLElement | null {
  return document.getElementById('app-bar');
}

function refreshBarVisibility(): void {
  const bar = appBarElement();
  if (!bar) {
    return;
  }

  const banner = document.getElementById(bannerId);
  const pill = document.getElementById(pillId);
  bar.hidden = (banner?.hidden ?? true) && (pill?.hidden ?? true);
}

export function setServerReachable(nextIsReachable: boolean, reason: string): void {
  const banner = document.getElementById(bannerId);
  if (banner) {
    banner.hidden = nextIsReachable;
    banner.textContent = nextIsReachable ? '' : `AiHub server unreachable: ${reason}. Retrying.`;
  }

  refreshBarVisibility();
  if (nextIsReachable === isReachable) {
    return;
  }

  isReachable = nextIsReachable;
  console.info('AiHub app bar: server reachability changed', {
    isReachable: nextIsReachable,
    reason,
    consecutiveFailures,
    lastUrl,
    at: new Date().toISOString()
  });
}

export function setAppBarPill(element: HTMLElement | undefined): void {
  const pill = document.getElementById(pillId);
  if (!pill) {
    return;
  }

  pill.replaceChildren(...(element ? [element] : []));
  pill.hidden = !element;
  refreshBarVisibility();
}

export function startAppBar(): void {
  refreshBarVisibility();
}
