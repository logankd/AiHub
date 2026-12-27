import { stat } from 'node:fs/promises';
import { readCost } from './cost.ts';
import type { ModelPrice } from './config.ts';
import type { TokenTotals } from './cost.ts';
import * as diagnostics from './diagnostics.ts';
import { dropIdleEntries, idleCacheMilliseconds, registerIdleCachePruner } from './idleCaches.ts';
import { agentResumeSlackMilliseconds, logEvidence } from './runLog.ts';
import type { RunEvent } from './runLog.ts';
import { findSessionTranscript } from './sessionTranscript.ts';
import type { SessionTool } from './sessionTranscript.ts';

const lastShapeKeyByStoryFolder = new Map<string, { shapeKey: string; lastUsedAt: number }>();

// Dropping a story's key logs story_cost_read once more on its next read, so only stories whose cost nobody read
// for an hour are dropped; a story still on screen keeps its key and adds no evidence line.
registerIdleCachePruner('storyCost.lastShapeKeyByStoryFolder', nowMilliseconds => dropIdleEntries(
  lastShapeKeyByStoryFolder,
  entry => nowMilliseconds - entry.lastUsedAt > idleCacheMilliseconds,
  'story cost not read in the last hour',
));

export interface StoryCostPart {
  kind: 'session' | 'agent';
  id: string;
  label: string;
  tokens: TokenTotals;
  costUsd: number | undefined;
}

export interface StoryCost {
  tokens: TokenTotals;
  costUsd: number | undefined;
  isEstimated: boolean;
  unpricedModels: string[];
  parts: StoryCostPart[];
  missingSessionIds: string[];
}

function emptyTokens(): TokenTotals {
  return { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 };
}

export function isTokenTotals(value: unknown): value is TokenTotals {
  const tokens = value as Record<string, unknown> | undefined;
  return tokens !== undefined && tokens !== null && ['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead'].every(name => typeof tokens[name] === 'number');
}

export interface AgentCostRead {
  tokens: TokenTotals;
  costUsd: number | undefined;
  unpricedModels: string[];
  source: 'agent_finished event' | 'subagent transcript';
}

export async function readAgentCost(agentId: string, event: RunEvent & Record<string, unknown>, prices: Record<string, ModelPrice>): Promise<AgentCostRead> {
  const eventCostUsd = typeof event.costUsd === 'number' ? event.costUsd : undefined;
  const eventCost: AgentCostRead = {
    tokens: event.tokens as TokenTotals,
    costUsd: eventCostUsd,
    unpricedModels: eventCostUsd === undefined ? [typeof event.model === 'string' ? event.model : 'unknown model'] : [],
    source: 'agent_finished event',
  };
  if (typeof event.transcriptPath !== 'string') {
    return eventCost;
  }

  let transcriptModifiedMilliseconds: number;
  try {
    transcriptModifiedMilliseconds = (await stat(event.transcriptPath)).mtimeMs;
  } catch {
    return eventCost;
  }

  if (transcriptModifiedMilliseconds <= Date.parse(event.ts) + agentResumeSlackMilliseconds) {
    return eventCost;
  }

  const cost = await readCost(event.transcriptPath, 'claude', prices);
  diagnostics.detail('story_cost_agent_reread', {
    agentId,
    role: event.role,
    finishedAt: event.ts,
    transcriptModifiedAt: new Date(transcriptModifiedMilliseconds).toISOString(),
    agentResumeSlackMilliseconds,
    transcriptPath: event.transcriptPath,
    eventCostUsd,
    transcriptCostUsd: cost.costUsd,
    eventOutputTokens: eventCost.tokens.output,
    transcriptOutputTokens: cost.tokens.output,
    reason: 'the subagent transcript was written after its last agent_finished (resumed with SendMessage), so the event cost is stale and the transcript cost is used',
  });
  return { tokens: cost.tokens, costUsd: cost.costUsd, unpricedModels: cost.unpricedModels, source: 'subagent transcript' };
}

