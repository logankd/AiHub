import {
  contractReadyKind,
  deadlockStatus,
  orchestratorName,
  targetEndedStatus,
  waitClearedKind,
  waitDeadlockKind,
  waitRegisteredKind,
  waitTargetEndedKind,
} from './agentComms.ts';
import type { AgentIdentity, CommsItem } from './agentComms.ts';

export const maxActiveWaitsPerAgent = 5;
export const maxPeerHops = 2;
export const maxThreadsPerPair = 2;
export const maxHopThreadHistory = 200;
export const threadIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const maxPeerExcerptCharacters = 300;
const maxResolvedWaitHistory = 200;
const maxContractHistory = 200;
const rolePrefix = 'rs-';
const implementerRole = 'implementer';
const scoutRole = 'scout';
const threadSegment = ':thread:';
const owningImplementerSenderRoles = new Set(['slice-tester', 'verifier', 'test-updater']);
const labelSuffixPattern = /-(\d+)$/;
const mutationVerbFragment = '(?:modif(?:y|ied|ying)|edit(?:ed|ing)?|updat(?:e|ed|ing)|chang(?:e|ed|ing)|rewrit(?:e|ing|ten)|rewrote|alter(?:ed|ing)?|override|overrode|amend(?:ed|ing)?)';
const planContractMutationPattern = new RegExp(
  `\\b${mutationVerbFragment}\\b(?:(?!\\b${mutationVerbFragment}\\b)[^.]){0,40}\\b(?:plan\\.md\\b[^.]{0,30}\\bcontract|contract(?:s)?\\b[^.]{0,30}\\bplan\\.md)\\b`,
  'gi',
);
const planContractTrailingNegationPattern = new RegExp(
  `\\b(?:cannot|can't|do not|don't|must not|never|not permitted to|refused to)\\s+(?:${mutationVerbFragment}\\s+(?:or|and)\\s+)?$`,
  'i',
);
const controlCharacterPattern = /[\u0000-\u001f\u007f]+/g;
const whitespacePattern = /\s+/g;

export interface WaitEdge {
  waitId: string;
  from: string;
  to: string;
  topic: string;
  timeoutMs: number;
  registeredAt: string;
  itemId: string;
}

type WaitResolutionOutcome = 'cleared' | typeof deadlockStatus | typeof targetEndedStatus | typeof contractReadyKind;

export interface ResolvedWait {
  waitId: string;
  from: string;
  to: string;
  topic: string;
  outcome: WaitResolutionOutcome;
  resolvedAt: string;
  outcomeItemId: string;
  reason?: string;
  cycle?: string[];
  contract?: string;
}

interface ContractSignal {
  itemId: string;
  from: string;
  to: string;
  contract: string;
  topic?: string;
  slice?: number;
  text: string;
  ts: string;
}

export interface PeerState {
  activeWaits: WaitEdge[];
  resolvedWaits: ResolvedWait[];
  contracts: ContractSignal[];
  hopCountsByThread: Record<string, number>;
}

export interface PeerEscalation {
  story: string;
  kind: typeof deadlockStatus | typeof targetEndedStatus | 'hop_cap';
  fromAgentId: string;
  targetAgentId?: string;
  threadKey?: string;
  cycle?: string[];
  reason: string;
  untrustedPeerExcerpt: string;
}

type PeerRouteResult = { isAllowed: true } | { isAllowed: false; reason: string };

function normalizeRole(role: string): string {
  const lowered = role.trim().toLowerCase();
  return lowered.startsWith(rolePrefix) ? lowered.slice(rolePrefix.length) : lowered;
}

function formatCandidates(candidates: AgentIdentity[]): string {
  return candidates.map(candidate => `${candidate.label} (${candidate.agentId})`).join(', ');
}

function allowedTargetsHint(senderRole: string): string {
  if (senderRole === implementerRole) {
    return `${implementerRole}, ${scoutRole}, ${orchestratorName}`;
  }

  if (owningImplementerSenderRoles.has(senderRole)) {
    return `owning ${implementerRole}, ${scoutRole}, ${orchestratorName}`;
  }

  return `${scoutRole}, ${orchestratorName}`;
}

