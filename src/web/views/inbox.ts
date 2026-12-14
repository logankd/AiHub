import { fetchJsonIfAvailable, postJson, readErrorMessage } from '../shared/api.ts';
import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import { listHubItems, listHubTasks, patchHubItem, readInboxSource } from '../shared/hubApi.ts';
import type { HubItemRow, HubTaskRow, InboxConfig } from '../shared/hubApi.ts';
import { askForSnoozeTime } from '../shared/snooze.ts';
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

function showEmpty(text: string): void {
  snapshotKey = undefined;
  snapshot = undefined;
  visibleRows = [];
  contentElement?.replaceChildren(createEmptyState({ title: 'Inbox', text }));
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
  const [rows, tasks] = await Promise.all([
    listHubItems({ source, state: activeState === 'all' ? undefined : activeState, kind: activeKind, limit: itemsLimit }),
    listHubTasks(),
  ]);
  if (currentLoad !== loadCounter) {
    return;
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

const pollLoop = createPollLoop(load, pollIntervalMilliseconds);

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
    contentElement = createElement('div', 'inbox-content');
    sectionElement.append(toolbar.element, contentElement, createElement('div', 'view-mount'));
  },
  show() {
    isShown = true;
    pollLoop.start();
  },
  hide() {
    isShown = false;
    loadCounter += 1;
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
    archive() {
      const row = findSelectedRow();
      if (row !== undefined) {
        void updateItem(row, { state: 'done' });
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
