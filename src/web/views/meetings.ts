import type { buildAgenda } from '../../server/meetingsAgenda.ts';
import type { HubRunRow } from '../../server/hubStore.ts';
import { fetchJsonIfAvailable, postJson, readErrorMessage } from '../shared/api.ts';
import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import { createSkeleton, createSkeletonClock } from '../shared/skeleton.ts';
import { findLastRefreshedAt, formatRefreshedAgo, readFlooredText, startAgoText } from '../shared/refreshedAgo.ts';
import type { View } from '../shared/types.ts';
import { createPollLoop } from '../shell/poller.ts';
import { parseOpenNotes, serialiseOpenNotes, withNoteOpen } from './meetingNotesState.ts';

type Agenda = ReturnType<typeof buildAgenda>;
type AgendaDay = Agenda['days'][number];
type AgendaEvent = AgendaDay['events'][number];
type AgendaPerson = AgendaEvent['organizer'];
type AgendaNotes = NonNullable<AgendaEvent['notes']>;

const fallbackText = 'Meetings needs the restarted AiHub';
const refetchIntervalMilliseconds = 60000;
const runPollIntervalMilliseconds = 2000;
const millisecondsPerDay = 86400000;
const meetingRunSources = ['calendar', 'notes'];
const openNotesStorageKey = 'aihub.openMeetingNotes';
let contentElement: HTMLElement | undefined;
let refreshButton: HTMLButtonElement | undefined;
let refreshStatusElement: HTMLElement | undefined;
let agoElement: HTMLElement | undefined;
let lastRefreshedAt: string | undefined;
let stopAgoText: (() => void) | undefined;
let loadCounter = 0;
let isShown = false;
const skeletonClock = createSkeletonClock('meetings');

function isAgenda(value: unknown): value is Agenda {
  return typeof value === 'object' && value !== null && Array.isArray((value as { days?: unknown }).days);
}

function toSafeUrl(urlText: string | null): string | undefined {
  if (urlText === null) {
    return undefined;
  }

  try {
    const parsedUrl = new URL(urlText);
    if (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:') {
      return parsedUrl.href;
    }
  } catch {
    return undefined;
  }

  return undefined;
}

function createLinkOrNothing(className: string, label: string, urlText: string | null): HTMLElement | undefined {
  const safeUrl = toSafeUrl(urlText);
  if (safeUrl === undefined) {
    return undefined;
  }

  const linkElement = createElement('a', className, label) as HTMLAnchorElement;
  linkElement.href = safeUrl;
  linkElement.target = '_blank';
  linkElement.rel = 'noopener noreferrer';
  return linkElement;
}

function createLinkOrText(className: string, label: string, urlText: string | null): HTMLElement {
  return createLinkOrNothing(className, label, urlText) ?? createElement('span', className, label);
}

const reportedMissingFields = new Set<string>();

// Calendar rows stored before a details field existed, or written by another path, can lack it; the card
// leaves that part out instead of throwing and blanking the whole agenda.
function reportMissingField(event: AgendaEvent, fieldName: string): void {
  const reportKey = `${event.id}/${fieldName}`;
  if (reportedMissingFields.has(reportKey)) {
    return;
  }

  reportedMissingFields.add(reportKey);
  console.warn(`AiHub meetings: event ${event.id} ("${event.title}") has no usable details.${fieldName}. The card leaves that part out; the next calendar refresh rewrites the row's details.`);
}

function formatPerson(person: AgendaPerson | null | undefined): string {
  return person?.name ?? person?.email ?? 'Unknown';
}

function readAttendees(event: AgendaEvent): AgendaPerson[] {
  if (!Array.isArray(event.attendees)) {
    reportMissingField(event, 'attendees');
    return [];
  }

  return event.attendees.filter(attendee => typeof attendee === 'object' && attendee !== null);
}

function formatTime(event: AgendaEvent, timeZone: string): string {
  if (event.isAllDay) {
    return 'All day';
  }

  const formatter = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false });
  return `${formatter.format(new Date(event.start))} - ${formatter.format(new Date(event.end))}`;
}

function addOneDay(dateText: string): string {
  return new Date(new Date(`${dateText}T00:00:00.000Z`).getTime() + millisecondsPerDay).toISOString().slice(0, 10);
}

function formatDayHeading(dateText: string, todayText: string): string {
  const dayName = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(`${dateText}T00:00:00.000Z`));
  if (dateText === todayText) {
    return `Today, ${dayName}`;
  }

  return dateText === addOneDay(todayText) ? `Tomorrow, ${dayName}` : dayName;
}

