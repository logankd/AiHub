import { fetchJsonIfAvailable } from '../shared/api.ts';
import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import { createSkeleton, logSkeletonCleared } from '../shared/skeleton.ts';
import type { SpendGroup, SpendReport, StoryPhaseTime, View } from '../shared/types.ts';

interface GroupColumn {
  label: string;
  readValue(group: SpendGroup): string;
}

const rowClassName = 'spend-row';
const noteClassName = 'spend-note';
const orchestratorLabel = 'Orchestrator';
const totalColumn: GroupColumn = { label: 'Total', readValue: group => formatMoney(group.totalUsd) };
const rowsColumn: GroupColumn = { label: 'Rows', readValue: group => String(group.rowCount) };
const dayOptions = [7, 14, 30, 90];
const defaultDays = 14;
const millisecondsPerMinute = 60000;
const minutesPerHour = 60;
const fixedNotes = [
  "Session cost is booked on the day of its session's last run-log event",
  'Stories without a Session: line in state.md are not counted',
];
let contentElement: HTMLElement | undefined;
let selectorElement: HTMLElement | undefined;
let selectedDays = defaultDays;
let loadCounter = 0;

function formatMoney(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

function formatDuration(milliseconds: number): string {
  const totalMinutes = Math.round(milliseconds / millisecondsPerMinute);
  const hours = Math.floor(totalMinutes / minutesPerHour);
  const minutes = totalMinutes % minutesPerHour;
  if (hours === 0) {
    return `${minutes} min`;
  }

  return `${hours} h ${String(minutes).padStart(2, '0')} min`;
}

function createCell(tagName: string, text: string, isNumber: boolean): HTMLElement {
  return createElement(tagName, isNumber ? 'spend-cell spend-number' : 'spend-cell', text);
}

function createTable(headers: string[], rows: HTMLElement[][]): HTMLElement {
  const tableElement = createElement('table', 'spend-table');
  const headerRow = createElement('tr', rowClassName);
  headers.forEach((header, index) => {
    headerRow.append(createCell('th', header, index > 0));
  });
  tableElement.append(headerRow);
  for (const cells of rows) {
    const rowElement = createElement('tr', rowClassName);
    rowElement.append(...cells);
    tableElement.append(rowElement);
  }

  return tableElement;
}

function createSection(title: string, bodyElement: HTMLElement): HTMLElement {
  const sectionElement = createElement('section', 'spend-section');
  sectionElement.append(createElement('h3', 'spend-heading', title), bodyElement);
  return sectionElement;
}

function createGroupTable(title: string, keyLabel: string, groups: SpendGroup[], columns: GroupColumn[]): HTMLElement {
  const rows = groups.map(group => [
    createCell('td', group.key, false),
    ...columns.map(column => createCell('td', column.readValue(group), true)),
  ]);
  return createSection(title, createTable([keyLabel, ...columns.map(column => column.label)], rows));
}

function createDayTable(report: SpendReport): HTMLElement {
  const largestTotal = Math.max(...report.byDay.map(day => day.totalUsd));
  const rows = report.byDay.map(day => {
    const trackElement = createElement('div', 'spend-bar');
    const fillElement = createElement('div', 'spend-bar-fill');
    fillElement.style.width = largestTotal > 0 ? `${(day.totalUsd / largestTotal) * 100}%` : '0%';
    trackElement.append(fillElement);
    const barCell = createCell('td', '', false);
    barCell.append(trackElement);
    return [
      createCell('td', day.key, false),
      createCell('td', formatMoney(day.totalUsd), true),
      barCell,
      createCell('td', formatMoney(day.agentUsd), true),
      createCell('td', formatMoney(day.orchestratorUsd), true),
      createCell('td', formatMoney(day.hubFetchUsd), true),
    ];
  });
  const tableElement = createTable(['Day', totalColumn.label, '', 'Agent', orchestratorLabel, 'Hub fetch'], rows);
  return createSection('By day', tableElement);
}

function createPhaseSection(storyPhases: StoryPhaseTime): HTMLElement {
  const rows = storyPhases.phases.map(phase => [
    createCell('td', phase.phase, false),
    createCell('td', formatDuration(phase.milliseconds), true),
    createCell('td', String(phase.segmentCount), true),
  ]);
  const sectionElement = createSection(`Phase time: ${storyPhases.story}`, createTable(['Phase', 'Time', 'Segments'], rows));
  sectionElement.append(createElement('div', noteClassName, `Not in a counted phase: ${formatDuration(storyPhases.runMilliseconds - storyPhases.countedMilliseconds)}`));
  return sectionElement;
}

function createNotes(report: SpendReport): HTMLElement {
  const notes = report.notes;
  const countedNotes: [number, string][] = [
    [notes.unparsedPhaseEvents, 'phase events not parsed'],
    [notes.unpricedAgents, 'agents without a price'],
    [notes.skippedAgents, 'agents skipped'],
    [notes.missingSessions, 'sessions missing'],
    [notes.unpricedSessionModels, 'session models without a price'],
    [notes.sharedSessions, 'sessions shared between stories'],
  ];
  const lines = countedNotes
    .filter(([count]) => count > 0)
    .map(([count, words]) => `${count} ${words}`);
  if (notes.isFetchRunListCut) {
    lines.push('Hub fetch runs list was cut at its read limit');
  }

  const notesElement = createElement('div', 'spend-notes');
  for (const line of [...lines, ...fixedNotes]) {
    notesElement.append(createElement('div', noteClassName, line));
  }

  return notesElement;
}

function renderReport(report: SpendReport): HTMLElement {
  const reportElement = createElement('div', 'spend-report');
  reportElement.append(
    createElement('div', 'spend-total', `Total ${formatMoney(report.totalUsd)} from ${report.fromDay} to ${report.toDay} (${report.timeZone})`),
    createDayTable(report),
    createGroupTable('By profile', 'Profile', report.byProfile, [
      totalColumn,
      rowsColumn,
    ]),
    createGroupTable('By story', 'Story', report.byStory, [
      { label: 'Agent', readValue: group => formatMoney(group.agentUsd) },
      { label: orchestratorLabel, readValue: group => formatMoney(group.orchestratorUsd) },
      totalColumn,
    ]),
    createGroupTable('By role', 'Role', report.byRole, [
      totalColumn,
      rowsColumn,
    ]),
    createGroupTable('By model', 'Model', report.byModel, [
      totalColumn,
      rowsColumn,
    ]),
  );
  for (const storyPhases of report.phases) {
    reportElement.append(createPhaseSection(storyPhases));
  }

  reportElement.append(createNotes(report));
  return reportElement;
}

function renderSelector(): void {
  if (selectorElement === undefined) {
    return;
  }

  selectorElement.replaceChildren(...dayOptions.map(days => {
    const buttonElement = createElement('button', 'spend-days', `${days} days`) as HTMLButtonElement;
    buttonElement.type = 'button';
    buttonElement.setAttribute('aria-pressed', String(days === selectedDays));
    buttonElement.addEventListener('click', () => {
      selectedDays = days;
      renderSelector();
      void load();
    });
    return buttonElement;
  }));
}

async function load(): Promise<void> {
  if (contentElement === undefined) {
    return;
  }

  loadCounter += 1;
  const currentLoad = loadCounter;
  contentElement.replaceChildren(createSkeleton(5, 'spend'));
  const skeletonStartedAt = performance.now();
  const report = await fetchJsonIfAvailable<SpendReport>(`/api/spend?days=${selectedDays}`);
  if (currentLoad !== loadCounter || contentElement === undefined) {
    return;
  }

  logSkeletonCleared('spend', skeletonStartedAt);

  if (report === undefined) {
    contentElement.replaceChildren(createEmptyState({ title: 'Spend is not available', text: 'Spend could not be loaded. If AiHub was started before the spend route existed, restart it; otherwise see the server log.' }));
    return;
  }

  if (report.totalUsd === 0 && report.phases.length === 0) {
    contentElement.replaceChildren(createEmptyState({ title: 'Spend', text: `No spend in the last ${report.days} days` }));
    return;
  }

  contentElement.replaceChildren(renderReport(report));
}

export const spendView: View = {
  route: 'spend',
  mount(sectionElement) {
    selectorElement = createElement('div', 'spend-selector');
    contentElement = createElement('div', 'spend-content');
    sectionElement.append(selectorElement, contentElement);
    renderSelector();
  },
  show(params) {
    const requestedDays = Number(params.days);
    if (dayOptions.includes(requestedDays)) {
      selectedDays = requestedDays;
    }

    renderSelector();
    void load();
  },
  hide() {
    loadCounter += 1;
  },
};
