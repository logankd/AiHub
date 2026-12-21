import { openPeek } from '../shared/peek.ts';
import { createElement } from '../shared/dom.ts';
import { registerPeek } from '../shared/triage.ts';
import type { View } from '../shared/types.ts';
import { getNeeds, onNeedsChange } from '../shell/needsBadge.ts';
import { needsView } from '../views/needs.ts';
import { phoneAgentsView } from './agentsView.ts';
import { createMoreView } from './moreView.ts';
import { phoneSearchView } from './searchView.ts';
import { phoneStoriesView } from './storiesView.ts';
import { getUnlockState, onUnlockChange, refreshUnlock } from './unlockClient.ts';

const tabLabels: Record<string, string> = { needs: 'Needs', agents: 'Agents', stories: 'Stories', search: 'Search', more: 'More' };
const defaultRoute = 'needs';
const lockedInputText = 'Unlock to type';

let rootElement: HTMLElement | undefined;
let views: View[] = [];
let activeView: View | undefined;
let peekObserver: MutationObserver | undefined;
let needsCountElement: HTMLElement | undefined;
let stopUnlockListening: (() => void) | undefined;

function readRoute(): { route: string; params: Record<string, string> } {
  const hashText = window.location.hash.replace(/^#\/?/, '');
  const queryIndex = hashText.indexOf('?');
  const pathText = queryIndex === -1 ? hashText : hashText.slice(0, queryIndex);
  const params: Record<string, string> = queryIndex === -1 ? {} : Object.fromEntries(new URLSearchParams(hashText.slice(queryIndex + 1)));
  const [routeText, argumentText] = pathText.split('/');
  const route = views.find(view => view.route === routeText)?.route;
  if (route === undefined) {
    console.info(`AiHub phone: the route "${pathText}" is not a phone page, so the Needs page is shown.`, { meaning: 'desk-only routes and the needs fallback land on Needs instead of a blank page' });
    window.history.replaceState(null, '', `#/${defaultRoute}`);
    return { route: defaultRoute, params: {} };
  }

  if (route === 'agents' && argumentText !== undefined && /^\d{1,9}$/.test(argumentText)) {
    params.pid = argumentText;
  }

  return { route, params };
}

function applyRoute(): void {
  if (window.location.hash.startsWith('#/pair') || rootElement === undefined) {
    return;
  }

  const { route, params } = readRoute();
  activeView?.hide();
  for (const sectionElement of rootElement.querySelectorAll<HTMLElement>('.phone-content > section')) {
    sectionElement.hidden = sectionElement.dataset.view !== route;
  }

  for (const linkElement of rootElement.querySelectorAll<HTMLElement>('.phone-tab')) {
    if (linkElement.dataset.route === route) {
      linkElement.setAttribute('aria-current', 'page');
    } else {
      linkElement.removeAttribute('aria-current');
    }
  }

  activeView = views.find(view => view.route === route);
  activeView?.show(params);
}

function createBar(): HTMLElement {
  const barElement = createElement('nav', 'phone-bar');
  barElement.setAttribute('aria-label', 'Pages');
  for (const view of views) {
    const linkElement = createElement('a', 'phone-tab') as HTMLAnchorElement;
    linkElement.href = `#/${view.route}`;
    linkElement.dataset.route = view.route;
    linkElement.append(createElement('span', 'phone-tab-label', tabLabels[view.route]));
    if (view.route === 'needs') {
      needsCountElement = createElement('span', 'phone-tab-count');
      needsCountElement.hidden = true;
      linkElement.append(needsCountElement);
    }

    barElement.append(linkElement);
  }

  return barElement;
}

function updateNeedsCount(): void {
  if (needsCountElement === undefined) {
    return;
  }

  const count = getNeeds().length;
  needsCountElement.textContent = String(count);
  needsCountElement.hidden = count === 0;
}

function guardPeekInputs(): void {
  const isLocked = !getUnlockState().isUnlocked;
  for (const inputElement of document.querySelectorAll<HTMLInputElement>('dialog.peek input.peek-reason')) {
    if (inputElement.dataset.openPlaceholder === undefined) {
      inputElement.dataset.openPlaceholder = inputElement.placeholder;
    }

    inputElement.disabled = isLocked;
    inputElement.placeholder = isLocked ? lockedInputText : inputElement.dataset.openPlaceholder;
    if (isLocked) {
      inputElement.value = '';
    }
  }
}

export function mountShell(containerElement: HTMLElement, onForgotten: () => void): void {
  if (rootElement !== undefined) {
    return;
  }

  views = [needsView, phoneAgentsView, phoneStoriesView, phoneSearchView, createMoreView(onForgotten)];
  rootElement = createElement('div', 'phone-shell');
  const contentElement = createElement('main', 'phone-content');
  for (const view of views) {
    const sectionElement = document.createElement('section');
    sectionElement.dataset.view = view.route;
    sectionElement.hidden = true;
    contentElement.append(sectionElement);
    view.mount(sectionElement);
  }

  rootElement.append(contentElement, createBar());
  containerElement.replaceChildren(rootElement);
  registerPeek(openPeek);
  peekObserver = new MutationObserver(guardPeekInputs);
  peekObserver.observe(document.body, { childList: true, subtree: true });
  stopUnlockListening = onUnlockChange(guardPeekInputs);
  onNeedsChange(updateNeedsCount);
  window.addEventListener('hashchange', applyRoute);
  void refreshUnlock();
  applyRoute();
}

export function unmountShell(): void {
  if (rootElement === undefined) {
    return;
  }

  window.removeEventListener('hashchange', applyRoute);
  activeView?.hide();
  activeView = undefined;
  peekObserver?.disconnect();
  peekObserver = undefined;
  stopUnlockListening?.();
  stopUnlockListening = undefined;
  rootElement.remove();
  rootElement = undefined;
}
