import { fetchJsonIfAvailable } from '../shared/api.ts';
import { createElement } from '../shared/dom.ts';
import type { FactoryGateFinding, FactoryGateStatus, FactoryQualityGateDetail, FactoryQualityGateSummary } from '../shared/types.ts';

const openScorecardKeys = new Set<string>();
const detailCache = new Map<string, { signature: string; detail: FactoryQualityGateDetail | null }>();
const detailInFlight = new Set<string>();

const statusSymbols: Record<FactoryGateStatus, string> = {
  pass: '○',
  warn: '◆',
  fail: '■',
  skipped: '–',
};

const pillStatusSymbols: Record<FormattedScorecardMetrics['pillClass'], string> = {
  'is-ok': statusSymbols.pass,
  'is-warn': statusSymbols.warn,
  'is-fail': statusSymbols.fail,
  'is-skipped': statusSymbols.skipped,
};

const gatePillsClass = 'quality-gate-pills';
const metricClass = 'quality-scorecard-metric';
const findingNoteClass = 'quality-finding-note';

interface FormattedScorecardMetrics {
  crapText: string;
  strykerText: string;
  acTraceText: string;
  countsText: string;
  pillClass: 'is-ok' | 'is-warn' | 'is-fail' | 'is-skipped';
  phoneSummaryText: string;
}

export function buildScorecardDetailPath(storyId: string): string {
  return `/api/factory/stories/${encodeURIComponent(storyId)}/quality-gates`;
}

export function describeScorecardSignature(summary: FactoryQualityGateSummary | null | undefined): string {
  if (summary === null || summary === undefined) {
    return 'none';
  }

  return JSON.stringify([
    summary.story,
    summary.generatedAt,
    summary.crapMax,
    summary.strykerPercent,
    summary.acTraceRatio,
    summary.errorCount,
    summary.warningCount,
    summary.gates.map(gate => `${gate.gate}:${gate.status}:${gate.findingCount}`),
  ]);
}

export function listScorecardFindings(detail: FactoryQualityGateDetail | null | undefined): FactoryGateFinding[] {
  if (detail === null || detail === undefined) {
    return [];
  }

  return detail.gates.flatMap(gate => gate.findings);
}

