import type { View } from '../shared/types.ts';
import { markCurrentRoute } from './rail.ts';
import { markSectionOpened } from './unread.ts';

export const routes = ['needs', 'today', 'meetings', 'agents', 'stories', 'inbox', 'slack', 'tasks', 'spend', 'settings', 'ledger'] as const;

export type Route = typeof routes[number];

const defaultRoute: Route = 'needs';

let wasDefaulted = false;

export function wasRouteDefaulted(): boolean {
  return wasDefaulted;
}

let registeredViews: View[] = [];
let activeView: View | undefined;

function readRoute(): { route: Route; params: Record<string, string> } {
  const hashText = location.hash.replace(/^#\/?/, '');
  const queryIndex = hashText.indexOf('?');
  const routeText = queryIndex === -1 ? hashText : hashText.slice(0, queryIndex);
  const route = routes.find(candidate => candidate === routeText);
  wasDefaulted = route === undefined;
  if (route === undefined) {
    history.replaceState(null, '', `#/${defaultRoute}`);
    return { route: defaultRoute, params: {} };
  }

  const queryText = queryIndex === -1 ? '' : hashText.slice(queryIndex + 1);
  return { route, params: Object.fromEntries(new URLSearchParams(queryText)) };
}

export function navigate(route: Route, params?: Record<string, string>): void {
  const queryText = params === undefined ? '' : new URLSearchParams(params).toString();
  location.hash = queryText === '' ? `/${route}` : `/${route}?${queryText}`;
}

function applyRoute(): void {
  const { route, params } = readRoute();
  activeView?.hide();
  for (const sectionElement of document.querySelectorAll<HTMLElement>('#views > section')) {
    sectionElement.hidden = sectionElement.dataset.view !== route;
  }

  activeView = registeredViews.find(view => view.route === route);
  markCurrentRoute(route);
  activeView?.show(params);
  void markSectionOpened(route);
  window.dispatchEvent(new Event('resize'));
}

export function startRouter(views: View[]): void {
  registeredViews = views;
  window.addEventListener('hashchange', applyRoute);
  applyRoute();
}

export function getActiveView(): View | undefined {
  return activeView;
}

export function suspendActiveView(): void {
  activeView?.hide();
}

export function resumeActiveView(): void {
  activeView?.show({});
}
