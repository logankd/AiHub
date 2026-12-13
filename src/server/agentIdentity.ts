import { randomBytes, randomUUID } from 'node:crypto';
import { CommsRefusedError, orchestratorName, panelName, sha256Hex } from './agentComms.ts';
import type { AgentCommsStore, AgentIdentity, IdentityKind } from './agentComms.ts';
import * as diagnostics from './diagnostics.ts';
import { capInsertionOrder, registerIdleCachePruner } from './idleCaches.ts';

export interface LiveStatus {
  agentId: string;
  kind: 'subagent' | 'headless' | 'visible';
  sessionId: string;
  role: string;
  state: string;
  summary: string;
  startedAt: string;
}

export type ReadStatuses = (story: string, isUncached?: boolean) => Promise<LiveStatus[]>;

export type LivenessResult = { isLive: true; agent: AgentIdentity; linkedSubagentId?: string } | { isLive: false; reason: string; isEndedRemembered?: boolean };

export interface AgentRegistration {
  story: string;
  sessionId: string;
  kind: IdentityKind;
  role: string;
  label: string;
  agentId?: string;
}

export interface LinkRequest {
  story: string;
  agentId: string;
  subagentId: string;
}

const unlinkedLiveMilliseconds = 10 * 60 * 1000;
const unlinkedWarningMilliseconds = 60 * 1000;
const rolePrefix = 'rs-';
const unlinkedReason = 'not linked: the Agent description must equal the label';
const finalRunStates = new Set(['finished', 'failed']);
const endedReasonByIdentityKey = new Map<string, string>();
const endedReasonsMaximumCount = 10_000;

// An ended identity is remembered for good, so the map only grows: one key per registration or link that ended.
// The cap is far above a day of stories; a dropped identity is the oldest and is checked afresh if it calls again.
registerIdleCachePruner('agentIdentity.endedReasonByIdentityKey', () => capInsertionOrder(endedReasonByIdentityKey, endedReasonsMaximumCount, `newest ${endedReasonsMaximumCount} ended identities in insertion order`));

