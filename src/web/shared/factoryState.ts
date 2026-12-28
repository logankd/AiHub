import { fetchJsonIfAvailable } from './api.ts';
import type { FactoryOverview } from './types.ts';

export const factoryOverviewPath = '/api/factory/overview';
type FactoryListener = () => void;

let overview: FactoryOverview | undefined;
let signature = 'none';
let isAvailable = false;
const listeners: FactoryListener[] = [];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidFactoryOverview(payload: unknown): payload is FactoryOverview {
  if (!isPlainRecord(payload)) {
    return false;
  }

  const activeForeman = payload.activeForeman;
  if (activeForeman !== null && !isPlainRecord(activeForeman)) {
    return false;
  }

  return (
    typeof payload.leaseEpoch === 'number'
    && Array.isArray(payload.childLinks)
    && typeof payload.isReadFileDelegated === 'boolean'
    && typeof payload.escalationCount === 'number'
    && isPlainRecord(payload.waitEdgesByStory)
    && isPlainRecord(payload.alertsByStory)
    && isPlainRecord(payload.qualityGatesByStory)
  );
}

export function computeFactorySignature(value: FactoryOverview | undefined): string {
  if (value === undefined) {
    return 'none';
  }

  const gateSummaries = Object.keys(value.qualityGatesByStory)
    .sort()
    .map(storyId => {
      const gateSummary = value.qualityGatesByStory[storyId];
      if (gateSummary === null || gateSummary === undefined) {
        return [storyId, null];
      }

      return [
        storyId,
        gateSummary.generatedAt,
        gateSummary.crapMax,
        gateSummary.strykerPercent,
        gateSummary.acTraceRatio,
        gateSummary.errorCount,
        gateSummary.warningCount,
        gateSummary.gates.map(gate => `${gate.gate}:${gate.status}:${gate.findingCount}`).join(','),
      ];
    });
  const waitKeys = Object.keys(value.waitEdgesByStory)
    .sort()
    .map(storyId => [storyId, value.waitEdgesByStory[storyId].map(edge => `${edge.waitId}:${edge.from}>${edge.to}:${edge.topic}`)]);
  const alertKeys = Object.keys(value.alertsByStory)
    .sort()
    .map(storyId => [storyId, value.alertsByStory[storyId].map(alert => `${alert.waitId}:${alert.outcome}:${alert.resolvedAt}`)]);
  return JSON.stringify({
    activeForeman: value.activeForeman === null ? null : [value.activeForeman.sessionId, value.activeForeman.leaseEpoch, value.activeForeman.pid ?? null],
    leaseEpoch: value.leaseEpoch,
    childLinks: value.childLinks.map(link => `${link.childSessionId}:${link.parentSessionId}:${link.pid ?? ''}:${link.story ?? ''}`).sort(),
    isReadFileDelegated: value.isReadFileDelegated,
    escalationCount: value.escalationCount,
    waitKeys,
    alertKeys,
    gateSummaries,
  });
}

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    listener();
  }
}

export function getFactoryOverview(): FactoryOverview | undefined {
  return overview;
}

export function readFactorySignature(): string {
  return signature;
}

export function isFactoryAvailable(): boolean {
  return isAvailable;
}

export function onFactoryChange(listener: FactoryListener): () => void {
  listeners.push(listener);
  return () => {
    const index = listeners.indexOf(listener);
    if (index !== -1) {
      listeners.splice(index, 1);
    }
  };
}

export function applyFactoryOverview(payload: unknown): void {
  if (!isValidFactoryOverview(payload)) {
    return;
  }

  const nextSignature = computeFactorySignature(payload);
  const isChanged = !isAvailable || nextSignature !== signature;
  overview = payload;
  signature = nextSignature;
  isAvailable = true;
  if (isChanged) {
    notifyListeners();
  }
}

export async function refreshFactoryOverview(): Promise<void> {
  const payload = await fetchJsonIfAvailable<unknown>(factoryOverviewPath);
  if (payload === undefined) {
    return;
  }

  applyFactoryOverview(payload);
}
