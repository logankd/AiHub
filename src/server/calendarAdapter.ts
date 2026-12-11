import { buildWindowCall, mapCalendarEvents, toLocalMidnightIso } from './calendarEvents.ts';
import { agendaFutureDays } from './meetingsAgenda.ts';
import { createConnectorAdapter } from './sourceAdapter.ts';
import type { ToItemsContext } from './sourceAdapter.ts';

const calendarSource = 'calendar';

function readReplaceWindow(context: ToItemsContext | undefined, timeZone: string) {
  const pinnedInput = context?.call?.pinnedInput;
  if (typeof pinnedInput?.startTime !== 'string' || typeof pinnedInput.endTime !== 'string') {
    return undefined;
  }

  return {
    source: calendarSource,
    fromTime: toLocalMidnightIso(pinnedInput.startTime.slice(0, 10), timeZone),
    untilTime: toLocalMidnightIso(pinnedInput.endTime.slice(0, 10), timeZone),
  };
}

export const calendarAdapter = createConnectorAdapter({
  source: calendarSource,

  planCalls(_since, now, timeZone) {
    return [buildWindowCall('calendar-1', calendarSource, now, timeZone, 0, agendaFutureDays)];
  },

  toItems(rawResult, timeZone, context) {
    const result = mapCalendarEvents(rawResult, timeZone, { onUntitled: 'skip' });
    return { ...result, replaceWindow: readReplaceWindow(context, timeZone) };
  },
});