function createAttendees(event: AgendaEvent, attendees: AgendaPerson[]): HTMLElement {
  const attendeesElement = createElement('details', 'meetings-attendees');
  attendeesElement.append(createElement('summary', 'meetings-attendees-summary', `${event.attendeeCount} attendees`));
  const listElement = createElement('ul', 'meetings-attendee-list');
  for (const attendee of attendees) {
    listElement.append(createElement('li', 'meetings-attendee', formatPerson(attendee)));
  }

  attendeesElement.append(listElement);
  return attendeesElement;
}

function cleanSummary(summary: string): string {
  return summary.replaceAll('**', '').replace(/ +$/gm, '');
}

function readStoredOpenNotes(): Set<string> {
  try {
    return parseOpenNotes(localStorage.getItem(openNotesStorageKey));
  } catch (error) {
    console.debug(`AiHub meetings: could not read ${openNotesStorageKey} (${(error as Error).message}); every notes block starts closed`);
    return new Set();
  }
}

function storeOpenNote(eventId: string, isOpen: boolean): void {
  try {
    localStorage.setItem(openNotesStorageKey, serialiseOpenNotes(withNoteOpen(readStoredOpenNotes(), eventId, isOpen)));
  } catch (error) {
    console.debug(`AiHub meetings: could not save ${openNotesStorageKey} (${(error as Error).message}); the open state of event ${eventId} is not remembered`);
  }
}

function createNotes(eventId: string, notes: AgendaNotes): HTMLElement {
  const notesElement = createElement('details', 'meetings-notes') as HTMLDetailsElement;
  notesElement.open = readStoredOpenNotes().has(eventId);
  notesElement.addEventListener('toggle', () => storeOpenNote(eventId, notesElement.open));
  notesElement.append(createElement('summary', 'meetings-attendees-summary', 'Notes'));
  if (typeof notes.summary === 'string') {
    notesElement.append(createElement('div', 'meetings-notes-label', 'Summary'), createElement('div', 'meetings-notes-summary', cleanSummary(notes.summary)));
  }

  if (Array.isArray(notes.nextSteps) && notes.nextSteps.length > 0) {
    const stepsElement = createElement('ul', 'meetings-next-steps');
    for (const step of notes.nextSteps) {
      stepsElement.append(createElement('li', 'meetings-next-step', step));
    }

    notesElement.append(createElement('div', 'meetings-notes-label', 'Next steps'), stepsElement);
  }

  const notesLink = createLinkOrNothing('meetings-notes-link', 'Open notes', notes.url);
  if (notesLink !== undefined) {
    notesElement.append(notesLink);
  }

  return notesElement;
}

function createEventCard(event: AgendaEvent, timeZone: string): HTMLElement {
  const cardElement = createElement('div', event.isPast ? 'meetings-event is-past' : 'meetings-event');
  const headerElement = createElement('div', 'meetings-event-header');
  headerElement.append(
    createElement('span', 'meetings-time', formatTime(event, timeZone)),
    createElement('span', 'meetings-title', event.title),
  );
  cardElement.append(headerElement);

  const detailElement = createElement('div', 'meetings-detail');
  if (typeof event.organizer === 'object' && event.organizer !== null) {
    detailElement.append(createElement('span', 'meetings-organizer', `Organizer ${formatPerson(event.organizer)}`));
  } else {
    reportMissingField(event, 'organizer');
  }

  if (typeof event.location === 'string' && event.location !== '') {
    detailElement.append(createLinkOrText('meetings-location', event.location, event.location));
  } else {
    reportMissingField(event, 'location');
  }

  const joinLink = createLinkOrNothing('meetings-join', 'Join', event.joinUrl);
  if (joinLink !== undefined) {
    detailElement.append(joinLink);
  }

  const calendarLink = createLinkOrNothing('meetings-calendar-link', 'Calendar', event.url);
  if (calendarLink !== undefined) {
    detailElement.append(calendarLink);
  }

  cardElement.append(detailElement);
  const attendees = readAttendees(event);
  if (event.attendeeCount > 0) {
    cardElement.append(createAttendees(event, attendees));
  }

  // != null: an older or hand-written row can carry notes: null, which createNotes cannot read.
  if (event.notes != null) {
    cardElement.append(createNotes(event.id, event.notes));
  }

  return cardElement;
}

function createDaySection(day: AgendaDay, todayText: string, timeZone: string): HTMLElement {
  const daySection = createElement('section', 'meetings-day');
  daySection.append(createElement('h3', 'meetings-day-heading', formatDayHeading(day.date, todayText)));
  for (const event of day.events) {
    daySection.append(createEventCard(event, timeZone));
  }

  return daySection;
}

