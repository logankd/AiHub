import { addDaysToDateText, toLocalDateText } from './calendarEvents.ts';
import * as diagnostics from './diagnostics.ts';
import type { HubItemRow } from './hubStore.ts';

export const agendaPastDays = 14;
export const agendaFutureDays = 8;

interface AgendaPerson {
  email?: string;
  name?: string;
}

interface AgendaNotes {
  url: string | null;
  summary?: string;
  nextSteps?: string[];
}

interface AgendaEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  isAllDay: boolean;
  isPast: boolean;
  organizer: AgendaPerson;
  attendeeCount: number;
  attendees: AgendaPerson[];
  joinUrl: string | null;
  location: string | null;
  url: string | null;
  notes?: AgendaNotes;
}

interface AgendaDay {
  date: string;
  events: AgendaEvent[];
}

interface Agenda {
  now: string;
  timeZone: string;
  days: AgendaDay[];
}

export function buildAgenda(events: HubItemRow[], notesRows: HubItemRow[], now: Date, timeZone: string): Agenda {
  const todayText = toLocalDateText(now, timeZone);
  const oldestText = addDaysToDateText(todayText, -agendaPastDays);

  const withoutDetailsCount = [...events, ...notesRows].filter(row => row.details === null).length;
  if (withoutDetailsCount > 0) {
    diagnostics.log('hub_meetings_rows_without_details', { count: withoutDetailsCount, action: 'these rows predate the meetings fields and are left out of the agenda until the next refresh rewrites them' });
  }

  const latestNotesByEventId = new Map<string, HubItemRow>();
  for (const notesRow of notesRows) {
    if (notesRow.details === null) {
      continue;
    }

    const eventId = notesRow.threadId as string;
    const latestRow = latestNotesByEventId.get(eventId);
    if (latestRow === undefined || (notesRow.details as Record<string, string>).modifiedTime > (latestRow.details as Record<string, string>).modifiedTime) {
      latestNotesByEventId.set(eventId, notesRow);
    }
  }

  const eventsByDate = new Map<string, AgendaEvent[]>();
  for (const event of events) {
    if (event.details === null) {
      continue;
    }

    const details = event.details as Record<string, any>;
    const end = event.endAt ?? event.time;
    const isPast = new Date(end).getTime() <= now.getTime();
    const startText = toLocalDateText(new Date(event.time), timeZone);
    const dateText = startText < todayText && !isPast ? todayText : startText;
    if (dateText < oldestText) {
      continue;
    }

    const agendaEvent: AgendaEvent = {
      id: event.externalId,
      title: event.title,
      start: event.time,
      end,
      isAllDay: details.isAllDay,
      isPast,
      organizer: details.organizer,
      attendeeCount: details.attendeeCount,
      attendees: details.attendees,
      joinUrl: details.joinUrl ?? null,
      location: details.location ?? null,
      url: event.url,
    };

    const notesRow = latestNotesByEventId.get(event.externalId);
    if (isPast && notesRow !== undefined) {
      const notesDetails = notesRow.details as Record<string, any>;
      const hasContent = notesDetails.summary !== null || notesDetails.nextSteps.length > 0;
      agendaEvent.notes = hasContent ? { url: notesRow.url, summary: notesDetails.summary, nextSteps: notesDetails.nextSteps } : { url: notesRow.url };
    }

    const dayEvents = eventsByDate.get(dateText) ?? [];
    dayEvents.push(agendaEvent);
    eventsByDate.set(dateText, dayEvents);
  }

  const days = [...eventsByDate.entries()]
    .sort(([leftDate], [rightDate]) => leftDate.localeCompare(rightDate))
    .map(([date, dayEvents]) => ({
      date,
      events: dayEvents.sort((leftEvent, rightEvent) => {
        if (leftEvent.isAllDay !== rightEvent.isAllDay) {
          return leftEvent.isAllDay ? -1 : 1;
        }

        return leftEvent.start.localeCompare(rightEvent.start) || leftEvent.id.localeCompare(rightEvent.id);
      }),
    }));

  return { now: now.toISOString(), timeZone, days };
}
