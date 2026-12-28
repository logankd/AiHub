import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { Express, Request, Response } from 'express';
import { deadlockStatus, targetEndedStatus } from './agentComms.ts';
import type { FileStore } from './agentCommsFile.ts';
import { isUnder } from './agentProfiles.ts';
import { isDirectoryPath } from './asyncFs.ts';
import { findDeskRefusal } from './deskGate.ts';
import * as diagnostics from './diagnostics.ts';
import type { ForemanLogStore } from './foremanLog.ts';
import { dropIdleEntries, idleCacheMilliseconds, registerIdleCachePruner } from './idleCaches.ts';
import type { WaitEdge } from './peerProtocol.ts';
import type { ToolName } from './sources/sessionSource.ts';
import { isStoryId } from './stories.ts';
import type { StoryState } from './stories.ts';

export type FactoryGateStatus = 'pass' | 'warn' | 'fail' | 'skipped';

export interface FactoryGateFinding {
  gate: string;
  severity: 'error' | 'warning' | 'info';
  file: string;
  line: number;
  rule: string;
  metric: string;
  message: string;
}

export interface FactoryGateSummary {
  gate: string;
  status: FactoryGateStatus;
  summary: string;
  durationMs: number;
  metrics: Record<string, number | string | boolean | null>;
  findingCount: number;
  errorCount: number;
  warningCount: number;
  solo?: boolean;
}

export interface FactoryQualityGateSummary {
  story: string;
  scope: string;
  generatedAt: string;
  gates: FactoryGateSummary[];
  crapMax: number | null;
  strykerPercent: number | null;
  acTraceRatio: string | null;
  findingCount: number;
  errorCount: number;
  warningCount: number;
}

export interface FactoryQualityGateDetailGate extends FactoryGateSummary {
  findings: FactoryGateFinding[];
}

export interface FactoryQualityGateDetail extends FactoryQualityGateSummary {
  gates: FactoryQualityGateDetailGate[];
}

export interface FactoryAlert {
  story: string;
  waitId: string;
  from: string;
  to: string;
  topic: string;
  outcome: typeof deadlockStatus | typeof targetEndedStatus;
  resolvedAt: string;
  reason?: string;
  cycle?: string[];
}

export interface FactoryActiveForeman {
  sessionId: string;
  pid?: number;
  claimedAt: string;
  leaseEpoch: number;
}

export interface FactoryChildLink {
  childSessionId: string;
  parentSessionId: string;
  pid?: number;
  tool: ToolName;
  cwd: string;
  story?: string;
  linkedAt: string;
}

export interface FactoryOverview {
  activeForeman: FactoryActiveForeman | null;
  leaseEpoch: number;
  childLinks: FactoryChildLink[];
  isReadFileDelegated: boolean;
  escalationCount: number;
  waitEdgesByStory: Record<string, WaitEdge[]>;
  alertsByStory: Record<string, FactoryAlert[]>;
  qualityGatesByStory: Record<string, FactoryQualityGateSummary | null>;
}

interface LaunchForemanRequest {
  tool: ToolName;
  cwd: string;
  prompt: string;
  force: boolean;
}

interface LaunchForemanResult {
  pid: number;
  sessionId?: string;
  tool: ToolName;
  cwd: string;
}

interface FactoryRoutesDeps {
  foremanLog: ForemanLogStore;
  agentComms: Pick<FileStore, 'readPeerState'>;
  listStories: () => Promise<StoryState[]>;
  isLocalRequest: (request: Request) => boolean;
  launchForeman: (input: LaunchForemanRequest) => Promise<LaunchForemanResult>;
  readQualityGateSummary?: (storyFolder: string) => Promise<FactoryQualityGateSummary | null>;
  readQualityGateDetail?: (storyFolder: string) => Promise<FactoryQualityGateDetail | null>;
}

interface CachedQualityGateEntry {
  mtimeMs: number;
  size: number;
  lastSeenAt: number;
  summary: FactoryQualityGateSummary | null;
  detail: FactoryQualityGateDetail | null;
}

