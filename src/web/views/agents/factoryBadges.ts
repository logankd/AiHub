import type { WaitEdge } from '../../../server/peerProtocol.ts';
import { postJson, readErrorMessage } from '../../shared/api.ts';
import { showAlert, showConfirm, showForm } from '../../shared/dialog.ts';
import { createElement } from '../../shared/dom.ts';
import type { FactoryAlert, FactoryOverview } from '../../shared/types.ts';

const waitBookkeepingKinds = new Set<string>([
  'wait_registered',
  'wait_cleared',
  'wait_deadlock',
  'wait_target_ended',
]);

const foremanLaunchPath = '/api/factory/foreman/launch';
const foremanLaunchUnavailableMessage = 'Foreman launch is not available on this server yet (restart AiHub to enable it).';
const deadlockOutcome = 'deadlock';
const phoneFailBadgeClass = 'phone-factory-badge is-fail';
const waitShapeSymbol = '◆';
const failShapeSymbol = '■';

interface ForemanLaunchForm extends Record<string, string> {
  folder: string;
  tool: string;
}

interface ForemanSessionEntry<TSession> {
  session: TSession;
  isForeman: boolean;
  parentSessionId: string | undefined;
  isChild: boolean;
}

interface PhoneFactoryStatus {
  roleBadge: 'Foreman' | 'Child' | undefined;
  parentSessionId: string | undefined;
  waitCount: number;
  deadlockCount: number;
  targetEndedCount: number;
  summaryText: string;
}

interface ForemanLaunchOptions {
  defaultFolder: string;
  defaultTool: 'claude' | 'agy';
  folderSuggestions: string[];
  onLaunched: (pid: number) => void;
}

export function groupSessionsByForeman<TSession extends { sessionId?: string; pid?: number; parentSessionId?: string }>(
  sessions: TSession[],
  overview: FactoryOverview | undefined,
): ForemanSessionEntry<TSession>[] {
  const foremanSessionId = overview?.activeForeman?.sessionId;
  const parentByChildId = new Map<string, string>();
  const parentByChildPid = new Map<number, string>();
  if (overview !== undefined) {
    for (const link of overview.childLinks) {
      if (link.childSessionId !== '' && link.parentSessionId !== '' && link.childSessionId !== link.parentSessionId) {
        parentByChildId.set(link.childSessionId, link.parentSessionId);
      }

      if (link.pid !== undefined && link.parentSessionId !== '' && link.childSessionId !== link.parentSessionId) {
        parentByChildPid.set(link.pid, link.parentSessionId);
      }
    }
  }

  function resolveParentSessionId(session: TSession): string | undefined {
    const sessionId = session.sessionId !== undefined && session.sessionId !== '' ? session.sessionId : undefined;
    if (sessionId !== undefined) {
      const byId = parentByChildId.get(sessionId);
      if (byId !== undefined && byId !== sessionId) {
        return byId;
      }
    }

    if (session.pid !== undefined) {
      const byPid = parentByChildPid.get(session.pid);
      if (byPid !== undefined && byPid !== sessionId) {
        return byPid;
      }
    }

    if (session.parentSessionId !== undefined && session.parentSessionId !== '' && session.parentSessionId !== sessionId) {
      return session.parentSessionId;
    }

    return undefined;
  }

  const presentSessionIds = new Set<string>();
  for (const session of sessions) {
    if (session.sessionId !== undefined && session.sessionId !== '') {
      presentSessionIds.add(session.sessionId);
    }
  }

  const childrenByParentId = new Map<string, TSession[]>();
  const deferredSessions = new Set<TSession>();
  for (const session of sessions) {
    const parentSessionId = resolveParentSessionId(session);
    if (parentSessionId === undefined || !presentSessionIds.has(parentSessionId)) {
      continue;
    }

    const siblings = childrenByParentId.get(parentSessionId) ?? [];
    siblings.push(session);
    childrenByParentId.set(parentSessionId, siblings);
    deferredSessions.add(session);
  }

  const orderedEntries: ForemanSessionEntry<TSession>[] = [];
  const emittedSessions = new Set<TSession>();

  function emitWithChildren(session: TSession): void {
    const stack: TSession[] = [session];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (emittedSessions.has(current)) {
        continue;
      }

      emittedSessions.add(current);
      const currentId = current.sessionId !== undefined && current.sessionId !== '' ? current.sessionId : undefined;
      const parentSessionId = resolveParentSessionId(current);
      orderedEntries.push({
        session: current,
        isForeman: currentId !== undefined && currentId === foremanSessionId,
        parentSessionId,
        isChild: parentSessionId !== undefined,
      });

      if (currentId === undefined) {
        continue;
      }

      const children = childrenByParentId.get(currentId);
      if (children === undefined) {
        continue;
      }

      for (let childIndex = children.length - 1; childIndex >= 0; childIndex -= 1) {
        const child = children[childIndex];
        if (!emittedSessions.has(child)) {
          stack.push(child);
        }
      }
    }
  }

  for (const session of sessions) {
    if (deferredSessions.has(session)) {
      continue;
    }

    emitWithChildren(session);
  }

  for (const session of sessions) {
    if (!emittedSessions.has(session)) {
      emitWithChildren(session);
    }
  }

  return orderedEntries;
}

