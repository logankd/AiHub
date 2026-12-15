import type { Express } from 'express';
import * as diagnostics from './diagnostics.ts';
import { buildSpendReport } from './spendReport.ts';
import type { SpendReport, SpendReportDeps } from './spendReport.ts';

export interface SpendRoutesDeps extends SpendReportDeps {
  now: () => Date;
}

const defaultDays = 14;
const maximumDays = 90;
const spendCacheMilliseconds = 60_000;
const inFlightSource = 'in flight';
const daysPattern = /^[1-9][0-9]?$/;

interface ReportEntry {
  promise: Promise<SpendReport>;
  builtAtMilliseconds: number | undefined;
}

export function parseDays(value: unknown): number | undefined {
  if (value === undefined) {
    return defaultDays;
  }

  if (typeof value !== 'string' || !daysPattern.test(value)) {
    return undefined;
  }

  const days = Number(value);
  return days <= maximumDays ? days : undefined;
}

export function registerSpendRoutes(app: Express, deps: SpendRoutesDeps): void {
  const reportByDays = new Map<number, ReportEntry>();

  app.get('/api/spend', async (request, response) => {
    const days = parseDays(request.query.days);
    if (days === undefined) {
      response.status(400).json({ error: `Query days must be a whole number from 1 to ${maximumDays}` });
      return;
    }

    const nowMilliseconds = deps.now().getTime();
    let entry = reportByDays.get(days);
    let from: 'built' | typeof inFlightSource | 'cache' = 'built';
    let ageMilliseconds = 0;
    const builtAtMilliseconds = entry?.builtAtMilliseconds;
    if (entry !== undefined && builtAtMilliseconds === undefined) {
      from = inFlightSource;
    } else if (builtAtMilliseconds !== undefined && nowMilliseconds - builtAtMilliseconds < spendCacheMilliseconds) {
      from = 'cache';
      ageMilliseconds = nowMilliseconds - builtAtMilliseconds;
    }

    if (from === 'built') {
      const newEntry: ReportEntry = { promise: buildSpendReport(deps, days, deps.now()), builtAtMilliseconds: undefined };
      newEntry.promise = newEntry.promise.then(report => {
        newEntry.builtAtMilliseconds = deps.now().getTime();
        return report;
      });
      reportByDays.set(days, newEntry);
      entry = newEntry;
    }

    diagnostics.detail('spend_report_served', { days, from, ageMilliseconds });
    try {
      response.json(await entry!.promise);
    } catch (error) {
      if (reportByDays.get(days) === entry) {
        reportByDays.delete(days);
      }

      response.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}
