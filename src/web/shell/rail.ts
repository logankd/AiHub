import { createElement } from '../shared/dom.ts';
import { routes } from './router.ts';
import type { Route } from './router.ts';

const svgNamespace = 'http://www.w3.org/2000/svg';
const railElement = document.querySelector<HTMLElement>('#rail')!;

export const railLabels: Record<Route, string> = {
  needs: 'Needs you',
  today: 'Today',
  meetings: 'Meetings',
  agents: 'Agents',
  stories: 'Stories',
  inbox: 'Inbox',
  slack: 'Slack',
  tasks: 'Tasks',
  spend: 'Spend',
  settings: 'Settings',
  ledger: 'Feature ledger',
};

const iconPaths: Record<Route, string[]> = {
  needs: ['M6 17V11a6 6 0 0 1 12 0v6', 'M4 17h16', 'M10 20h4'],
  today: ['M12 3v2', 'M12 19v2', 'M3 12h2', 'M19 12h2', 'M7 12a5 5 0 1 0 10 0a5 5 0 1 0 -10 0'],
  meetings: ['M4 6h16v14H4z', 'M4 10h16', 'M8 3v4', 'M16 3v4'],
  agents: ['M5 8h14v10H5z', 'M12 4v4', 'M9 13h.01', 'M15 13h.01'],
  stories: ['M5 4h14v16H5z', 'M9 9h6', 'M9 13h6', 'M9 17h3'],
  inbox: ['M4 13l3-8h10l3 8v6H4z', 'M4 13h5l1 2h4l1-2h5'],
  slack: ['M5 5h14v10H9l-4 4z'],
  tasks: ['M5 6l2 2 3-3', 'M13 7h6', 'M5 14l2 2 3-3', 'M13 15h6'],
  spend: ['M4 20h16', 'M6 20v-6', 'M11 20v-10', 'M16 20v-14'],
  settings: ['M4 7h10', 'M18 7h2', 'M4 17h2', 'M10 17h10', 'M14 5v4', 'M6 15v4'],
  ledger: ['M9 6h11', 'M9 12h11', 'M9 18h11', 'M4 6h.01', 'M4 12h.01', 'M4 18h.01'],
};

function createIcon(route: Route): SVGElement {
  const iconElement = document.createElementNS(svgNamespace, 'svg');
  iconElement.setAttribute('viewBox', '0 0 24 24');
  iconElement.setAttribute('width', '20');
  iconElement.setAttribute('height', '20');
  iconElement.setAttribute('fill', 'none');
  iconElement.setAttribute('stroke', 'currentColor');
  iconElement.setAttribute('stroke-width', '1.8');
  iconElement.setAttribute('stroke-linecap', 'round');
  iconElement.setAttribute('stroke-linejoin', 'round');
  iconElement.setAttribute('aria-hidden', 'true');
  for (const pathData of iconPaths[route]) {
    const pathElement = document.createElementNS(svgNamespace, 'path');
    pathElement.setAttribute('d', pathData);
    iconElement.append(pathElement);
  }

  return iconElement;
}

export function renderRail(): void {
  railElement.replaceChildren(...routes.map(route => {
    const linkElement = createElement('a', 'rail-link') as HTMLAnchorElement;
    linkElement.href = `#/${route}`;
    linkElement.dataset.route = route;
    const badgeElement = createElement('span', 'rail-badge');
    badgeElement.hidden = true;
    linkElement.append(createIcon(route), createElement('span', 'rail-label', railLabels[route]), badgeElement);
    return linkElement;
  }));
}

export function setBadge(route: Route, count: number): void {
  const badgeElement = railElement.querySelector<HTMLElement>(`a[data-route="${route}"] .rail-badge`);
  if (badgeElement === null) {
    return;
  }

  badgeElement.hidden = count <= 0;
  badgeElement.textContent = String(count);
}

export function markCurrentRoute(route: Route): void {
  for (const linkElement of railElement.querySelectorAll<HTMLElement>('a[data-route]')) {
    if (linkElement.dataset.route === route) {
      linkElement.setAttribute('aria-current', 'page');
    } else {
      linkElement.removeAttribute('aria-current');
    }
  }
}
