import { readErrorMessage } from '../shared/api.ts';
import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import { createSkeleton, createSkeletonClock } from '../shared/skeleton.ts';
import { listMergedTasks, patchTask, postTask } from '../shared/hubApi.ts';
import type { MergedTask } from '../shared/hubApi.ts';
import { askForSnoozeTime } from '../shared/snooze.ts';
import { peekSubject } from '../shared/triage.ts';
import type { View } from '../shared/types.ts';
import { createPollLoop } from '../shell/poller.ts';
import { moveCursor } from './inbox/rows.ts';
import { createTaskRow, createToolbar, toTaskLink } from './tasks/render.ts';
import type { TasksToolbar } from './tasks/render.ts';
import { filterTaskRows } from './tasks/rows.ts';
import type { TaskSourceChip, TaskStateChip } from './tasks/rows.ts';

const unavailableText = 'Tasks need the restarted AiHub';
const pollIntervalMilliseconds = 15000;
let toolbar: TasksToolbar | undefined;
let contentElement: HTMLElement | undefined;
let allTasks: MergedTask[] = [];
let snapshotKey: string | undefined;
let visibleTasks: MergedTask[] = [];
let selectedId: string | undefined;
let activeState: TaskStateChip = 'open';
let activeSource: TaskSourceChip | undefined;
let loadCounter = 0;
let isAdding = false;
const skeletonClock = createSkeletonClock('tasks');

function showEmpty(text: string): void {
  snapshotKey = undefined;
  allTasks = [];
  visibleTasks = [];
  contentElement?.replaceChildren(createEmptyState({ title: 'Tasks', text }));
  skeletonClock.clear();
}

async function updateTask(task: MergedTask, body: object): Promise<void> {
  if (toolbar === undefined) {
    return;
  }

  const response = await patchTask(task.id, body);
  if (!response.ok) {
    toolbar.statusElement.textContent = `Update failed: ${await readErrorMessage(response)}`;
    return;
  }

  toolbar.statusElement.textContent = '';
  await pollLoop.runNow();
}

async function snoozeTask(task: MergedTask): Promise<void> {
  const snoozeUntil = await askForSnoozeTime();
  if (snoozeUntil !== undefined) {
    await updateTask(task, { state: 'snoozed', snoozeUntil });
  }
}

async function addTask(text: string, due: string | undefined): Promise<void> {
  if (toolbar === undefined || isAdding) {
    return;
  }

  isAdding = true;
  toolbar.addButton.disabled = true;
  try {
    const response = await postTask(text, due);
    if (!response.ok) {
      toolbar.statusElement.textContent = `Add failed: ${await readErrorMessage(response)}`;
      return;
    }

    toolbar.statusElement.textContent = '';
    toolbar.textInput.value = '';
    toolbar.dueInput.value = '';
    await pollLoop.runNow();
  } finally {
    isAdding = false;
    toolbar.addButton.disabled = false;
  }
}

function render(): void {
  if (contentElement === undefined || toolbar === undefined) {
    return;
  }

  for (const [chip, chipButton] of toolbar.stateButtons) {
    chipButton.classList.toggle('is-active', chip === activeState);
  }

  for (const [chip, chipButton] of toolbar.sourceButtons) {
    chipButton.classList.toggle('is-active', (chip === 'all' ? undefined : chip) === activeSource);
  }

  visibleTasks = filterTaskRows(allTasks, { state: activeState, source: activeSource });
  const handlers = {
    onPatch: (patchedTask: MergedTask, body: object) => void updateTask(patchedTask, body),
    onSnooze: (snoozedTask: MergedTask) => void snoozeTask(snoozedTask),
  };
  const listElement = createElement('div', 'inbox-list');
  if (visibleTasks.length === 0) {
    listElement.append(createEmptyState({ title: 'Tasks', text: 'No tasks in this view' }));
  }

  for (const task of visibleTasks) {
    listElement.append(createTaskRow(task, task.id === selectedId, handlers));
  }

  contentElement.replaceChildren(listElement);
  skeletonClock.clear();
}

async function load(): Promise<void> {
  loadCounter += 1;
  const currentLoad = loadCounter;
  const tasks = await listMergedTasks(activeState === 'all' ? undefined : activeState);
  if (currentLoad !== loadCounter) {
    return;
  }

  if (tasks === undefined) {
    showEmpty(unavailableText);
    return;
  }

  const newKey = JSON.stringify(tasks);
  if (newKey === snapshotKey) {
    return;
  }

  snapshotKey = newKey;
  allTasks = tasks;
  render();
}

const pollLoop = createPollLoop(load, pollIntervalMilliseconds, ['hub']);

function findSelectedTask(): MergedTask | undefined {
  return visibleTasks.find(task => task.id === selectedId);
}

export const tasksView: View = {
  route: 'tasks',
  mount(sectionElement) {
    toolbar = createToolbar({
      onAdd(text, due) {
        void addTask(text, due);
      },
      onState(stateChip) {
        activeState = stateChip;
        snapshotKey = undefined;
        void pollLoop.runNow();
      },
      onSource(sourceChip) {
        activeSource = sourceChip;
        render();
      },
    });
    contentElement = createElement('div', 'inbox-content');
    contentElement.append(createSkeleton(5, 'tasks'));
    sectionElement.append(toolbar.element, contentElement, createElement('div', 'view-mount'));
  },
  show() {
    skeletonClock.start();
    pollLoop.start();
  },
  hide() {
    loadCounter += 1;
    pollLoop.stop();
  },
  listKeys: {
    move(delta) {
      const nextId = moveCursor(visibleTasks.map(task => task.id), selectedId, delta);
      if (nextId === undefined) {
        return;
      }

      selectedId = nextId;
      render();
      contentElement?.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
    },
    open() {
      const task = findSelectedTask();
      const taskLink = task === undefined ? undefined : toTaskLink(task);
      if (taskLink === undefined) {
        return;
      }

      if (taskLink.isInternal) {
        window.location.hash = taskLink.href;
        return;
      }

      window.open(taskLink.href, '_blank', 'noopener,noreferrer');
    },
    peek() {
      const task = findSelectedTask();
      if (task !== undefined) {
        peekSubject({ kind: 'task', title: task.sourceLabel, text: task.text, onDone: () => void pollLoop.runNow() });
      }
    },
    done() {
      const task = findSelectedTask();
      if (task !== undefined && !task.isReadOnly && task.state !== 'done') {
        void updateTask(task, { state: 'done' });
      }
    },
    snooze() {
      const task = findSelectedTask();
      if (task !== undefined && !task.isReadOnly && task.state === 'open') {
        void snoozeTask(task);
      }
    },
  },
};
