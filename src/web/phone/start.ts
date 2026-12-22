import { createElement } from '../shared/dom.ts';
import { applyTheme, loadTheme, readCachedTheme } from '../shared/theme.ts';
import { startNeedsPoll } from '../shell/needsBadge.ts';
import { installRemoteFetch } from './api.ts';
import { startPhoneLive } from './live.ts';
import { describePairCheckFailure } from './pairStatus.ts';
import { showPairView } from './pairView.ts';
import { isPhonePreview, isRemoteMode } from './remoteMode.ts';
import { registerServiceWorker } from './serviceWorker.ts';
import { mountShell, unmountShell } from './shell.ts';

let isShellMounted = false;

function createPhoneRoot(): HTMLElement {
  document.querySelector<HTMLElement>('#rail')?.setAttribute('hidden', '');
  document.querySelector<HTMLElement>('#views')?.setAttribute('hidden', '');
  const rootElement = createElement('div', 'phone-root');
  rootElement.id = 'phone-root';
  document.body.prepend(rootElement);
  return rootElement;
}

function handleForgotten(): void {
  console.info('AiHub phone: this device was forgotten, so the page reloads on the pair page.');
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#/pair`);
  window.location.reload();
}

function showShell(rootElement: HTMLElement): void {
  if (isShellMounted) {
    return;
  }

  isShellMounted = true;
  mountShell(rootElement, handleForgotten);
}

async function showCurrentPage(rootElement: HTMLElement): Promise<void> {
  if (window.location.hash.startsWith('#/pair') && isRemoteMode()) {
    unmountShell();
    isShellMounted = false;
    showPairView(rootElement, () => {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
      void showCurrentPage(rootElement);
    });
    return;
  }

  if (isShellMounted) {
    return;
  }

  if (isPhonePreview()) {
    console.info('AiHub phone: preview mode, so the phone layout runs against the desk API on this machine.', { meaning: 'a layout aid, not the remote path; typing follows the desk rules' });
    showShell(rootElement);
    startNeedsPoll();
    return;
  }

  const response = await fetch('/api/pair');
  if (response.ok) {
    showShell(rootElement);
    startPhoneLive();
    return;
  }

  if (response.status !== 401) {
    console.warn(`AiHub phone: the pair check was answered with HTTP ${response.status}, so the page shows the status instead of the shell.`);
    rootElement.replaceChildren(createElement('p', 'phone-pair-status', describePairCheckFailure(response.status)));
  }
}

export function startPhone(): void {
  applyTheme(readCachedTheme());
  void loadTheme();
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      void loadTheme();
    }
  });
  if (isPhonePreview()) {
    document.documentElement.dataset.phonePreview = '1';
  }

  const rootElement = createPhoneRoot();
  if (isRemoteMode()) {
    installRemoteFetch(() => {
      window.location.hash = '#/pair';
    });
  }

  registerServiceWorker();
  window.addEventListener('hashchange', () => void showCurrentPage(rootElement));
  void showCurrentPage(rootElement);
}