function renderAgenda(agenda: Agenda): HTMLElement {
  const agendaElement = createElement('div', 'meetings-agenda');
  if (agenda.days.length === 0) {
    agendaElement.append(createEmptyState({ title: 'Meetings', text: 'No meetings in this window' }));
    return agendaElement;
  }

  const todayText = new Intl.DateTimeFormat('en-CA', { timeZone: agenda.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(agenda.now));
  for (const day of agenda.days.filter(agendaDay => agendaDay.date >= todayText)) {
    agendaElement.append(createDaySection(day, todayText, agenda.timeZone));
  }

  const pastDays = agenda.days.filter(agendaDay => agendaDay.date < todayText).reverse();
  if (pastDays.length > 0) {
    const pastGroup = createElement('section', 'meetings-past');
    pastGroup.append(createElement('h2', 'meetings-past-heading', 'Past 14 days'));
    for (const day of pastDays) {
      pastGroup.append(createDaySection(day, todayText, agenda.timeZone));
    }

    agendaElement.append(pastGroup);
  }

  return agendaElement;
}

async function load(): Promise<void> {
  if (contentElement === undefined) {
    return;
  }

  loadCounter += 1;
  const currentLoad = loadCounter;
  const [agenda, runs] = await Promise.all([
    fetchJsonIfAvailable<unknown>('/api/hub/meetings'),
    fetchJsonIfAvailable<HubRunRow[]>('/api/hub/runs?limit=50'),
  ]);
  if (currentLoad !== loadCounter || contentElement === undefined) {
    return;
  }

  if (runs !== undefined) {
    lastRefreshedAt = findLastRefreshedAt(runs, meetingRunSources);
    if (agoElement !== undefined) {
      agoElement.textContent = formatRefreshedAgo(lastRefreshedAt, Date.now());
    }
  }

  if (!isAgenda(agenda)) {
    contentElement.replaceChildren(createEmptyState({ title: 'Meetings', text: fallbackText }));
    skeletonClock.clear();
    return;
  }

  contentElement.replaceChildren(renderAgenda(agenda));
  skeletonClock.clear();
}

const refetchLoop = createPollLoop(load, refetchIntervalMilliseconds, ['hub']);

function waitForNextRunPoll(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, runPollIntervalMilliseconds));
}

async function waitForRunToEnd(): Promise<string> {
  while (isShown) {
    await waitForNextRunPoll();
    const runs = await fetchJsonIfAvailable<HubRunRow[]>('/api/hub/runs?limit=1');
    if (runs !== undefined && runs.length > 0 && runs[0].status !== 'running') {
      return runs[0].status;
    }
  }

  return 'hidden';
}

async function refresh(): Promise<void> {
  if (refreshButton === undefined || refreshStatusElement === undefined) {
    return;
  }

  refreshButton.disabled = true;
  refreshStatusElement.textContent = 'Refreshing';
  const response = await postJson('/api/hub/refresh', { trigger: 'manual' });
  if (!response.ok) {
    refreshStatusElement.textContent = `Refresh failed: ${await readErrorMessage(response)}`;
    refreshButton.disabled = false;
    return;
  }

  const flooredText = await readFlooredText(response);
  if (flooredText !== undefined) {
    refreshStatusElement.textContent = flooredText;
    refreshButton.disabled = false;
    if (isShown) {
      await refetchLoop.runNow();
    }

    return;
  }

  const runStatus = await waitForRunToEnd();
  refreshStatusElement.textContent = runStatus === 'success' || runStatus === 'hidden' ? '' : `Refresh ended as ${runStatus}`;
  refreshButton.disabled = false;
  if (isShown) {
    await refetchLoop.runNow();
  }
}

export const meetingsView: View = {
  route: 'meetings',
  mount(sectionElement) {
    const toolbarElement = createElement('div', 'meetings-toolbar');
    refreshButton = createElement('button', 'meetings-refresh pill-button', 'Refresh') as HTMLButtonElement;
    refreshButton.type = 'button';
    refreshButton.addEventListener('click', () => void refresh());
    refreshStatusElement = createElement('span', 'meetings-refresh-status');
    agoElement = createElement('span', 'meetings-refresh-ago');
    toolbarElement.append(refreshButton, agoElement, refreshStatusElement);
    contentElement = createElement('div', 'meetings-content');
    contentElement.append(createSkeleton(5, 'meetings'));
    sectionElement.append(toolbarElement, contentElement, createElement('div', 'view-mount'));
  },
  show() {
    skeletonClock.start();
    isShown = true;
    if (agoElement !== undefined) {
      stopAgoText = startAgoText(agoElement, () => lastRefreshedAt);
    }

    refetchLoop.start();
  },
  hide() {
    isShown = false;
    loadCounter += 1;
    stopAgoText?.();
    stopAgoText = undefined;
    refetchLoop.stop();
  },
};