export function canEmitContractReady(role: string): boolean {
  const normalizedRole = normalizeRole(role);
  return normalizedRole === implementerRole || normalizedRole === orchestratorName;
}

function computePairKey(fromAgentId: string, toAgentId: string): string {
  return fromAgentId < toAgentId ? `pair:${fromAgentId}:${toAgentId}` : `pair:${toAgentId}:${fromAgentId}`;
}

export function validateThreadId(threadId: string | undefined): string | undefined {
  if (threadId === undefined) {
    return undefined;
  }

  if (!threadIdPattern.test(threadId)) {
    return `Refused: invalid threadId "${sanitizePeerExcerpt(threadId)}". Must be 1 to 64 characters starting with alphanumeric and containing only letters, digits, ".", "_", or "-".`;
  }

  return undefined;
}

export function computeThreadKey(fromAgentId: string, toAgentId: string, threadId?: string): string {
  const pairKey = computePairKey(fromAgentId, toAgentId);
  if (threadId === undefined || threadId === '' || threadId === pairKey) {
    return pairKey;
  }

  const threadPrefix = `${pairKey}${threadSegment}`;
  if (threadId.startsWith(threadPrefix)) {
    return threadId;
  }

  return `${threadPrefix}${threadId}`;
}

export function readThreadHopCount(hopCountsByThread: Record<string, number>, threadKey: string): number {
  return Object.hasOwn(hopCountsByThread, threadKey) ? hopCountsByThread[threadKey] : 0;
}

export function countPairThreads(hopCountsByThread: Record<string, number>, fromAgentId: string, toAgentId: string): number {
  const pairKey = computePairKey(fromAgentId, toAgentId);
  const threadPrefix = `${pairKey}${threadSegment}`;
  let count = 0;
  for (const key of Object.keys(hopCountsByThread)) {
    if (key === pairKey || key.startsWith(threadPrefix)) {
      count += 1;
    }
  }

  return count;
}

export function sanitizePeerExcerpt(text: string): string {
  return text.replace(controlCharacterPattern, ' ').replace(whitespacePattern, ' ').trim().slice(0, maxPeerExcerptCharacters);
}

export function checkPlanContractMutation(text: string): string | undefined {
  const normalizedText = text.replace(whitespacePattern, ' ').trim();
  for (const match of normalizedText.matchAll(planContractMutationPattern)) {
    const matchIndex = match.index ?? 0;
    const preceding = normalizedText.slice(Math.max(0, matchIndex - 40), matchIndex);
    if (!planContractTrailingNegationPattern.test(preceding)) {
      return `Refused: peers cannot modify plan.md contracts without ${orchestratorName} sign-off. Escalate to "${orchestratorName}" instead.`;
    }
  }

  return undefined;
}