export function filterDisplayCommsItems<TItem extends { kind: string }>(items: TItem[]): TItem[] {
  return items.filter(item => !waitBookkeepingKinds.has(item.kind));
}

export function listStoryWaitEdges(overview: FactoryOverview | undefined, storyId: string | undefined): WaitEdge[] {
  if (overview === undefined || storyId === undefined) {
    return [];
  }

  return overview.waitEdgesByStory[storyId] ?? [];
}

export function listStoryAlerts(overview: FactoryOverview | undefined, storyId: string | undefined): FactoryAlert[] {
  if (overview === undefined || storyId === undefined) {
    return [];
  }

  return overview.alertsByStory[storyId] ?? [];
}

export function describeWaitEdgeBadge(edge: WaitEdge): string {
  return `waiting on ${edge.to}: ${edge.topic}`;
}

export function describeAlertBanner(alert: FactoryAlert): string {
  if (alert.outcome === deadlockOutcome) {
    const cycleText = alert.cycle !== undefined && alert.cycle.length > 0 ? alert.cycle.join(' -> ') : `${alert.from} -> ${alert.to}`;
    return `Deadlock detected (${cycleText}) on ${alert.topic}`;
  }

  const reasonSuffix = alert.reason === undefined || alert.reason === '' ? '' : `: ${alert.reason}`;
  return `Target ended (${alert.to}) while ${alert.from} waited on ${alert.topic}${reasonSuffix}`;
}

export function summarizePhoneFactoryStatus(
  overview: FactoryOverview | undefined,
  sessionId: string | undefined,
  storyId: string | undefined,
  parentSessionId?: string,
  pid?: number,
): PhoneFactoryStatus {
  const normalizedParentSessionId = parentSessionId !== undefined && parentSessionId !== '' && parentSessionId !== sessionId ? parentSessionId : undefined;
  if (overview === undefined) {
    return {
      roleBadge: normalizedParentSessionId !== undefined ? 'Child' : undefined,
      parentSessionId: normalizedParentSessionId,
      waitCount: 0,
      deadlockCount: 0,
      targetEndedCount: 0,
      summaryText: '',
    };
  }

  const isForeman = sessionId !== undefined && sessionId !== '' && overview.activeForeman?.sessionId === sessionId;
  const childLink = overview.childLinks.find(link =>
    (sessionId !== undefined && sessionId !== '' && link.childSessionId === sessionId)
    || (pid !== undefined && link.pid === pid),
  );
  const resolvedParentSessionId = childLink?.parentSessionId ?? normalizedParentSessionId;
  const roleBadge = isForeman ? 'Foreman' : resolvedParentSessionId !== undefined ? 'Child' : undefined;
  const waits = listStoryWaitEdges(overview, storyId);
  const alerts = listStoryAlerts(overview, storyId);
  const deadlockCount = alerts.filter(alert => alert.outcome === deadlockOutcome).length;
  const targetEndedCount = alerts.filter(alert => alert.outcome === 'target_ended').length;
  const summaryParts: string[] = [];
  if (waits.length > 0) {
    summaryParts.push(`waiting: ${waits.length}`);
  }

  if (deadlockCount > 0) {
    summaryParts.push(`deadlock: ${deadlockCount}`);
  }

  if (targetEndedCount > 0) {
    summaryParts.push(`target ended: ${targetEndedCount}`);
  }

  return {
    roleBadge,
    parentSessionId: resolvedParentSessionId,
    waitCount: waits.length,
    deadlockCount,
    targetEndedCount,
    summaryText: summaryParts.join(', '),
  };
}

function isJsonResponse(response: Response): boolean {
  return (response.headers.get('content-type') ?? '').includes('application/json');
}

