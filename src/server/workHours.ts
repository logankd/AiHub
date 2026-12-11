import type { HubSettings } from './config.ts';

export interface ZonedParts {
  weekday: string;
  minutesOfDay: number;
}

export interface RefreshDueInput {
  now: Date;
  settings: HubSettings;
  lastSuccessAt: Date | undefined;
  lastAttemptAt: Date | undefined;
}

function parseMinutes(time: string): number {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

function readZonedWeekdayAndMinutes(now: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const weekday = parts.find(part => part.type === 'weekday')!.value;
  const hour = Number(parts.find(part => part.type === 'hour')!.value);
  const minute = Number(parts.find(part => part.type === 'minute')!.value);
  return { weekday, minutesOfDay: hour * 60 + minute };
}

export function isInsideWorkHours(now: Date, settings: HubSettings): boolean {
  const zonedParts = readZonedWeekdayAndMinutes(now, settings.workHours.timeZone);
  if (!settings.workHours.days.includes(zonedParts.weekday)) {
    return false;
  }

  return zonedParts.minutesOfDay >= parseMinutes(settings.workHours.start) && zonedParts.minutesOfDay <= parseMinutes(settings.workHours.end);
}

export function isRefreshDue(input: RefreshDueInput): boolean {
  if (!input.settings.isEnabled || !isInsideWorkHours(input.now, input.settings)) {
    return false;
  }

  const intervalMilliseconds = input.settings.intervalMinutes * 60 * 1000;
  const isSuccessOld = input.lastSuccessAt === undefined || input.now.getTime() - input.lastSuccessAt.getTime() >= intervalMilliseconds;
  const isAttemptOld = input.lastAttemptAt === undefined || input.now.getTime() - input.lastAttemptAt.getTime() >= intervalMilliseconds;
  return isSuccessOld && isAttemptOld;
}
