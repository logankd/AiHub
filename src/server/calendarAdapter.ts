import { createConnectorAdapter } from './sourceAdapter.ts';
import type { HubItem } from './sourceAdapter.ts';

const calendarToolName = 'mcp__claude_ai_Google_Calendar__list_events';
const millisecondsPerDay = 24 * 60 * 60 * 1000;
const lookAheadDays = 7;

function readZonedDateTimeParts(instant: Date, timeZone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(instant);
  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

function toLocalDateText(instant: Date, timeZone: string): string {
  const parts = readZonedDateTimeParts(instant, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function toLocalMidnightIso(dateText: string, timeZone: string): string {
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

export const calendarAdapter = createConnectorAdapter({
  source: 'calendar',

  planCalls(_since, now, timeZone) {
    const startDate = toLocalDateText(now, timeZone);
    const endDate = new Date(new Date(`${startDate}T00:00:00.000Z`).getTime() + lookAheadDays * millisecondsPerDay).toISOString().slice(0, 10);
    return [
      {
        callId: 'calendar-1',
        source: 'calendar',
        tool: calendarToolName,
        pinnedInput: { startTime: `${startDate}T00:00:00`, endTime: `${endDate}T00:00:00`, timeZone, orderBy: 'startTime', pageSize: 250 },
      },
    ];
  },

  toItems(rawResult, timeZone) {
    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(rawResult);
    } catch {
      throw new SyntaxError('not_json');
    }

    const events = parsed.events as Record<string, any>[] | undefined;
    if (!Array.isArray(events) || events.some(event => event.start === undefined || event.end === undefined)) {
      throw new Error('bad_shape');
    }

    const items: HubItem[] = events.map(event => ({
      externalId: event.id,
      threadId: event.recurringEventId,
      title: event.summary,
      sender: event.organizer?.email,
      time: toUtcIso(event.start, timeZone),
      text: [event.description, event.location, `Ends ${toUtcIso(event.end, timeZone)}`].filter(part => part !== undefined).join('\n'),
      url: event.htmlLink,
      kind: 'event',
    }));
    return { items, hasNextPage: typeof parsed.nextPageToken === 'string' };
  },
});
