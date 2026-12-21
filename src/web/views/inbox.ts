import type { HubRunRow } from '../../server/hubStore.ts';
import { fetchJsonIfAvailable, postJson, readErrorMessage } from '../shared/api.ts';
import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import { createSkeleton, createSkeletonClock } from '../shared/skeleton.ts';
import { listHubItems, listHubTasks, patchHubItem, readInboxSource } from '../shared/hubApi.ts';
import type { HubItemRow, HubTaskRow, InboxConfig } from '../shared/hubApi.ts';
import { findLastRefreshedAt, formatRefreshedAgo, readFlooredText, startAgoText } from '../shared/refreshedAgo.ts';
import { askForSnoozeTime } from '../shared/snooze.ts';
import { peekSubject } from '../shared/triage.ts';
import type { View } from '../shared/types.ts';
import { createPollLoop } from '../shell/poller.ts';
import { createInboxRow, createToolbar, toSafeUrl } from './inbox/render.ts';
import type { InboxStateChip, InboxToolbar } from './inbox/render.ts';
import { attachAsks, createRowKey, filterInboxRows, moveCursor } from './inbox/rows.ts';
import type { InboxKindChip } from './inbox/rows.ts';

interface InboxSnapshot {
  rows: HubItemRow[];
  tasks: HubTaskRow[];
}

const unavailableText = 'Inbox data is not available';
const pollIntervalMilliseconds = 15000;
const runPollIntervalMilliseconds = 2000;
const itemsLimit = 500;
let toolbar: InboxToolbar | undefined;
let contentElement: HTMLElement | undefined;
let currentSource: string | undefined;
let snapshot: InboxSnapshot | undefined;
let snapshotKey: string | undefined;
let visibleRows: HubItemRow[] = [];
let selectedKey: string | undefined;
let activeState: InboxStateChip = 'new';
let activeKind: InboxKindChip | undefined;
let loadCounter = 0;
let isShown = false;
let agoElement: HTMLElement | undefined;
let lastRefreshedAt: string | undefined;
let stopAgoText: (() => void) | undefined;
const skeletonClock = createSkeletonClock('inbox');

function showEmpty(text: string): void {
  snapshotKey = undefined;
  snapshot = undefined;
  visibleRows = [];
  contentElement?.replaceChildren(createEmptyState({ title: 'Inbox', text }));
  skeletonClock.clear();
}

async function updateItem(row: HubItemRow, body: object): Promise<void> {
  if (toolbar === undefined) {
    return;
  }

  const response = await patchHubItem(row.source, row.externalId, body);
  if (!response.ok) {
    toolbar.statusElement.textContent = `Update failed: ${await readErrorMessage(response)}`;
    return;
  }

  toolbar.statusElement.textContent = '';
  const loadCounterBefore = loadCounter;
  await pollLoop.runNow();
  if (loadCounter === loadCounterBefore) {
    await pollLoop.runNow();
  }
}

async function snoozeItem(row: HubItemRow): Promise<void> {
  const snoozeUntil = await askForSnoozeTime();
  if (snoozeUntil !== undefined) {
    await updateItem(row, { state: 'snoozed', snoozeUntil });
  }
}

function render(): void {
  if (contentElement === undefined || toolbar === undefined || snapshot === undefined) {
    return;
  }

  for (const [chip, chipButton] of toolbar.stateButtons) {
    chipButton.classList.toggle('is-active', chip === activeState);
  }

  for (const [chip, chipButton] of toolbar.kindButtons) {
    chipButton.classList.toggle('is-active', chip === activeKind);
  }

  visibleRows = filterInboxRows(snapshot.rows, { kind: activeKind, isNoiseShown: activeKind === 'noise' });
  const asksByRow = attachAsks(visibleRows, snapshot.tasks);
  const handlers = {
    onPatch: (patchedRow: HubItemRow, body: object) => void updateItem(patchedRow, body),
    onSnooze: (snoozedRow: HubItemRow) => void snoozeItem(snoozedRow),
  };
  const listElement = createElement('div', 'inbox-list');
  if (snapshot.rows.length >= itemsLimit) {
    listElement.append(createElement('div', 'inbox-note', 'Older mail not shown'));
  }

  if (visibleRows.length === 0) {
    listElement.append(createEmptyState({ title: 'Inbox', text: 'No mail in this view' }));
  }

  for (const row of visibleRows) {
    const rowKey = createRowKey(row);
    listElement.append(createInboxRow(row, asksByRow.get(rowKey) ?? [], rowKey === selectedKey, handlers));
  }

  contentElement.replaceChildren(listElement);
  skeletonClock.clear();
}