// The cost of the whole story: every orchestrator session the run log names (the earlier ones before a handoff
// too, not only the current one), plus every finished agent whose agent_finished event carries its cost
// (subagents from the watcher, headless and visible runs from the runner and AiHub). A subagent's tokens are in
// its own transcript, never in the session transcript, so nothing is counted twice. Agents still running are
// not in the total until they finish; a finished agent resumed with SendMessage is re-read from its transcript.
export async function readStoryCost(story: { id: string; folder: string }, runEvents: RunEvent[], currentSessionId: string, prices: Record<string, ModelPrice>): Promise<StoryCost> {
  const sessionIds = [...new Set([...runEvents.map(event => event.sessionId).filter(sessionId => typeof sessionId === 'string' && sessionId !== ''), currentSessionId])];
  const parts: StoryCostPart[] = [];
  const missingSessionIds: string[] = [];
  const unpricedModels = new Set<string>();
  const sessionTools: Record<string, SessionTool> = {};

  for (const sessionId of sessionIds) {
    const transcript = await findSessionTranscript(sessionId);
    if (transcript === undefined) {
      missingSessionIds.push(sessionId);
      continue;
    }

    const cost = await readCost(transcript.transcriptPath, transcript.format, prices);
    cost.unpricedModels.forEach(model => unpricedModels.add(model));
    sessionTools[sessionId] = transcript.tool;
    const toolLabel = transcript.tool === 'agy' ? ' (agy)' : '';
    const label = sessionId === currentSessionId ? `session ${sessionId.slice(0, 8)}${toolLabel} (current)` : `session ${sessionId.slice(0, 8)}${toolLabel}`;
    parts.push({ kind: 'session', id: sessionId, label, tokens: cost.tokens, costUsd: cost.costUsd });
  }

  const finishedByAgentId = new Map<string, RunEvent & Record<string, unknown>>();
  for (const event of runEvents.filter(candidate => candidate.kind === 'agent_finished') as (RunEvent & Record<string, unknown>)[]) {
    if (typeof event.agentId === 'string' && isTokenTotals(event.tokens)) {
      finishedByAgentId.set(event.agentId, event);
    }
  }

  const agentCostSources: { agentId: string; source: AgentCostRead['source'] }[] = [];
  for (const [agentId, event] of finishedByAgentId) {
    const agentCost = await readAgentCost(agentId, event, prices);
    agentCost.unpricedModels.forEach(model => unpricedModels.add(model));
    agentCostSources.push({ agentId, source: agentCost.source });
    parts.push({ kind: 'agent', id: agentId, label: `${String(event.role)} ${agentId.slice(0, 8)}`, tokens: agentCost.tokens, costUsd: agentCost.costUsd });
  }

  const tokens = emptyTokens();
  let costUsd: number | undefined;
  for (const part of parts) {
    for (const name of Object.keys(tokens) as (keyof TokenTotals)[]) {
      tokens[name] += part.tokens[name];
    }

    if (part.costUsd !== undefined) {
      costUsd = (costUsd ?? 0) + part.costUsd;
    }
  }

  const shapeKey = JSON.stringify([[...sessionIds].sort(), parts.filter(part => part.kind === 'agent').map(part => part.id).sort(), [...missingSessionIds].sort(), [...unpricedModels].sort()]);
  const lastShape = lastShapeKeyByStoryFolder.get(story.folder);
  lastShapeKeyByStoryFolder.set(story.folder, { shapeKey, lastUsedAt: Date.now() });
  if (lastShape?.shapeKey !== shapeKey) {
    const costDetails = {
      sessionIds,
      missingSessionIds,
      sessionTools,
      sessionPartCount: parts.filter(part => part.kind === 'session').length,
      agentPartCount: parts.filter(part => part.kind === 'agent').length,
      costUsd,
      unpricedModels: [...unpricedModels],
    };
    await logEvidence(story.folder, story.id, 'story_cost_read', costDetails, {
      ...costDetails,
      story: story.id,
      agentCostSources,
      rule: 'sessions from the run log plus the current one; agents from agent_finished events with tokens, the last event per agent id, re-read from the subagent transcript when it was written after that event',
    });
  }

  return { tokens, costUsd, isEstimated: costUsd !== undefined, unpricedModels: [...unpricedModels], parts, missingSessionIds };
}