export function hashToken(token: string): string {
  return sha256Hex(token);
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function stripRolePrefix(role: string): string {
  return role.startsWith(rolePrefix) ? role.slice(rolePrefix.length) : role;
}

function identityKey(agent: AgentIdentity): string {
  return [agent.story, agent.agentId, agent.registeredAt, agent.subagentId ?? ''].join('|');
}

function rememberEnded(agent: AgentIdentity, reason: string, why: string, storyStatusCount: number): LivenessResult {
  const key = identityKey(agent);
  if (!endedReasonByIdentityKey.has(key)) {
    endedReasonByIdentityKey.set(key, reason);
    diagnostics.log('agent_identity_ended_remembered', { story: agent.story, agentId: agent.agentId, kind: agent.kind, label: agent.label, sessionId: agent.sessionId, subagentId: agent.subagentId, registeredAt: agent.registeredAt, reason, why, storyStatusCount, rememberedIdentityCount: endedReasonByIdentityKey.size, effect: 'later liveness checks of this identity return this reason at once and read no statuses; a register_agent again or a new link gives the identity a new key, so it is checked afresh' });
  }

  return { isLive: false, reason };
}

function endedAsNotARow(agent: AgentIdentity, latestStatuses: LiveStatus[]): LivenessResult {
  const notARowReason = `ended: subagent "${agent.subagentId}" is not a row of the story session`;
  const currentSessionIds = new Set(latestStatuses.filter(status => status.kind === 'subagent').map(status => status.sessionId));
  const isEarlierSession = currentSessionIds.size > 0 && !currentSessionIds.has(agent.sessionId);
  if (!isEarlierSession) {
    diagnostics.detail('agent_identity_ended_not_remembered', { story: agent.story, agentId: agent.agentId, subagentId: agent.subagentId, sessionId: agent.sessionId, currentSessionIds: [...currentSessionIds], storyStatusCount: latestStatuses.length, reason: notARowReason, why: currentSessionIds.size === 0 ? 'the story has no subagent rows, so the current session is unknown and the identity is checked again next time' : 'the identity belongs to the current session, where a missing row can be a link made before the next status scan, so the identity is checked again next time' });
    return { isLive: false, reason: notARowReason };
  }

  return rememberEnded(agent, notARowReason, `the identity belongs to session ${agent.sessionId}, an earlier session of the story (the subagent rows are of ${[...currentSessionIds].join(', ')}), and a subagent row of an earlier session cannot come back`, latestStatuses.length);
}

export async function checkLiveness(store: AgentCommsStore, agent: AgentIdentity, readStatuses: ReadStatuses, nowMilliseconds: number): Promise<LivenessResult> {
  const rememberedReason = endedReasonByIdentityKey.get(identityKey(agent));
  if (rememberedReason !== undefined) {
    return { isLive: false, reason: rememberedReason, isEndedRemembered: true };
  }

  const statuses = await readStatuses(agent.story);
  if (agent.kind !== 'subagent') {
    const run = statuses.find(status => status.agentId === agent.agentId);
    if (run === undefined) {
      return { isLive: false, reason: `ended: no run "${agent.agentId}" is in the registry of story "${agent.story}"` };
    }

    if (run.state === 'running') {
      return { isLive: true, agent };
    }

    const runEndedReason = `ended: the run is ${run.state}`;
    return finalRunStates.has(run.state) ? rememberEnded(agent, runEndedReason, 'a finished or failed registry run does not run again under the same registration', statuses.length) : { isLive: false, reason: runEndedReason };
  }

  let rows = statuses.filter(status => status.kind === 'subagent' && status.sessionId === agent.sessionId);
  if (agent.subagentId !== undefined) {
    let linkedRow = rows.find(row => row.agentId === agent.subagentId);
    let latestStatuses = statuses;
    if (linkedRow === undefined) {
      latestStatuses = await readStatuses(agent.story, true);
      rows = latestStatuses.filter(status => status.kind === 'subagent' && status.sessionId === agent.sessionId);
      linkedRow = rows.find(row => row.agentId === agent.subagentId);
    }

    if (linkedRow === undefined) {
      return endedAsNotARow(agent, latestStatuses);
    }

    return linkedRow.state === 'running' ? { isLive: true, agent } : { isLive: false, reason: `ended: the subagent is ${linkedRow.state}` };
  }

  const registeredMilliseconds = Date.parse(agent.registeredAt);
  const linkedSubagentIds = new Set((await store.listAgents(agent.story)).flatMap(other => (other.subagentId === undefined ? [] : [other.subagentId])));
  const label = collapseWhitespace(agent.label);
  const candidates = rows
    .filter(row => !linkedSubagentIds.has(row.agentId) && Date.parse(row.startedAt) >= registeredMilliseconds && row.summary === label)
    .toSorted((leftRow, rightRow) => Date.parse(leftRow.startedAt) - Date.parse(rightRow.startedAt) || Number(stripRolePrefix(rightRow.role) === stripRolePrefix(agent.role)) - Number(stripRolePrefix(leftRow.role) === stripRolePrefix(agent.role)));
  if (candidates.length > 0) {
    const candidate = candidates[0];
    await store.linkAgent(agent.story, agent.agentId, candidate.agentId);
    return candidate.state === 'running' ? { isLive: true, agent, linkedSubagentId: candidate.agentId } : { isLive: false, reason: `ended: the subagent is ${candidate.state}` };
  }

  const unlinkedMilliseconds = nowMilliseconds - registeredMilliseconds;
  if (unlinkedMilliseconds > unlinkedLiveMilliseconds) {
    return { isLive: false, reason: unlinkedReason };
  }

  if (unlinkedMilliseconds > unlinkedWarningMilliseconds) {
    diagnostics.warn('agent_unlinked', { story: agent.story, agentId: agent.agentId, label: agent.label, unlinkedMilliseconds, action: 'still counted live until 10 minutes; the orchestrator should call link_agent' });
  }

  return { isLive: true, agent };
}

export async function findLiveAgent(store: AgentCommsStore, token: string, readStatuses: ReadStatuses, nowMilliseconds: number = Date.now()): Promise<LivenessResult> {
  const agent = await store.findAgentByToken(hashToken(token));
  if (agent === undefined) {
    return { isLive: false, reason: 'unknown token' };
  }

  return await checkLiveness(store, agent, readStatuses, nowMilliseconds);
}

export async function registerAgent(store: AgentCommsStore, registration: AgentRegistration, readStatuses: ReadStatuses, nowMilliseconds: number = Date.now()): Promise<{ agentId: string; token: string }> {
  if (registration.label === orchestratorName || registration.label === panelName) {
    throw new CommsRefusedError(`Refused: the label "${registration.label}" is reserved for the ${registration.label}. Use a different label.`);
  }

  let agentId = registration.agentId ?? randomUUID();
  const sameLabelAgents = (await store.listAgents(registration.story)).filter(other => other.label === registration.label && other.agentId !== agentId);
  for (const other of sameLabelAgents) {
    if (registration.agentId === undefined && registration.kind === 'subagent' && other.kind === 'subagent' && other.subagentId === undefined && other.sessionId === registration.sessionId) {
      agentId = other.agentId;
      continue;
    }

    if ((await checkLiveness(store, other, readStatuses, nowMilliseconds)).isLive) {
      throw new CommsRefusedError(`Refused: label "${registration.label}" is already live in story "${registration.story}" (agent ${other.agentId}). Use a different label.`);
    }
  }

  const token = randomBytes(16).toString('base64url');
  const sameAgent = registration.agentId === undefined ? undefined : (await store.listAgents(registration.story)).find(other => other.agentId === agentId);
  const previousTokenHashes = sameAgent === undefined ? [] : [...(sameAgent.previousTokenHashes ?? []), sameAgent.tokenHash];
  if (sameAgent === undefined) {
    diagnostics.log('agent_token_new', { agentId, story: registration.story, kind: registration.kind, role: registration.role, label: registration.label, isAgentIdGiven: registration.agentId !== undefined, reason: 'no earlier identity with this agentId, so only the new token is valid' });
  } else {
    diagnostics.log('agent_token_kept', { agentId, story: registration.story, kind: registration.kind, role: registration.role, label: registration.label, earlierRegisteredAt: sameAgent.registeredAt, keptTokenCount: previousTokenHashes.length, reason: 'the same agentId is registered again (a runner restart); the earlier tokens stay valid next to the new one, so a child still running with an earlier token in its stdin footer is not refused' });
  }

  await store.registerAgent({
    agentId,
    story: registration.story,
    sessionId: registration.sessionId,
    kind: registration.kind,
    role: registration.role,
    label: registration.label,
    tokenHash: hashToken(token),
    previousTokenHashes,
    registeredAt: new Date(nowMilliseconds).toISOString(),
  });
  return { agentId, token };
}

export async function linkAgent(store: AgentCommsStore, linkRequest: LinkRequest, readStatuses: ReadStatuses): Promise<{ isLinked: true }> {
  const agent = (await store.listAgents(linkRequest.story)).find(candidate => candidate.agentId === linkRequest.agentId);
  if (agent === undefined) {
    throw new CommsRefusedError(`Refused: no agent "${linkRequest.agentId}" is registered in story "${linkRequest.story}". Call register_agent first and pass its agentId.`);
  }

  if (agent.kind !== 'subagent') {
    throw new CommsRefusedError(`Refused: agent "${agent.agentId}" is a ${agent.kind} run, which is live through the registry and needs no link.`);
  }

  const rows = (await readStatuses(linkRequest.story)).filter(status => status.kind === 'subagent' && status.sessionId === agent.sessionId);
  if (!rows.some(row => row.agentId === linkRequest.subagentId)) {
    throw new CommsRefusedError(`Refused: "${linkRequest.subagentId}" is not a subagent row of the story session ${agent.sessionId}. Pass the id the Agent tool returned for the spawn.`);
  }

  await store.linkAgent(linkRequest.story, linkRequest.agentId, linkRequest.subagentId);
  return { isLinked: true };
}