const checksFolderName = 'checks';
const qualityGatesFileName = 'quality-gates.json';
export const unknownToolError = 'unknown tool';
const maxQualityGateBytes = 2 * 1024 * 1024;
const maxAlertsPerStory = 20;
const storyIdError = 'Story id must match ^[a-z0-9][a-z0-9-]{0,63}$';
const missingStoryError = 'No story with a Session: line under a configured root';
const validGateStatuses = new Set<string>(['pass', 'warn', 'fail', 'skipped']);
const validFindingSeverities = new Set<string>(['error', 'warning', 'info']);
const supportedTools = new Set<string>(['claude', 'agy']);
const qualityGateCache = new Map<string, CachedQualityGateEntry>();

registerIdleCachePruner('factoryRoutes.qualityGateCache', nowMilliseconds => dropIdleEntries(
  qualityGateCache,
  entry => nowMilliseconds - entry.lastSeenAt > idleCacheMilliseconds,
  'quality-gates.json not read in the last hour',
));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStrictlyUnder(candidatePath: string, parentPath: string): boolean {
  return candidatePath.toLowerCase() !== parentPath.toLowerCase() && isUnder(candidatePath, parentPath);
}

function normalizeMetrics(rawMetrics: unknown): Record<string, number | string | boolean | null> {
  if (!isPlainObject(rawMetrics)) {
    return {};
  }

  const normalized: Record<string, number | string | boolean | null> = {};
  for (const [metricKey, metricValue] of Object.entries(rawMetrics)) {
    if (metricValue === null || typeof metricValue === 'number' || typeof metricValue === 'string' || typeof metricValue === 'boolean') {
      normalized[metricKey] = metricValue;
    }
  }

  return normalized;
}

function parseGateFinding(rawFinding: unknown): FactoryGateFinding | null {
  if (!isPlainObject(rawFinding)) {
    return null;
  }

  if (
    typeof rawFinding.gate !== 'string'
    || typeof rawFinding.severity !== 'string'
    || !validFindingSeverities.has(rawFinding.severity)
    || typeof rawFinding.file !== 'string'
    || typeof rawFinding.line !== 'number'
    || !Number.isFinite(rawFinding.line)
    || typeof rawFinding.rule !== 'string'
    || typeof rawFinding.metric !== 'string'
    || typeof rawFinding.message !== 'string'
  ) {
    return null;
  }

  return {
    gate: rawFinding.gate,
    severity: rawFinding.severity as FactoryGateFinding['severity'],
    file: rawFinding.file,
    line: rawFinding.line,
    rule: rawFinding.rule,
    metric: rawFinding.metric,
    message: rawFinding.message,
  };
}

