import type { ConnectorPlanCall } from './connectorHook.ts';
import * as diagnostics from './diagnostics.ts';
import { htmlToPlainText } from './plainText.ts';
import type { HubItem, ToItemsResult } from './sourceAdapter.ts';

const calendarToolName = 'mcp__claude_ai_Google_Calendar__list_events';
const millisecondsPerDay = 24 * 60 * 60 * 1000;
const hiddenEventTypes = ['outofoffice', 'focustime', 'workinglocation'];
const keptStatuses = ['confirmed', 'tentative'];
const geminiNotesTitle = 'Notes by Gemini';
const geminiDocPathPattern = new RegExp('^/document/d/([A-Za-z0-9_-]+)/');
const badShapeFailure = 'bad_shape';
const maximumAttendees = 200;
const maximumNotesDocIds = 10;

function readZonedDateTimeParts(instant: Date, timeZone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(instant);
  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

export function toLocalDateText(instant: Date, timeZone: string): string {
  const parts = readZonedDateTimeParts(instant, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function addDaysToDateText(dateText: string, dayCount: number): string {
  return new Date(new Date(`${dateText}T00:00:00.000Z`).getTime() + dayCount * millisecondsPerDay).toISOString().slice(0, 10);
}

export function toLocalMidnightIso(dateText: string, timeZone: string): string {
  const guess = new Date(`${dateText}T00:00:00.000Z`);
  let result = guess;
  for (let round = 0; round < 2; round++) {
    const parts = readZonedDateTimeParts(result, timeZone);
    const zonedAsUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
    result = new Date(guess.getTime() - (zonedAsUtc - result.getTime()));
  }

  return result.toISOString();
}

function toUtcIso(moment: { dateTime?: string; date?: string }, timeZone: string): string {
  if (moment.dateTime !== undefined) {
    return new Date(moment.dateTime).toISOString();
  }

  return toLocalMidnightIso(moment.date as string, timeZone);
}

export function buildWindowCall(callId: string, source: string, now: Date, timeZone: string, fromDays: number, toDays: number): ConnectorPlanCall {
  const todayText = toLocalDateText(now, timeZone);
  return {
    callId,
    source,
    tool: calendarToolName,
    pinnedInput: { startTime: `${addDaysToDateText(todayText, fromDays)}T00:00:00`, endTime: `${addDaysToDateText(todayText, toDays)}T00:00:00`, timeZone, orderBy: 'startTime', pageSize: 250 },
  };
}

function isHiddenEvent(event: Record<string, any>): boolean {
  if (typeof event.status === 'string' && !keptStatuses.includes(event.status)) {
    return true;
  }

  const eventType = typeof event.eventType === 'string' ? event.eventType.replace(/[^a-zA-Z]/g, '').toLowerCase() : '';
  if (hiddenEventTypes.includes(eventType)) {
    return true;
  }

  const attendees: Record<string, any>[] = Array.isArray(event.attendees) ? event.attendees : [];
  return attendees.some(attendee => attendee.self === true && attendee.responseStatus === 'declined');
}

export function readHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  try {
    return new URL(value).protocol === 'https:' ? value : undefined;
  } catch {
    return undefined;
  }
}

function readJoinUrl(event: Record<string, any>): string | undefined {
  const entryPoints: Record<string, any>[] = Array.isArray(event.conferenceData?.entryPoints) ? event.conferenceData.entryPoints : [];
  const videoEntryPoint = event.conferenceData?.videoEntryPoint ?? entryPoints.find(entryPoint => entryPoint.entryPointType === 'video');
  const candidates = [videoEntryPoint?.uri, event.conferenceUrl, event.hangoutLink];
  for (const candidate of candidates) {
    const url = readHttpsUrl(candidate);
    if (url !== undefined) {
      return url;
    }
  }

  return undefined;
}

function readDocIdFromUrl(fileUrl: unknown): string | undefined {
  const url = readHttpsUrl(fileUrl);
  if (url === undefined || new URL(url).hostname !== 'docs.google.com') {
    return undefined;
  }

  return geminiDocPathPattern.exec(new URL(url).pathname)?.[1];
}

function readNotesDocIds(event: Record<string, any>): string[] {
  const attachments: Record<string, any>[] = Array.isArray(event.attachments) ? event.attachments : [];
  const docIds: string[] = [];
  for (const attachment of attachments) {
    const docId = attachment.title === geminiNotesTitle ? readDocIdFromUrl(attachment.fileUrl) : undefined;
    if (docId !== undefined && !docIds.includes(docId)) {
      docIds.push(docId);
    }
  }

  return docIds.slice(0, maximumNotesDocIds);
}

function toPerson(person: Record<string, any> | undefined): { email?: string; name?: string } {
  return { email: person?.email, name: person?.displayName };
}

function toItem(event: Record<string, any>, timeZone: string): HubItem {
  const attendees: Record<string, any>[] = Array.isArray(event.attendees) ? event.attendees : [];
  const description = typeof event.description === 'string' ? htmlToPlainText(event.description) : undefined;
  const endAt = toUtcIso(event.end, timeZone);
  return {
    externalId: event.id,
    threadId: event.recurringEventId,
    title: event.summary,
    sender: event.organizer?.email,
    time: toUtcIso(event.start, timeZone),
    text: [description, event.location, `Ends ${endAt}`].filter(part => part !== undefined && part !== '').join('\n'),
    url: event.htmlLink,
    kind: 'event',
    endAt,
    details: {
      isAllDay: event.start.date !== undefined,
      organizer: toPerson(event.organizer),
      attendeeCount: attendees.length,
      attendees: attendees.slice(0, maximumAttendees).map(toPerson),
      joinUrl: readJoinUrl(event),
      location: event.location,
      notesDocIds: readNotesDocIds(event),
    },
  };
}

export function mapCalendarEvents(rawResult: string, timeZone: string, options: { onUntitled: 'throw' | 'skip' }): ToItemsResult {
  let parsed: Record<string, any>;
  try {
    parsed = JSON.parse(rawResult);
  } catch {
    throw new SyntaxError('not_json');
  }

  const events = parsed.events as Record<string, any>[] | undefined;
  if (!Array.isArray(events) || events.some(event => event.start === undefined || event.end === undefined)) {
    throw new Error(badShapeFailure);
  }

  const items: HubItem[] = [];
  let untitledCount = 0;
  for (const event of events) {
    if (isHiddenEvent(event)) {
      continue;
    }

    if (typeof event.summary !== 'string') {
      if (options.onUntitled === 'throw') {
        throw new Error(badShapeFailure);
      }

      untitledCount++;
      continue;
    }

    items.push(toItem(event, timeZone));
  }

  if (untitledCount > 0) {
    diagnostics.log('hub_calendar_untitled_skipped', { count: untitledCount, action: 'events without a title are left out; the rest of the window is stored' });
  }

  return { items, hasNextPage: typeof parsed.nextPageToken === 'string' };
}
