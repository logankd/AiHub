import { createHash } from 'node:crypto';

export const accessRequestKind = 'access_request' as const;
export const waitRegisteredKind = 'wait_registered' as const;
export const waitClearedKind = 'wait_cleared' as const;
export const contractReadyKind = 'contract_ready' as const;
export const waitDeadlockKind = 'wait_deadlock' as const;
export const waitTargetEndedKind = 'wait_target_ended' as const;
export const deadlockStatus = 'deadlock' as const;
export const targetEndedStatus = 'target_ended' as const;
export const escalatedStatus = 'escalated' as const;
export const peerHopEscalatedEvent = 'peer_hop_escalated' as const;

export type ItemKind =
  | 'message'
  | typeof accessRequestKind
  | 'access_answer'
  | typeof waitRegisteredKind
  | typeof waitClearedKind
  | typeof contractReadyKind
  | typeof waitDeadlockKind
  | typeof waitTargetEndedKind;
export type RequestKind = 'read-file' | 'other';
export type DecisionOutcome = 'approved' | 'refused' | 'granted' | 'escalated';
export type Decider = 'panel' | 'orchestrator';
export type RequestStatus = 'pending' | 'approved' | 'escalated' | 'granted' | 'refused';
export type IdentityKind = 'subagent' | 'headless' | 'visible';
export type DecisionScope = 'once' | 'story';

export const orchestratorName = 'orchestrator';
export const panelName = 'panel';
export const maxTextBytes = 4096;
export const maxProgressCharacters = 200;
export const progressIntervalMilliseconds = 15_000;
export const maxMessagesPerMinute = 30;
export const maxPendingRequests = 5;
export const duplicateWindowMilliseconds = 60_000;
export const messageWindowMilliseconds = 60_000;

const waitBookkeepingKinds = new Set<ItemKind>([
  waitRegisteredKind,
  waitClearedKind,
  waitDeadlockKind,
  waitTargetEndedKind,
]);

export function isWaitBookkeepingKind(kind: ItemKind): boolean {
  return waitBookkeepingKinds.has(kind);
}

export class CommsRefusedError extends Error {}

export interface CommsItem {
  id: string;
  ts: string;
  from: string;
  to: string;
  kind: ItemKind;
  text: string;
  requestId?: string;
  requestKind?: RequestKind;
  outcome?: DecisionOutcome;
  stagedPath?: string;
  target?: string;
  scope?: DecisionScope;
  option?: number;
  ruleId?: string;
  threadId?: string;
  hop?: number;
  waitId?: string;
  topic?: string;
  timeoutMs?: number;
  cycle?: string[];
  reason?: string;
  contract?: string;
  slice?: number;
}

export type NewItem =
  | { kind: 'message'; from: string; to: string; text: string; threadId?: string; hop?: number }
  | { kind: typeof accessRequestKind; from: string; requestKind: RequestKind; text: string; target?: string }
  | { kind: typeof waitRegisteredKind; from: string; to: string; waitId: string; topic: string; timeoutMs: number; text: string }
  | { kind: typeof waitClearedKind; from: string; to: string; waitId: string; reason: string; text: string }
  | { kind: typeof contractReadyKind; from: string; to: string; contract: string; topic?: string; slice?: number; text: string }
  | { kind: typeof waitDeadlockKind; from: string; to: string; waitId: string; topic: string; cycle: string[]; text: string }
  | { kind: typeof waitTargetEndedKind; from: string; to: string; waitId: string; topic: string; reason: string; text: string };

export interface AppendResult {
  item: CommsItem;
  isDuplicate: boolean;
}

export interface Decision {
  requestId: string;
  decider: Decider;
  outcome: DecisionOutcome;
  text: string;
  stagedPath?: string;
  scope?: DecisionScope;
  option?: number;
  ruleId?: string;
}

export interface DecisionRoute {
  from: string;
  to: string;
}

export interface RequestView {
  requestId: string;
  from: string;
  requestKind: RequestKind;
  target?: string;
  text: string;
  requestedAt: string;
  status: RequestStatus;
  isPanelDecided: boolean;
  answers: CommsItem[];
}

export interface AgentIdentity {
  agentId: string;
  story: string;
  sessionId: string;
  kind: IdentityKind;
  role: string;
  label: string;
  tokenHash: string;
  previousTokenHashes?: string[];
  registeredAt: string;
  subagentId?: string;
  slice?: number;
  ownerAgentId?: string;
}

export interface ProgressRecord {
  text: string;
  ts: string;
  droppedCount: number;
}

export interface ProgressKeepResult {
  isKept: boolean;
  droppedCount: number;
}

export interface Cursor {
  lastItemId: string;
  itemIndex: number;
  lastReturnedItemId?: string;
}

export interface StoryRef {
  story: string;
  folder: string;
}

export interface RecentSend {
  to: string;
  textHash: string;
  itemId: string;
  ts: number;
}