function parseQualityGateReport(rawText: string): { summary: FactoryQualityGateSummary; detail: FactoryQualityGateDetail } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) {
    return null;
  }

  if (
    typeof parsed.story !== 'string'
    || typeof parsed.scope !== 'string'
    || typeof parsed.generatedAt !== 'string'
    || !Array.isArray(parsed.gates)
  ) {
    return null;
  }

  const summaryGates: FactoryGateSummary[] = [];
  const detailGates: FactoryQualityGateDetailGate[] = [];
  let totalFindings = 0;
  let totalErrors = 0;
  let totalWarnings = 0;
  let crapMax: number | null = null;
  let strykerPercent: number | null = null;
  let acTraceRatio: string | null = null;

  for (const rawGate of parsed.gates) {
    if (!isPlainObject(rawGate)) {
      return null;
    }

    if (
      typeof rawGate.gate !== 'string'
      || typeof rawGate.status !== 'string'
      || !validGateStatuses.has(rawGate.status)
      || typeof rawGate.summary !== 'string'
      || typeof rawGate.durationMs !== 'number'
      || !Number.isFinite(rawGate.durationMs)
      || !Array.isArray(rawGate.findings)
    ) {
      return null;
    }

    const findings: FactoryGateFinding[] = [];
    let gateErrors = 0;
    let gateWarnings = 0;
    for (const rawFinding of rawGate.findings) {
      const finding = parseGateFinding(rawFinding);
      if (finding === null) {
        return null;
      }

      findings.push(finding);
      if (finding.severity === 'error') {
        gateErrors += 1;
      } else if (finding.severity === 'warning') {
        gateWarnings += 1;
      }
    }

    const metrics = normalizeMetrics(rawGate.metrics);
    if (rawGate.gate === 'crap' && typeof metrics.maxCrap === 'number' && Number.isFinite(metrics.maxCrap)) {
      crapMax = metrics.maxCrap;
    }

    if (rawGate.gate === 'stryker' && typeof metrics.score === 'number' && Number.isFinite(metrics.score)) {
      strykerPercent = metrics.score;
    }

    if (rawGate.gate === 'ac-trace' && typeof metrics.ratio === 'string') {
      acTraceRatio = metrics.ratio;
    }

    const summaryGate: FactoryGateSummary = {
      gate: rawGate.gate,
      status: rawGate.status as FactoryGateStatus,
      summary: rawGate.summary,
      durationMs: rawGate.durationMs,
      metrics,
      findingCount: findings.length,
      errorCount: gateErrors,
      warningCount: gateWarnings,
      ...(rawGate.solo === true ? { solo: true } : {}),
    };
    summaryGates.push(summaryGate);
    detailGates.push({ ...summaryGate, findings });
    totalFindings += findings.length;
    totalErrors += gateErrors;
    totalWarnings += gateWarnings;
  }

  const baseSummary: FactoryQualityGateSummary = {
    story: parsed.story,
    scope: parsed.scope,
    generatedAt: parsed.generatedAt,
    gates: summaryGates,
    crapMax,
    strykerPercent,
    acTraceRatio,
    findingCount: totalFindings,
    errorCount: totalErrors,
    warningCount: totalWarnings,
  };
  return {
    summary: baseSummary,
    detail: { ...baseSummary, gates: detailGates },
  };
}

async function readQualityGateCached(storyFolder: string): Promise<CachedQualityGateEntry | null> {
  const normalizedStoryFolder = resolve(storyFolder);
  const storyId = basename(normalizedStoryFolder);
  if (!isStoryId(storyId)) {
    return null;
  }

  const storyRoot = dirname(normalizedStoryFolder);
  const checksFolder = join(normalizedStoryFolder, checksFolderName);
  const reportPath = join(checksFolder, qualityGatesFileName);

  let reportStats;
  try {
    const storyStats = await lstat(normalizedStoryFolder);
    if (storyStats.isSymbolicLink() || !storyStats.isDirectory()) {
      qualityGateCache.delete(reportPath);
      return null;
    }

    const checksStats = await lstat(checksFolder);
    if (checksStats.isSymbolicLink() || !checksStats.isDirectory()) {
      qualityGateCache.delete(reportPath);
      return null;
    }

    reportStats = await lstat(reportPath);
    if (reportStats.isSymbolicLink() || reportStats.nlink > 1 || !reportStats.isFile() || reportStats.size > maxQualityGateBytes) {
      qualityGateCache.delete(reportPath);
      return null;
    }

    const [realStoryRoot, realStoryFolder, realChecksFolder, realReportPath] = await Promise.all([
      realpath(storyRoot),
      realpath(normalizedStoryFolder),
      realpath(checksFolder),
      realpath(reportPath),
    ]);
    if (
      !isStrictlyUnder(realStoryFolder, realStoryRoot)
      || !isStrictlyUnder(realChecksFolder, realStoryFolder)
      || !isStrictlyUnder(realReportPath, realChecksFolder)
    ) {
      qualityGateCache.delete(reportPath);
      return null;
    }
  } catch {
    qualityGateCache.delete(reportPath);
    return null;
  }

  const nowMilliseconds = Date.now();
  const cached = qualityGateCache.get(reportPath);
  if (cached !== undefined && cached.mtimeMs === reportStats.mtimeMs && cached.size === reportStats.size) {
    cached.lastSeenAt = nowMilliseconds;
    return cached;
  }

  let rawText: string;
  try {
    rawText = await readFile(reportPath, 'utf8');
  } catch {
    qualityGateCache.delete(reportPath);
    return null;
  }

  if (Buffer.byteLength(rawText, 'utf8') > maxQualityGateBytes) {
    qualityGateCache.delete(reportPath);
    return null;
  }

  const parsed = parseQualityGateReport(rawText);
  const entry: CachedQualityGateEntry = {
    mtimeMs: reportStats.mtimeMs,
    size: reportStats.size,
    lastSeenAt: nowMilliseconds,
    summary: parsed?.summary ?? null,
    detail: parsed?.detail ?? null,
  };
  qualityGateCache.set(reportPath, entry);
  return entry;
}