export function foldPeerState(items: CommsItem[]): PeerState {
  const activeById = new Map<string, WaitEdge>();
  const resolvedWaits: ResolvedWait[] = [];
  const contracts: ContractSignal[] = [];
  const hopCountsMap = new Map<string, number>();

  for (const item of items) {
    if (item.kind === waitRegisteredKind && item.waitId !== undefined) {
      activeById.set(item.waitId, {
        waitId: item.waitId,
        from: item.from,
        to: item.to,
        topic: item.topic ?? '',
        timeoutMs: item.timeoutMs ?? 0,
        registeredAt: item.ts,
        itemId: item.id,
      });
      continue;
    }

    if (item.kind === waitClearedKind && item.waitId !== undefined) {
      const edge = activeById.get(item.waitId);
      if (edge !== undefined) {
        activeById.delete(item.waitId);
        resolvedWaits.push({
          waitId: edge.waitId,
          from: edge.from,
          to: edge.to,
          topic: edge.topic,
          outcome: 'cleared',
          resolvedAt: item.ts,
          outcomeItemId: item.id,
          ...(item.reason === undefined ? {} : { reason: item.reason }),
        });
      }

      continue;
    }

    if (item.kind === waitDeadlockKind && item.waitId !== undefined) {
      const edge = activeById.get(item.waitId);
      activeById.delete(item.waitId);
      resolvedWaits.push({
        waitId: item.waitId,
        from: edge?.from ?? item.to,
        to: edge?.to ?? item.from,
        topic: edge?.topic ?? item.topic ?? '',
        outcome: deadlockStatus,
        resolvedAt: item.ts,
        outcomeItemId: item.id,
        ...(item.cycle === undefined ? {} : { cycle: item.cycle }),
      });
      continue;
    }

    if (item.kind === waitTargetEndedKind && item.waitId !== undefined) {
      const edge = activeById.get(item.waitId);
      activeById.delete(item.waitId);
      resolvedWaits.push({
        waitId: item.waitId,
        from: edge?.from ?? item.to,
        to: edge?.to ?? item.from,
        topic: edge?.topic ?? item.topic ?? '',
        outcome: targetEndedStatus,
        resolvedAt: item.ts,
        outcomeItemId: item.id,
        ...(item.reason === undefined ? {} : { reason: item.reason }),
      });
      continue;
    }

    if (item.kind === contractReadyKind) {
      contracts.push({
        itemId: item.id,
        from: item.from,
        to: item.to,
        contract: item.contract ?? '',
        ...(item.topic === undefined ? {} : { topic: item.topic }),
        ...(item.slice === undefined ? {} : { slice: item.slice }),
        text: item.text,
        ts: item.ts,
      });
      for (const [waitId, edge] of [...activeById.entries()]) {
        const isTopicMatch = item.topic === undefined || item.topic === edge.topic;
        if (edge.from === item.to && edge.to === item.from && isTopicMatch) {
          activeById.delete(waitId);
          resolvedWaits.push({
            waitId: edge.waitId,
            from: edge.from,
            to: edge.to,
            topic: edge.topic,
            outcome: contractReadyKind,
            resolvedAt: item.ts,
            outcomeItemId: item.id,
            ...(item.contract === undefined ? {} : { contract: item.contract }),
          });
        }
      }

      continue;
    }

    if (item.kind === 'message' && item.from !== orchestratorName && item.to !== orchestratorName) {
      const threadKey = computeThreadKey(item.from, item.to, item.threadId);
      const existingCount = hopCountsMap.get(threadKey);
      if (existingCount !== undefined) {
        hopCountsMap.set(threadKey, existingCount + 1);
      } else if (hopCountsMap.size < maxHopThreadHistory) {
        hopCountsMap.set(threadKey, 1);
      }
    }
  }

  const hopCountsByThread: Record<string, number> = {};
  for (const [threadKey, count] of hopCountsMap) {
    Object.defineProperty(hopCountsByThread, threadKey, {
      value: count,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  return {
    activeWaits: [...activeById.values()],
    resolvedWaits: resolvedWaits.length > maxResolvedWaitHistory ? resolvedWaits.slice(-maxResolvedWaitHistory) : resolvedWaits,
    contracts: contracts.length > maxContractHistory ? contracts.slice(-maxContractHistory) : contracts,
    hopCountsByThread,
  };
}

export function findWaitCycle(edges: WaitEdge[], startFrom: string, startTo: string): string[] | undefined {
  if (startFrom === startTo) {
    return [startFrom, startFrom];
  }

  const neighborsByFrom = new Map<string, string[]>();
  for (const edge of edges) {
    const existing = neighborsByFrom.get(edge.from) ?? [];
    existing.push(edge.to);
    neighborsByFrom.set(edge.from, existing);
  }

  const visited = new Set<string>([startTo]);
  const parentByNode = new Map<string, string>();
  const stack: string[] = [startTo];

  while (stack.length > 0) {
    const currentNode = stack.pop() as string;
    const neighbors = neighborsByFrom.get(currentNode) ?? [];
    for (const neighbor of neighbors) {
      if (neighbor === startFrom) {
        const cyclePath: string[] = [startFrom];
        let traceNode: string | undefined = currentNode;
        while (traceNode !== undefined) {
          cyclePath.push(traceNode);
          traceNode = parentByNode.get(traceNode);
        }

        cyclePath.reverse();
        cyclePath.push(startTo);
        return cyclePath;
      }

      if (!visited.has(neighbor)) {
        visited.add(neighbor);
        parentByNode.set(neighbor, currentNode);
        stack.push(neighbor);
      }
    }
  }

  return undefined;
}

export function checkPeerRoute(sender: AgentIdentity, recipient: AgentIdentity | 'orchestrator', storyAgents: AgentIdentity[], liveAgentIds: Set<string>, options?: { isTargetEnded?: boolean }): PeerRouteResult {
  if (recipient === orchestratorName) {
    return { isAllowed: true };
  }

  const senderRole = normalizeRole(sender.role);
  const recipientRole = normalizeRole(recipient.role);
  if (senderRole === orchestratorName || recipientRole === scoutRole) {
    return { isAllowed: true };
  }

  if (senderRole === implementerRole && recipientRole === implementerRole) {
    return { isAllowed: true };
  }

  if (owningImplementerSenderRoles.has(senderRole) && recipientRole === implementerRole) {
    const isIncludingEnded = options?.isTargetEnded === true;
    const candidateImplementers = storyAgents.filter(candidate => normalizeRole(candidate.role) === implementerRole && (isIncludingEnded || liveAgentIds.has(candidate.agentId)));

    if (sender.ownerAgentId !== undefined) {
      if (recipient.agentId === sender.ownerAgentId) {
        return { isAllowed: true };
      }

      return { isAllowed: false, reason: `Refused: ${senderRole} "${sender.label}" may only message its owning ${implementerRole} "${sender.ownerAgentId}". Allowed targets: ${sender.ownerAgentId}, ${scoutRole}, ${orchestratorName}.` };
    }

    if (sender.slice !== undefined) {
      const sliceImplementers = candidateImplementers.filter(candidate => candidate.slice === sender.slice);
      if (recipient.slice === sender.slice) {
        return { isAllowed: true };
      }

      if (sliceImplementers.length > 0) {
        return { isAllowed: false, reason: `Refused: ${senderRole} "${sender.label}" (slice ${sender.slice}) may only message slice ${sender.slice} ${implementerRole} (${formatCandidates(sliceImplementers)}). Allowed targets: ${formatCandidates(sliceImplementers)}, ${scoutRole}, ${orchestratorName}.` };
      }
    }

    const labelSuffixMatch = labelSuffixPattern.exec(sender.label);
    if (labelSuffixMatch !== null) {
      const expectedLabel = `${implementerRole}-${labelSuffixMatch[1]}`;
      const suffixImplementers = candidateImplementers.filter(candidate => candidate.label.toLowerCase() === expectedLabel);
      if (recipient.label.toLowerCase() === expectedLabel) {
        return { isAllowed: true };
      }

      if (suffixImplementers.length > 0) {
        return { isAllowed: false, reason: `Refused: ${senderRole} "${sender.label}" may only message matching ${expectedLabel} (${formatCandidates(suffixImplementers)}). Allowed targets: ${formatCandidates(suffixImplementers)}, ${scoutRole}, ${orchestratorName}.` };
      }
    }

    if (candidateImplementers.length === 1 && candidateImplementers[0].agentId === recipient.agentId) {
      return { isAllowed: true };
    }

    const candidateList = candidateImplementers.length > 0 ? formatCandidates(candidateImplementers) : 'none';
    const candidateLabel = isIncludingEnded ? 'Implementer' : `Live ${implementerRole}`;
    return { isAllowed: false, reason: `Refused: owning ${implementerRole} for ${senderRole} "${sender.label}" is ambiguous or does not match "${recipient.label}". ${candidateLabel} candidates: ${candidateList}. Allowed targets: ${allowedTargetsHint(senderRole)}.` };
  }

  return { isAllowed: false, reason: `Refused: role "${senderRole}" cannot send peer messages to role "${recipientRole}". Allowed targets: ${allowedTargetsHint(senderRole)}.` };
}