function formatNumberMetric(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

export function formatScorecardMetrics(summary: FactoryQualityGateSummary): FormattedScorecardMetrics {
  const crapText = summary.crapMax === null ? 'CRAP: -' : `CRAP max: ${formatNumberMetric(summary.crapMax)}`;
  const strykerText = summary.strykerPercent === null ? 'Stryker: -' : `Stryker: ${formatNumberMetric(summary.strykerPercent)}%`;
  const acTraceText = summary.acTraceRatio === null ? 'AC: -' : `AC: ${summary.acTraceRatio}`;
  const countsText = `${summary.findingCount} findings (${summary.errorCount} err, ${summary.warningCount} warn)`;
  const hasFail = summary.errorCount > 0 || summary.gates.some(gate => gate.status === 'fail');
  const hasWarn = summary.warningCount > 0 || summary.gates.some(gate => gate.status === 'warn');
  const hasPass = summary.gates.some(gate => gate.status === 'pass');
  const pillClass = hasFail ? 'is-fail' : hasWarn ? 'is-warn' : hasPass ? 'is-ok' : 'is-skipped';
  const passedCount = summary.gates.filter(gate => gate.status === 'pass').length;
  const phoneParts = [`Gates: ${passedCount}/${summary.gates.length} pass`];
  if (summary.errorCount > 0) {
    phoneParts.push(`${summary.errorCount} fail`);
  } else if (summary.warningCount > 0) {
    phoneParts.push(`${summary.warningCount} warn`);
  }

  if (summary.crapMax !== null) {
    phoneParts.push(`CRAP ${formatNumberMetric(summary.crapMax)}`);
  }

  if (summary.acTraceRatio !== null) {
    phoneParts.push(`AC ${summary.acTraceRatio}`);
  }

  return {
    crapText,
    strykerText,
    acTraceText,
    countsText,
    pillClass,
    phoneSummaryText: phoneParts.join(' · '),
  };
}

function createGatePillElement(gate: FactoryQualityGateSummary['gates'][number]): HTMLElement {
  const pillElement = createElement('span', `gate-pill is-${gate.status}`, `${statusSymbols[gate.status]} ${gate.gate}`);
  pillElement.dataset.gate = gate.gate;
  const findingSuffix = gate.findingCount > 0 ? ` (${gate.findingCount})` : '';
  pillElement.title = `${gate.gate}: ${gate.status}${findingSuffix} - ${gate.summary}`;
  return pillElement;
}

function ensureDetailLoaded(storyId: string, signature: string, onDetailLoaded: () => void): void {
  const cached = detailCache.get(storyId);
  const requestKey = `${storyId}|${signature}`;
  if ((cached !== undefined && cached.signature === signature) || detailInFlight.has(requestKey)) {
    return;
  }

  detailInFlight.add(requestKey);
  void fetchJsonIfAvailable<FactoryQualityGateDetail>(buildScorecardDetailPath(storyId))
    .then(detail => {
      detailCache.set(storyId, { signature, detail: detail ?? null });
      onDetailLoaded();
    })
    .finally(() => {
      detailInFlight.delete(requestKey);
    });
}

function bindOpenScorecardKey(detailsElement: HTMLDetailsElement, openKey: string, onOpened: () => void): void {
  detailsElement.open = openScorecardKeys.has(openKey);
  detailsElement.addEventListener('toggle', () => {
    if (!detailsElement.isConnected) {
      return;
    }

    if (detailsElement.open) {
      openScorecardKeys.add(openKey);
      onOpened();
    } else {
      openScorecardKeys.delete(openKey);
    }
  });
}

export function createStoryStripScorecard(summary: FactoryQualityGateSummary | null | undefined): HTMLElement | undefined {
  if (summary === null || summary === undefined) {
    return undefined;
  }

  const metrics = formatScorecardMetrics(summary);
  const containerElement = createElement('span', 'story-strip-scorecard');
  const pillsElement = createElement('span', gatePillsClass);
  for (const gate of summary.gates) {
    pillsElement.append(createGatePillElement(gate));
  }

  containerElement.append(
    pillsElement,
    createElement('span', metricClass, metrics.crapText),
    createElement('span', metricClass, metrics.strykerText),
    createElement('span', metricClass, metrics.acTraceText),
    createElement('span', `${metricClass} ${metrics.pillClass}`, `${summary.errorCount} err · ${summary.warningCount} warn`),
  );
  return containerElement;
}

export function createQualityScorecardElement(
  summary: FactoryQualityGateSummary | null | undefined,
  options: { onDetailLoaded: () => void },
): HTMLElement | undefined {
  if (summary === null || summary === undefined) {
    return undefined;
  }

  const signature = describeScorecardSignature(summary);
  const metrics = formatScorecardMetrics(summary);
  const openKey = `scorecard:${summary.story}`;
  const cardElement = createElement('div', 'quality-scorecard');
  cardElement.dataset.storyScorecard = summary.story;

  const headerElement = createElement('div', 'quality-scorecard-header');
  const pillsElement = createElement('div', gatePillsClass);
  for (const gate of summary.gates) {
    pillsElement.append(createGatePillElement(gate));
  }

  const metricsElement = createElement('div', 'quality-scorecard-metrics');
  metricsElement.append(
    createElement('span', metricClass, metrics.crapText),
    createElement('span', metricClass, metrics.strykerText),
    createElement('span', metricClass, metrics.acTraceText),
    createElement('span', `${metricClass} ${metrics.pillClass}`, metrics.countsText),
  );
  headerElement.append(pillsElement, metricsElement);
  cardElement.append(headerElement);

  const detailsElement = createElement('details', 'quality-scorecard-details') as HTMLDetailsElement;
  detailsElement.append(createElement('summary', 'quality-scorecard-summary', `Quality gate findings (${summary.findingCount})`));
  bindOpenScorecardKey(detailsElement, openKey, () => {
    const cached = detailCache.get(summary.story);
    if (cached !== undefined && cached.signature === signature) {
      options.onDetailLoaded();
      return;
    }

    ensureDetailLoaded(summary.story, signature, options.onDetailLoaded);
  });

  if (detailsElement.open) {
    ensureDetailLoaded(summary.story, signature, options.onDetailLoaded);
    const cached = detailCache.get(summary.story);
    if (cached === undefined || cached.signature !== signature) {
      detailsElement.append(createElement('div', findingNoteClass, 'Loading findings...'));
    } else if (cached.detail === null) {
      detailsElement.append(createElement('div', findingNoteClass, 'Finding details are not available on this server.'));
    } else {
      const findings = listScorecardFindings(cached.detail);
      if (findings.length === 0) {
        detailsElement.append(createElement('div', findingNoteClass, 'No findings reported.'));
      } else {
        for (const finding of findings) {
          const rowElement = createElement('div', `quality-finding-row is-${finding.severity}`);
          const locationText = finding.line > 0 ? `${finding.file}:${finding.line}` : finding.file;
          rowElement.append(
            createElement('span', `quality-finding-severity is-${finding.severity}`, finding.severity),
            createElement('span', 'quality-finding-gate', finding.gate),
            createElement('span', 'quality-finding-location', locationText),
            createElement('span', 'quality-finding-rule', finding.rule),
            createElement('span', 'quality-finding-metric', finding.metric),
            createElement('span', 'quality-finding-message', finding.message),
          );
          detailsElement.append(rowElement);
        }
      }
    }
  }

  cardElement.append(detailsElement);
  return cardElement;
}

export function createPhoneScorecardPill(summary: FactoryQualityGateSummary | null | undefined): HTMLElement | undefined {
  if (summary === null || summary === undefined) {
    return undefined;
  }

  const metrics = formatScorecardMetrics(summary);
  const pillElement = createElement('div', `phone-story-gates ${metrics.pillClass}`, `${pillStatusSymbols[metrics.pillClass]} ${metrics.phoneSummaryText}`);
  pillElement.dataset.storyGates = summary.story;
  return pillElement;
}
