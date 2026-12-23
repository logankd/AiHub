import { fetchJsonIfAvailable, patchJson, postJson, readErrorMessage } from '../shared/api.ts';
import { createElement } from '../shared/dom.ts';

interface PlanBullet {
  slot: string;
  text: string;
  link: { kind: 'route' | 'external'; href: string } | null;
}

interface PlanTask {
  id: string;
  text: string;
  due: string | null;
  estimateMinutes: number | null;
  plannedFor: string | null;
}

interface PlanFit {
  plannedMinutes: number;
  freeMinutes: number;
  unestimatedCount: number;
  overflowTaskIds: string[];
}

interface DayPlan {
  day: string;
  nextWorkDay: string;
  timeZone: string;
  fit: PlanFit;
  bullets: PlanBullet[];
  tasks: PlanTask[];
}

interface MorningPlanState {
  day: string;
  step: number;
  isClosed: boolean;
}

export interface MorningPlan {
  element: HTMLElement;
  reload: () => Promise<void>;
}

const storageKey = 'aihub.morningPlan';
const lastStep = 3;
const shownTaskLimit = 30;
const fallbackText = 'The morning plan needs the restarted AiHub';
const unreachablePrefix = 'Could not reach AiHub: ';
const stepTitles =['Brief', 'Pick', 'Fit'];

function readState(day: string): MorningPlanState {
  const freshState: MorningPlanState = { day, step: 1, isClosed: false };
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as Partial<MorningPlanState> | null;
    if (stored === null || stored.day !== day || typeof stored.step !== 'number' || stored.step < 1 || stored.step > lastStep) {
      return freshState;
    }

    return { day, step: stored.step, isClosed: stored.isClosed === true };
  } catch (error) {
    console.warn(`AiHub morning plan: could not read ${storageKey}, starting at step 1: ${String(error)}`);
    return freshState;
  }
}

function writeState(state: MorningPlanState): void {
  localStorage.setItem(storageKey, JSON.stringify(state));
}