export interface AgentCommsStore {
  registerAgent(identity: AgentIdentity): Promise<void>;
  linkAgent(story: string, agentId: string, subagentId: string): Promise<void>;
  findAgentByToken(tokenHash: string): Promise<AgentIdentity | undefined>;
  listAgents(story: string): Promise<AgentIdentity[]>;
  saveProgress(story: string, agentId: string, text: string): Promise<ProgressKeepResult>;
  readProgress(story: string): Promise<Record<string, ProgressRecord>>;
  appendItem(storyRef: StoryRef, newItem: NewItem): Promise<AppendResult>;
  readItems(storyRef: StoryRef): Promise<CommsItem[]>;
  readUnread(storyRef: StoryRef, reader: string): Promise<CommsItem[]>;
  peekUnread(storyRef: StoryRef, reader: string): Promise<CommsItem[]>;
  listRequests(storyRef: StoryRef): Promise<RequestView[]>;
  decideRequest(storyRef: StoryRef, decision: Decision): Promise<CommsItem>;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function routeRequest(requestKind: RequestKind): string {
  return requestKind === 'read-file' ? orchestratorName : panelName;
}

export function checkTextSize(text: string): void {
  const bytes = Buffer.byteLength(text);
  if (bytes > maxTextBytes) {
    throw new CommsRefusedError(`Refused: the text is ${bytes} bytes; the limit is ${maxTextBytes} bytes. Shorten it or write the content to a file under the story folder and send the path.`);
  }
}

export function findDuplicateSend(recentSends: RecentSend[], to: string, textHash: string, nowMilliseconds: number): RecentSend | undefined {
  return recentSends.find(recentSend => recentSend.to === to && recentSend.textHash === textHash && nowMilliseconds - recentSend.ts < duplicateWindowMilliseconds);
}

export function foldRequests(items: CommsItem[]): RequestView[] {
  const requestsById = new Map<string, RequestView>();
  for (const item of items) {
    if (item.kind === 'access_request') {
      requestsById.set(item.id, {
        requestId: item.id,
        from: item.from,
        requestKind: item.requestKind as RequestKind,
        text: item.text,
        requestedAt: item.ts,
        status: 'pending',
        isPanelDecided: false,
        answers: [],
        ...(item.target === undefined ? {} : { target: item.target }),
      });
      continue;
    }

    if (item.kind === 'access_answer') {
      const request = requestsById.get(item.requestId as string);
      if (request === undefined) {
        continue;
      }

      request.answers.push(item);
      request.status = item.outcome as RequestStatus;
      if (item.from === panelName) {
        request.isPanelDecided = true;
      }
    }
  }

  return [...requestsById.values()];
}

export function isWaitingForPanel(request: RequestView): boolean {
  return request.status === 'escalated' || (request.requestKind === 'other' && request.status === 'pending');
}

export function countOpenRequests(requests: RequestView[], agentId: string): number {
  return requests.filter(request => request.from === agentId && request.status !== 'granted' && request.status !== 'refused').length;
}

export function planDecision(request: RequestView, decider: Decider, outcome: DecisionOutcome): DecisionRoute {
  if (request.status === 'granted' || request.status === 'refused') {
    throw new CommsRefusedError(`Refused: request ${request.requestId} is already answered (${request.status}). Each request is answered once.`);
  }

  if (decider === 'panel') {
    if (outcome !== 'approved' && outcome !== 'refused') {
      throw new CommsRefusedError(`Refused: the panel decides approved or refused, not "${outcome}".`);
    }

    if (request.isPanelDecided) {
      throw new CommsRefusedError(`Refused: the panel already decided request ${request.requestId}. The panel decides once.`);
    }

    if (request.requestKind === 'read-file' && request.status !== 'escalated') {
      throw new CommsRefusedError(`Refused: request ${request.requestId} is a read-file request, which the orchestrator answers first. The panel decides it only after the orchestrator escalates it.`);
    }

    return outcome === 'approved' ? { from: panelName, to: orchestratorName } : { from: panelName, to: request.from };
  }

  if (outcome === 'approved') {
    throw new CommsRefusedError('Refused: only the panel approves. The orchestrator answers granted, refused or escalated.');
  }

  if (request.status === 'escalated') {
    throw new CommsRefusedError(`Refused: request ${request.requestId} is escalated and waits on the panel.`);
  }

  if (outcome === 'escalated') {
    if (request.requestKind !== 'read-file' || request.status !== 'pending') {
      throw new CommsRefusedError(`Refused: request ${request.requestId} (${request.requestKind}, ${request.status}) cannot be escalated; only a pending read-file request can.`);
    }

    return { from: orchestratorName, to: panelName };
  }

  if (outcome === 'granted' && request.requestKind === 'other' && request.status !== 'approved') {
    throw new CommsRefusedError(`Refused: request ${request.requestId} is kind other; granting it needs the panel's approval first.`);
  }

  return { from: orchestratorName, to: request.from };
}

export function resolveCursorStart(items: CommsItem[], cursor: Cursor | undefined): { startIndex: number; isCursorLost: boolean } {
  if (cursor === undefined) {
    return { startIndex: 0, isCursorLost: false };
  }

  if (items[cursor.itemIndex]?.id === cursor.lastItemId) {
    return { startIndex: cursor.itemIndex + 1, isCursorLost: false };
  }

  const movedIndex = items.findIndex(item => item.id === cursor.lastItemId);
  if (movedIndex >= 0) {
    return { startIndex: movedIndex + 1, isCursorLost: false };
  }

  return { startIndex: items.length, isCursorLost: true };
}

export function mapProgressByRowId(agents: AgentIdentity[], progressByAgentId: Record<string, ProgressRecord>): Map<string, ProgressRecord> {
  const progressByRowId = new Map<string, ProgressRecord>();
  for (const agent of agents) {
    const progress = progressByAgentId[agent.agentId];
    if (progress !== undefined) {
      progressByRowId.set(agent.subagentId ?? agent.agentId, progress);
    }
  }

  return progressByRowId;
}

export function applyProgressSummaries<TStatus extends { agentId: string; state: string; summary: string }>(statuses: TStatus[], agents: AgentIdentity[], progressByAgentId: Record<string, ProgressRecord>): TStatus[] {
  const progressByRowId = mapProgressByRowId(agents, progressByAgentId);
  return statuses.map(status => {
    const progress = progressByRowId.get(status.agentId);
    return status.state === 'running' && progress !== undefined ? { ...status, summary: progress.text } : status;
  });
}