export async function readQualityGateSummary(storyFolder: string): Promise<FactoryQualityGateSummary | null> {
  const entry = await readQualityGateCached(storyFolder);
  return entry?.summary ?? null;
}

async function readQualityGateDetail(storyFolder: string): Promise<FactoryQualityGateDetail | null> {
  const entry = await readQualityGateCached(storyFolder);
  return entry?.detail ?? null;
}

function buildForemanSeedPrompt(isForce: boolean): string {
  const forceClause = isForce ? ' with force: true' : '';
  return `You are the Foreman orchestrator for AiHub. Call the claim_foreman MCP tool with your sessionId${forceClause} to acquire the Foreman lease, then await instructions.`;
}

function checkDeskAccess(request: Request, response: Response, deps: FactoryRoutesDeps): boolean {
  if (!deps.isLocalRequest(request) || findDeskRefusal(request) !== undefined) {
    response.status(403).json({ error: 'Forbidden' });
    return false;
  }

  return true;
}

export function registerFactoryRoutes(app: Express, deps: FactoryRoutesDeps): { readFactoryOverview(): Promise<FactoryOverview> } {
  const readSummary = deps.readQualityGateSummary ?? readQualityGateSummary;
  const readDetail = deps.readQualityGateDetail ?? readQualityGateDetail;

  async function readFactoryOverview(): Promise<FactoryOverview> {
    const [snapshot, storyList] = await Promise.all([
      deps.foremanLog.readSnapshot(),
      deps.listStories(),
    ]);
    const waitEdgesByStory: Record<string, WaitEdge[]> = {};
    const alertsByStory: Record<string, FactoryAlert[]> = {};
    const qualityGatesByStory: Record<string, FactoryQualityGateSummary | null> = {};

    const storyResults = await Promise.all(storyList.map(async storyState => {
      const storyFolder = join(storyState.root, storyState.id);
      let activeWaits: WaitEdge[] = [];
      let alerts: FactoryAlert[] = [];
      try {
        const peerState = await deps.agentComms.readPeerState({ story: storyState.id, folder: storyFolder });
        activeWaits = peerState.activeWaits;
        alerts = peerState.resolvedWaits
          .filter((waitItem): waitItem is typeof waitItem & { outcome: typeof deadlockStatus | typeof targetEndedStatus } => waitItem.outcome === deadlockStatus || waitItem.outcome === targetEndedStatus)
          .slice(-maxAlertsPerStory)
          .map(waitItem => ({
            story: storyState.id,
            waitId: waitItem.waitId,
            from: waitItem.from,
            to: waitItem.to,
            topic: waitItem.topic,
            outcome: waitItem.outcome,
            resolvedAt: waitItem.resolvedAt,
            ...(waitItem.reason === undefined ? {} : { reason: waitItem.reason }),
            ...(waitItem.cycle === undefined ? {} : { cycle: waitItem.cycle }),
          }));
      } catch (error) {
        diagnostics.warn('factory_story_peer_state_failed', { story: storyState.id, reason: String(error), action: 'omitted peer state for this story from factory overview' });
      }

      const gateSummary = await readSummary(storyFolder);
      return { storyId: storyState.id, activeWaits, alerts, gateSummary };
    }));

    for (const storyResult of storyResults) {
      if (storyResult.activeWaits.length > 0) {
        waitEdgesByStory[storyResult.storyId] = storyResult.activeWaits;
      }

      if (storyResult.alerts.length > 0) {
        alertsByStory[storyResult.storyId] = storyResult.alerts;
      }

      qualityGatesByStory[storyResult.storyId] = storyResult.gateSummary;
    }

    return {
      activeForeman: snapshot.activeForeman ?? null,
      leaseEpoch: snapshot.leaseEpoch,
      childLinks: snapshot.childLinks,
      isReadFileDelegated: snapshot.isReadFileDelegated,
      escalationCount: snapshot.escalationCount,
      waitEdgesByStory,
      alertsByStory,
      qualityGatesByStory,
    };
  }

  app.get('/api/factory/overview', async (request, response) => {
    if (!checkDeskAccess(request, response, deps)) {
      return;
    }

    response.json(await readFactoryOverview());
  });

  app.get('/api/factory/stories/:story/quality-gates', async (request, response) => {
    if (!checkDeskAccess(request, response, deps)) {
      return;
    }

    const storyId = String(request.params.story ?? '');
    if (!isStoryId(storyId)) {
      response.status(400).json({ error: storyIdError });
      return;
    }

    const storyState = (await deps.listStories()).find(candidate => candidate.id === storyId);
    if (storyState === undefined) {
      response.status(404).json({ error: missingStoryError });
      return;
    }

    const detail = await readDetail(join(storyState.root, storyState.id));
    if (detail === null) {
      response.status(404).json({ error: 'No valid quality-gates.json report for that story' });
      return;
    }

    response.json(detail);
  });

  app.get('/api/factory/stories/:story/peer-state', async (request, response) => {
    if (!checkDeskAccess(request, response, deps)) {
      return;
    }

    const storyId = String(request.params.story ?? '');
    if (!isStoryId(storyId)) {
      response.status(400).json({ error: storyIdError });
      return;
    }

    const storyState = (await deps.listStories()).find(candidate => candidate.id === storyId);
    if (storyState === undefined) {
      response.status(404).json({ error: missingStoryError });
      return;
    }

    const peerState = await deps.agentComms.readPeerState({ story: storyState.id, folder: join(storyState.root, storyState.id) });
    response.json({ story: storyState.id, ...peerState });
  });

  app.post('/api/factory/foreman/launch', async (request, response) => {
    if (!checkDeskAccess(request, response, deps)) {
      return;
    }

    if (!isPlainObject(request.body)) {
      response.status(400).json({ error: 'Body must be { tool, cwd, force? }' });
      return;
    }

    const tool = request.body.tool;
    if (typeof tool !== 'string' || !supportedTools.has(tool)) {
      response.status(400).json({ error: unknownToolError });
      return;
    }

    const cwd = request.body.cwd;
    if (typeof cwd !== 'string' || !(await isDirectoryPath(cwd))) {
      response.status(400).json({ error: 'cwd is not a directory' });
      return;
    }

    const force = request.body.force;
    if (force !== undefined && typeof force !== 'boolean') {
      response.status(400).json({ error: 'force must be a boolean' });
      return;
    }

    const isForce = force === true;
    const snapshot = await deps.foremanLog.readSnapshot();
    if (snapshot.activeForeman !== undefined && !isForce) {
      response.status(409).json({
        error: 'A Foreman session is already active. Pass force: true to launch a replacement.',
        activeForeman: snapshot.activeForeman,
      });
      return;
    }

    const launched = await deps.launchForeman({
      tool: tool as ToolName,
      cwd,
      prompt: buildForemanSeedPrompt(isForce),
      force: isForce,
    });
    response.json({
      pid: launched.pid,
      tool: launched.tool,
      cwd: launched.cwd,
      ...(launched.sessionId === undefined ? {} : { sessionId: launched.sessionId }),
      isForeman: true,
    });
  });

  app.post('/api/factory/foreman/delegation', async (request, response) => {
    if (!checkDeskAccess(request, response, deps)) {
      return;
    }

    if (!isPlainObject(request.body) || typeof request.body.isReadFileDelegated !== 'boolean') {
      response.status(400).json({ error: 'Body must be { isReadFileDelegated: boolean }' });
      return;
    }

    const result = await deps.foremanLog.setReadFileDelegated(request.body.isReadFileDelegated);
    response.json(result);
  });

  return { readFactoryOverview };
}
