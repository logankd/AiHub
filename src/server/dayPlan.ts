import { addDaysToDateText, readHttpsUrl, toLocalMidnightIso } from './calendarEvents.ts';
import type { HubWorkHours } from './config.ts';
import type { HubItemRow, HubTaskWithItemRow } from './hubStore.ts';
import { parseMinutes, readZonedParts } from './workHours.ts';

const millisecondsPerMinute = 60 * 1000;
const missingEndMinutes = 30;
const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

interface WorkWindow {
  dayText: string;
  startMs: number;
  endMs: number;
  isWorkDay: boolean;
}

interface BusyInterval {
  startMs: number;
  endMs: number;
}

interface FreeGap {
  startMs: number;
  endMs: number;
  minutes: number;
}

interface BusyRead {
  intervals: BusyInterval[];
  allDaySkipped: number;
  missingEndCount: number;
}

interface FitResult {
  plannedMinutes: number;
  freeMinutes: number;
  unestimatedCount: number;
  overflowTaskIds: string[];
}

interface NextMeeting {
  title: string;
  start: string;
  end: string | null;
  joinUrl: string | null;
  url: string | null;
  isInProgress: boolean;
}

export function readWorkWindow(now: Date, workHours: HubWorkHours): WorkWindow {
  const zonedParts = readZonedParts(now, workHours.timeZone);
  const dayStartMs = new Date(toLocalMidnightIso(zonedParts.dayText, workHours.timeZone)).getTime();
  const windowStartMs = dayStartMs + parseMinutes(workHours.start) * millisecondsPerMinute;
  const windowEndMs = dayStartMs + parseMinutes(workHours.end) * millisecondsPerMinute;
  const isWorkDay = workHours.days.includes(zonedParts.weekday);
  if (!isWorkDay) {
    return { dayText: zonedParts.dayText, startMs: now.getTime(), endMs: now.getTime(), isWorkDay };
  }

  const clippedStartMs = Math.max(windowStartMs, now.getTime());
  return { dayText: zonedParts.dayText, startMs: Math.min(clippedStartMs, windowEndMs), endMs: windowEndMs, isWorkDay };
}

export function readBusyIntervals(items: HubItemRow[]): BusyRead {
  const intervals: BusyInterval[] = [];
  let allDaySkipped = 0;
  let missingEndCount = 0;
  for (const item of items) {
    if (item.details?.isAllDay === true) {
      allDaySkipped++;
      continue;
    }

    const startMs = new Date(item.time).getTime();
    let endMs = item.endAt === null ? Number.NaN : new Date(item.endAt).getTime();
    if (Number.isNaN(startMs)) {
      continue;
    }

    if (Number.isNaN(endMs) || endMs <= startMs) {
      endMs = startMs + missingEndMinutes * millisecondsPerMinute;
      missingEndCount++;
    }

    intervals.push({ startMs, endMs });
  }

  return { intervals, allDaySkipped, missingEndCount };
}

export function findFreeGaps(window: WorkWindow, events: BusyInterval[], minimumMinutes = 15): FreeGap[] {
  const sortedEvents = events
    .filter(event => event.endMs > window.startMs && event.startMs < window.endMs)
    .sort((leftEvent, rightEvent) => leftEvent.startMs - rightEvent.startMs);
  const gaps: FreeGap[] = [];
  let cursorMs = window.startMs;
  const addGap = (gapStartMs: number, gapEndMs: number): void => {
    const minutes = Math.floor((gapEndMs - gapStartMs) / millisecondsPerMinute);
    if (minutes >= minimumMinutes) {
      gaps.push({ startMs: gapStartMs, endMs: gapEndMs, minutes });
    }
  };

  for (const event of sortedEvents) {
    if (event.startMs > cursorMs) {
      addGap(cursorMs, Math.min(event.startMs, window.endMs));
    }

    cursorMs = Math.max(cursorMs, event.endMs);
  }

  if (cursorMs < window.endMs) {
    addGap(cursorMs, window.endMs);
  }

  return gaps;
}

export function sortPlanTasks(tasks: HubTaskWithItemRow[]): HubTaskWithItemRow[] {
  return [...tasks].sort((leftTask, rightTask) => {
    if (leftTask.due !== rightTask.due) {
      if (leftTask.due === null) {
        return 1;
      }

      if (rightTask.due === null) {
        return -1;
      }

      return leftTask.due.localeCompare(rightTask.due);
    }

    return leftTask.createdAt.localeCompare(rightTask.createdAt);
  });
}

export function fitPlan(tasks: { id: string; estimateMinutes?: number | null }[], freeMinutes: number): FitResult {
  let plannedMinutes = 0;
  let unestimatedCount = 0;
  let hasOverflowed = false;
  const overflowTaskIds: string[] = [];
  for (const task of tasks) {
    if (task.estimateMinutes === null || task.estimateMinutes === undefined) {
      unestimatedCount++;
      continue;
    }

    plannedMinutes += task.estimateMinutes;
    if (plannedMinutes > freeMinutes) {
      hasOverflowed = true;
    }

    if (hasOverflowed) {
      overflowTaskIds.push(task.id);
    }
  }

  return { plannedMinutes, freeMinutes, unestimatedCount, overflowTaskIds };
}

export function nextWorkDay(dayText: string, workHours: HubWorkHours): string {
  for (let offset = 1; offset <= 7; offset++) {
    const candidateText = addDaysToDateText(dayText, offset);
    const weekday = weekdayNames[new Date(`${candidateText}T12:00:00.000Z`).getUTCDay()];
    if (workHours.days.includes(weekday)) {
      return candidateText;
    }
  }

  return addDaysToDateText(dayText, 1);
}

function readJoinUrl(item: HubItemRow): string | null {
  return readHttpsUrl(item.details?.joinUrl) ?? null;
}

export function pickNextMeeting(items: HubItemRow[], now: Date): { meeting: NextMeeting | null; skippedAllDay: number } {
  const nowMs = now.getTime();
  let skippedAllDay = 0;
  const timedItems: { item: HubItemRow; startMs: number; endMs: number }[] = [];
  for (const item of items) {
    if (item.details?.isAllDay === true) {
      skippedAllDay++;
      continue;
    }

    const startMs = new Date(item.time).getTime();
    if (Number.isNaN(startMs)) {
      continue;
    }

    const rawEndMs = item.endAt === null ? Number.NaN : new Date(item.endAt).getTime();
    const endMs = Number.isNaN(rawEndMs) || rawEndMs <= startMs ? startMs + missingEndMinutes * millisecondsPerMinute : rawEndMs;
    timedItems.push({ item, startMs, endMs });
  }

  timedItems.sort((leftItem, rightItem) => leftItem.startMs - rightItem.startMs);
  const inProgress = timedItems.find(timedItem => timedItem.startMs <= nowMs && nowMs < timedItem.endMs);
  const chosen = inProgress ?? timedItems.find(timedItem => timedItem.startMs > nowMs);
  if (chosen === undefined) {
    return { meeting: null, skippedAllDay };
  }

  return {
    meeting: {
      title: chosen.item.title,
      start: chosen.item.time,
      end: chosen.item.endAt,
      joinUrl: readJoinUrl(chosen.item),
      url: chosen.item.url,
      isInProgress: inProgress !== undefined,
    },
    skippedAllDay,
  };
}