async function load(): Promise<void> {
  loadCounter += 1;
  const currentLoad = loadCounter;
  const config = await fetchJsonIfAvailable<InboxConfig>('/api/config');
  if (currentLoad !== loadCounter) {
    return;
  }

  if (config === undefined) {
    showEmpty(unavailableText);
    return;
  }

  const source = readInboxSource(config);
  const [rows, tasks, runs] = await Promise.all([
    listHubItems({ source, state: activeState === 'all' ? undefined : activeState, kind: activeKind, limit: itemsLimit }),
    listHubTasks(),
    fetchJsonIfAvailable<HubRunRow[]>('/api/hub/runs?limit=50'),
  ]);
  if (currentLoad !== loadCounter) {
    return;
  }

  if (runs !== undefined) {
    lastRefreshedAt = findLastRefreshedAt(runs, [source]);
    if (agoElement !== undefined) {
      agoElement.textContent = formatRefreshedAgo(lastRefreshedAt, Date.now());
    }
  }

  if (rows === undefined || tasks === undefined) {
    showEmpty(unavailableText);
    return;
  }

  const newKey = JSON.stringify([source, activeState, activeKind, rows, tasks]);
  currentSource = source;
  if (newKey === snapshotKey) {
    return;
  }

  snapshotKey = newKey;
  snapshot = { rows, tasks };
  render();
}

const pollLoop = createPollLoop(load, pollIntervalMilliseconds, ['hub']);

function waitForNextRunPoll(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, runPollIntervalMilliseconds));
}

async function waitForRunToEnd(): Promise<string> {
  while (isShown) {
    await waitForNextRunPoll();
    const runs = await fetchJsonIfAvailable<{ status: string }[]>('/api/hub/runs?limit=1');
    if (runs !== undefined && runs.length > 0 && runs[0].status !== 'running') {
      return runs[0].status;
    }
  }

  return 'hidden';
}

async function refresh(): Promise<void> {
  if (toolbar === undefined || currentSource === undefined) {
    return;
  }

  toolbar.refreshButton.disabled = true;
  toolbar.statusElement.textContent = 'Refreshing';
  const response = await postJson('/api/hub/refresh', { trigger: 'manual', sources: [currentSource] });
  if (!response.ok) {
    toolbar.statusElement.textContent = `Refresh failed: ${await readErrorMessage(response)}`;
    toolbar.refreshButton.disabled = false;
    return;
  }

  const flooredText = await readFlooredText(response);
  if (flooredText !== undefined) {
    toolbar.statusElement.textContent = flooredText;
    toolbar.refreshButton.disabled = false;
    if (isShown) {
      await pollLoop.runNow();
    }

    return;
  }

  const runStatus = await waitForRunToEnd();
  toolbar.statusElement.textContent = runStatus === 'success' || runStatus === 'hidden' ? '' : `Refresh ended as ${runStatus}`;
  toolbar.refreshButton.disabled = false;
  if (isShown) {
    await pollLoop.runNow();
  }
}

function findSelectedRow(): HubItemRow | undefined {
  return visibleRows.find(row => createRowKey(row) === selectedKey);
}

export const inboxView: View = {
  route: 'inbox',
  mount(sectionElement) {
    toolbar = createToolbar({
      onState(stateChip) {
        activeState = stateChip;
        void pollLoop.runNow();
      },
      onKind(kindChip) {
        activeKind = activeKind === kindChip ? undefined : kindChip;
        void pollLoop.runNow();
      },
      onRefresh() {
        void refresh();
      },
    });
    agoElement = createElement('span', 'inbox-status');
    toolbar.refreshButton.after(agoElement);
    contentElement = createElement('div', 'inbox-content');
    contentElement.append(createSkeleton(5, 'inbox'));
    sectionElement.append(toolbar.element, contentElement, createElement('div', 'view-mount'));
  },
  show() {
    skeletonClock.start();
    isShown = true;
    if (agoElement !== undefined) {
      stopAgoText = startAgoText(agoElement, () => lastRefreshedAt);
    }

    pollLoop.start();
  },
  hide() {
    isShown = false;
    loadCounter += 1;
    stopAgoText?.();
    stopAgoText = undefined;
    pollLoop.stop();
  },
  listKeys: {
    move(delta) {
      const nextKey = moveCursor(visibleRows.map(createRowKey), selectedKey, delta);
      if (nextKey === undefined) {
        return;
      }

      selectedKey = nextKey;
      render();
      contentElement?.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
    },
    open() {
      const safeUrl = toSafeUrl(findSelectedRow()?.url ?? null);
      if (safeUrl !== undefined) {
        window.open(safeUrl, '_blank', 'noopener,noreferrer');
      }
    },
    done() {
      const row = findSelectedRow();
      if (row !== undefined) {
        void updateItem(row, { state: 'done' });
      }
    },
    peek() {
      const row = findSelectedRow();
      if (row !== undefined) {
        peekSubject({ kind: 'item', title: row.title, text: row.text ?? row.summary ?? row.title, onDone: () => void pollLoop.runNow() });
      }
    },
    snooze() {
      const row = findSelectedRow();
      if (row !== undefined) {
        void snoozeItem(row);
      }
    },
  },
};