async function launchForemanTab(options: ForemanLaunchOptions): Promise<void> {
  const form = await showForm<ForemanLaunchForm>('Launch Foreman', [
    { name: 'folder', label: 'Folder', kind: 'text', value: options.defaultFolder, suggestions: options.folderSuggestions, isRequired: true },
    { name: 'tool', label: 'Tool', kind: 'select', options: ['claude', 'agy'], value: options.defaultTool },
  ], { submitLabel: 'Start Foreman' });
  if (form === undefined) {
    return;
  }

  const folder = form.folder.trim().replace(/^"(.*)"$/, '$1');
  const tool = form.tool;
  let response: Response;
  try {
    response = await postJson(foremanLaunchPath, { cwd: folder, tool, force: false });
  } catch (error) {
    await showAlert(`Could not reach ${foremanLaunchPath}: ${String(error)}`);
    return;
  }

  if (!isJsonResponse(response)) {
    await showAlert(foremanLaunchUnavailableMessage);
    return;
  }

  if (response.status === 409) {
    const isConfirmed = await showConfirm('A Foreman session is already active. Launch a replacement Foreman?', { confirmLabel: 'Replace Foreman' });
    if (!isConfirmed) {
      return;
    }

    try {
      response = await postJson(foremanLaunchPath, { cwd: folder, tool, force: true });
    } catch (error) {
      await showAlert(`Could not reach ${foremanLaunchPath}: ${String(error)}`);
      return;
    }

    if (!isJsonResponse(response)) {
      await showAlert(foremanLaunchUnavailableMessage);
      return;
    }
  }

  if (!response.ok) {
    await showAlert(await readErrorMessage(response));
    return;
  }

  const body = await response.json() as { pid?: number };
  if (typeof body.pid === 'number') {
    options.onLaunched(body.pid);
  }
}

export function createForemanLaunchButton(options: ForemanLaunchOptions): HTMLButtonElement {
  const launchButton = createElement('button', 'foreman-launch-button pill-button', 'Foreman') as HTMLButtonElement;
  launchButton.type = 'button';
  launchButton.title = 'Launch a Foreman orchestrator tab';
  launchButton.addEventListener('click', () => {
    void launchForemanTab(options);
  });
  return launchButton;
}

export function createSessionHierarchyBadges(entry: { isForeman: boolean; isChild: boolean; parentSessionId: string | undefined }): HTMLElement[] {
  const badgeElements: HTMLElement[] = [];
  if (entry.isForeman) {
    badgeElements.push(createElement('span', 'tab-badge factory-role-badge is-foreman', 'Foreman'));
  }

  if (entry.isChild) {
    const childBadge = createElement('span', 'tab-badge factory-role-badge is-child', 'child');
    if (entry.parentSessionId !== undefined) {
      childBadge.title = `Child of ${entry.parentSessionId}`;
    }

    badgeElements.push(childBadge);
  }

  return badgeElements;
}

export function createWaitEdgesElement(edges: WaitEdge[]): HTMLElement | undefined {
  if (edges.length === 0) {
    return undefined;
  }

  const listElement = createElement('div', 'factory-wait-list');
  for (const edge of edges) {
    const pillElement = createElement('span', 'factory-wait-pill', `${waitShapeSymbol} ${describeWaitEdgeBadge(edge)}`);
    pillElement.dataset.waitId = edge.waitId;
    pillElement.title = `${edge.from} -> ${edge.to} (${edge.topic})`;
    listElement.append(pillElement);
  }

  return listElement;
}

export function createFactoryAlertsElement(alerts: FactoryAlert[]): HTMLElement | undefined {
  if (alerts.length === 0) {
    return undefined;
  }

  const listElement = createElement('div', 'factory-alert-list');
  listElement.setAttribute('role', 'alert');
  for (const alert of alerts) {
    const outcomeClass = alert.outcome === deadlockOutcome ? 'is-deadlock' : 'is-target-ended';
    const bannerElement = createElement('div', `factory-alert-banner ${outcomeClass}`, `${failShapeSymbol} ${describeAlertBanner(alert)}`);
    bannerElement.dataset.waitId = alert.waitId;
    listElement.append(bannerElement);
  }

  return listElement;
}

export function createPhoneFactoryBadges(status: PhoneFactoryStatus): HTMLElement | undefined {
  if (status.roleBadge === undefined && status.waitCount === 0 && status.deadlockCount === 0 && status.targetEndedCount === 0) {
    return undefined;
  }

  const badgesElement = createElement('div', 'phone-factory-badges');
  if (status.roleBadge === 'Foreman') {
    badgesElement.append(createElement('span', 'phone-factory-badge is-foreman', 'Foreman'));
  } else if (status.roleBadge === 'Child') {
    const childBadge = createElement('span', 'phone-factory-badge is-child', 'child');
    if (status.parentSessionId !== undefined) {
      childBadge.title = `Child of ${status.parentSessionId}`;
    }

    badgesElement.append(childBadge);
  }

  if (status.waitCount > 0) {
    badgesElement.append(createElement('span', 'phone-factory-badge is-wait', `${waitShapeSymbol} waiting: ${status.waitCount}`));
  }

  if (status.deadlockCount > 0) {
    badgesElement.append(createElement('span', phoneFailBadgeClass, `${failShapeSymbol} deadlock: ${status.deadlockCount}`));
  }

  if (status.targetEndedCount > 0) {
    badgesElement.append(createElement('span', phoneFailBadgeClass, `${failShapeSymbol} target ended: ${status.targetEndedCount}`));
  }

  return badgesElement;
}