function formatMinutes(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) {
    return `${minutes} m`;
  }

  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} m`;
}

function formatDay(dayText: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'short' }).format(new Date(`${dayText}T12:00:00.000Z`));
}

function createBulletElement(bullet: PlanBullet): HTMLElement {
  const itemElement = createElement('li', 'morning-plan-bullet');
  if (bullet.link === null) {
    itemElement.textContent = bullet.text;
    return itemElement;
  }

  const isExternal = bullet.link.kind === 'external';
  const linkElement = createElement('a', 'today-link', bullet.text) as HTMLAnchorElement;
  linkElement.href = bullet.link.href;
  if (isExternal) {
    linkElement.target = '_blank';
    linkElement.rel = 'noopener noreferrer';
  }

  itemElement.append(linkElement);
  return itemElement;
}

export function createMorningPlan(): MorningPlan {
  const element = createElement('div', 'morning-plan-host');
  let plan: DayPlan | undefined;
  let loadedAt = new Date();
  let isShowingAll = false;
  let isLoaded = false;
  let renderedSignature = '';

  function isEditing(): boolean {
    const activeElement = document.activeElement;
    return activeElement instanceof HTMLInputElement && element.contains(activeElement);
  }

  async function refetch(): Promise<void> {
    plan = await fetchJsonIfAvailable<DayPlan>('/api/today/plan');
    loadedAt = new Date();
    isLoaded = true;
    console.debug('AiHub morning plan: loaded', { day: plan?.day ?? null, isAvailable: plan !== undefined, taskCount: plan?.tasks.length ?? 0, bulletCount: plan?.bullets.length ?? 0 });
  }

  function setStep(state: MorningPlanState, step: number, action: 'next' | 'skip' | 'close'): void {
    console.debug('AiHub morning plan: step', { day: state.day, step, action });
    if (action === 'close' || step > lastStep) {
      writeState({ day: state.day, step: lastStep, isClosed: true });
    } else {
      writeState({ day: state.day, step, isClosed: false });
    }

    render();
  }

  function createRowError(rowElement: HTMLElement, message: string): void {
    rowElement.querySelector('.morning-plan-error')?.remove();
    rowElement.append(createElement('span', 'morning-plan-error', message));
  }

  async function patchTask(task: PlanTask, rowElement: HTMLElement, patch: { estimateMinutes?: number | null; plannedFor?: string | null }): Promise<boolean> {
    let status = 0;
    let errorMessage = '';
    try {
      const response = await patchJson(`/api/today/plan/tasks/${encodeURIComponent(task.id)}`, patch);
      status = response.status;
      if (!response.ok) {
        errorMessage = await readErrorMessage(response);
      }
    } catch (error) {
      errorMessage = `${unreachablePrefix}${String(error)}`;
    }

    console.debug('AiHub morning plan: task patched', { id: task.id, estimateMinutes: patch.estimateMinutes, plannedFor: patch.plannedFor, status });
    if (errorMessage !== '') {
      createRowError(rowElement, errorMessage);
      return false;
    }

    await refetch();
    render();
    return true;
  }

  function createTaskRow(currentPlan: DayPlan, task: PlanTask): HTMLElement {
    const rowElement = createElement('div', 'today-row morning-plan-task');
    const checkboxElement = document.createElement('input');
    checkboxElement.type = 'checkbox';
    checkboxElement.checked = task.plannedFor === currentPlan.day;
    checkboxElement.setAttribute('aria-label', `Plan "${task.text}" for today`);
    checkboxElement.addEventListener('change', () => {
      void patchTask(task, rowElement, { plannedFor: checkboxElement.checked ? currentPlan.day : null }).then(isSaved => {
        if (!isSaved) {
          checkboxElement.checked = !checkboxElement.checked;
          console.debug('AiHub morning plan: checkbox reverted after a failed save', { id: task.id, isChecked: checkboxElement.checked });
        }
      });
    });
    const minutesElement = document.createElement('input');
    minutesElement.type = 'number';
    minutesElement.min = '1';
    minutesElement.max = '720';
    minutesElement.className = 'morning-plan-minutes';
    minutesElement.placeholder = 'no estimate';
    minutesElement.value = task.estimateMinutes === null ? '' : String(task.estimateMinutes);
    minutesElement.setAttribute('aria-label', `Estimate in minutes for "${task.text}"`);
    minutesElement.addEventListener('change', () => {
      const trimmed = minutesElement.value.trim();
      void patchTask(task, rowElement, { estimateMinutes: trimmed === '' ? null : Number(trimmed) });
    });
    rowElement.append(checkboxElement, createElement('span', 'today-row-text', task.text), minutesElement, createElement('span', 'today-row-text', 'min'));
    return rowElement;
  }

  function createBriefStep(currentPlan: DayPlan): HTMLElement[] {
    const timeText = new Intl.DateTimeFormat('en-GB', { timeZone: currentPlan.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(loadedAt);
    if (currentPlan.bullets.length === 0) {
      return [createElement('div', 'today-empty', 'Nothing is waiting.'), createElement('div', 'today-slot-note', `Brief as of ${timeText}`)];
    }

    const listElement = createElement('ul', 'morning-plan-bullets');
    listElement.append(...currentPlan.bullets.map(createBulletElement));
    return [listElement, createElement('div', 'today-slot-note', `Brief as of ${timeText}`)];
  }

  function createPickStep(currentPlan: DayPlan): HTMLElement[] {
    if (currentPlan.tasks.length === 0) {
      return [createElement('div', 'today-empty', 'No open tasks')];
    }

    const shownTasks = isShowingAll ? currentPlan.tasks : currentPlan.tasks.slice(0, shownTaskLimit);
    const elements = shownTasks.map(task => createTaskRow(currentPlan, task));
    if (currentPlan.tasks.length > shownTasks.length) {
      const showAllButton = createElement('button', 'pill-button', `Show all ${currentPlan.tasks.length}`);
      showAllButton.addEventListener('click', () => {
        isShowingAll = true;
        render();
      });
      elements.push(showAllButton);
    }

    return elements;
  }

  async function moveOverflow(currentPlan: DayPlan, statusElement: HTMLElement): Promise<void> {
    let status = 0;
    let plannedFor = currentPlan.nextWorkDay;
    let movedCount = 0;
    let errorMessage = '';
    try {
      const response = await postJson('/api/today/plan/move', { taskIds: currentPlan.fit.overflowTaskIds });
      status = response.status;
      if (response.ok) {
        const result = await response.json() as { movedCount: number; plannedFor: string };
        movedCount = result.movedCount;
        plannedFor = result.plannedFor;
      } else {
        errorMessage = await readErrorMessage(response);
      }
    } catch (error) {
      errorMessage = `${unreachablePrefix}${String(error)}`;
    }

    console.debug('AiHub morning plan: moved', { count: movedCount, plannedFor, status });
    if (errorMessage !== '') {
      statusElement.textContent = errorMessage;
      statusElement.className = 'morning-plan-error';
      return;
    }

    await refetch();
    render();
  }

  function createFitStep(currentPlan: DayPlan): HTMLElement[] {
    const fit = currentPlan.fit;
    const isOver = fit.overflowTaskIds.length > 0;
    const unestimatedText = fit.unestimatedCount > 0 ? ` ${fit.unestimatedCount} with no estimate.` : '';
    const summaryText = `Planned ${formatMinutes(fit.plannedMinutes)} into ${formatMinutes(fit.freeMinutes)} free (${isOver ? 'does not fit' : 'fits'} by total free time).${unestimatedText}`;
    const elements = [createElement('div', 'today-row-text', summaryText), createElement('div', 'today-slot-note', 'Declined meetings still count as busy')];
    if (isOver) {
      const statusElement = createElement('span', 'today-row-text');
      const moveButton = createElement('button', 'pill-button', `Move ${fit.overflowTaskIds.length} to ${formatDay(currentPlan.nextWorkDay)}`);
      moveButton.addEventListener('click', () => {
        void moveOverflow(currentPlan, statusElement);
      });
      elements.push(moveButton, statusElement);
    }

    return elements;
  }

  function createStepButton(label: string, onClick: () => void, className = 'pill-button'): HTMLElement {
    const buttonElement = createElement('button', className, label);
    buttonElement.addEventListener('click', onClick);
    return buttonElement;
  }

  function render(): void {
    renderedSignature = String(JSON.stringify(plan));
    if (!isLoaded) {
      renderedSignature = '';
      element.replaceChildren();
      return;
    }

    if (plan === undefined) {
      element.replaceChildren(createElement('div', 'today-slot-note morning-plan-fallback', fallbackText));
      return;
    }

    const currentPlan = plan;
    const state = readState(currentPlan.day);
    if (state.isClosed) {
      const reopenButton = createElement('button', 'today-link morning-plan-reopen', 'Plan the day');
      reopenButton.addEventListener('click', () => {
        console.debug('AiHub morning plan: step', { day: state.day, step: 1, action: 'next' });
        writeState({ day: state.day, step: 1, isClosed: false });
        render();
      });
      element.replaceChildren(reopenButton);
      return;
    }

    const panelElement = createElement('section', 'today-slot morning-plan');
    panelElement.append(createElement('h3', 'today-slot-title', `Morning plan: step ${state.step} of ${lastStep}, ${stepTitles[state.step - 1]}`));
    const bodyElements = state.step === 1 ? createBriefStep(currentPlan) : state.step === 2 ? createPickStep(currentPlan) : createFitStep(currentPlan);
    panelElement.append(...bodyElements);
    const actionsElement = createElement('div', 'morning-plan-actions');
    const isLast = state.step === lastStep;
    actionsElement.append(
      createStepButton('Skip', () => setStep(state, state.step + 1, 'skip')),
      createStepButton(isLast ? 'Done' : 'Next', () => setStep(state, state.step + 1, 'next'), 'pill-button is-primary'),
      createStepButton('Not today ✕', () => setStep(state, state.step, 'close'), 'ghost-button'),
    );
    panelElement.append(actionsElement);
    element.replaceChildren(panelElement);
  }

  async function reload(): Promise<void> {
    if (isEditing()) {
      console.debug('AiHub morning plan: reload skipped, an input has focus');
      return;
    }

    await refetch();
    if (isEditing()) {
      return;
    }

    const signature = String(JSON.stringify(plan));
    if (signature === renderedSignature) {
      console.debug('AiHub morning plan: reload skipped, the plan is unchanged');
      return;
    }

    render();
  }

  return { element, reload };
}
