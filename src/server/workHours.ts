import type { HubSettings } from './config.ts';

export interface ZonedParts {
  weekday: string;
  minutesOfDay: number;
  dayText: string;
}

export interface RefreshDueInput {
  now: Date;
  settings: HubSettings;
  lastSuccessAt: Date | undefined;
  lastAttemptAt: Date | undefined;
}

export function parseMinutes(time: string): number {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

export function readZonedParts(now: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const weekday = parts.find(part => part.type === 'weekday')!.value;
  const hour = Number(parts.find(part => part.type === 'hour')!.value);
  const minute = Number(parts.find(part => part.type === 'minute')!.value);
  const dayText = `${parts.find(part => part.type === 'year')!.value}-${parts.find(part => part.type === 'month')!.value}-${parts.find(part => part.type === 'day')!.value}`;
  return { weekday, minutesOfDay: hour * 60 + minute, dayText };
}

export function isInsideWorkHours(now: Date, settings: HubSettings): boolean {
  const zonedParts = readZonedParts(now, settings.workHours.timeZone);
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
