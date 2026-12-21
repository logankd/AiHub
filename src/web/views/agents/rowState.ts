import type { Need } from '../../../server/needs.ts';
import type { RequestView } from '../../../server/agentComms.ts';
import type { CommsData } from '../../comms.ts';
import type { AgentSummary, HostedChatRow, RunCard, SessionSummary, StoryState } from '../../shared/types.ts';

export type RowGroup = 'input' | 'review' | 'working' | 'done';
export type RowMark = 'wait' | 'run' | 'done' | 'fail';

export interface RowDescription {
  group: RowGroup;
  mark: RowMark;
  text: string;
  sinceMilliseconds: number | null;
}

export const rowGroupOrder: RowGroup[] = ['input', 'review', 'working', 'done'];

export const rowGroupHeadings: Record<RowGroup, string> = {
  input: 'Needs input',
  review: 'Ready for review',
  working: 'Working',
  done: 'Done',
};

export function listPanelRequests(data: CommsData | undefined): RequestView[] {
  if (data === undefined) {
    return [];
  }

  return data.requests.filter(request => (request.requestKind === 'other' && request.status === 'pending') || request.status === 'escalated');
}

function findOpenGate(needs: Need[], session: SessionSummary, story: StoryState | undefined): Need | undefined {
  return needs.find(need => need.kind === 'gate' && ((story !== undefined && need.storyId === story.id) || need.sessionId === session.sessionId));
}

export function findChatReviewNeedId(needs: Need[], sessionId: string): string | undefined {
  const needId = `review:chat:${sessionId}`;
  return needs.some(need => need.id === needId) ? needId : undefined;
}

export function findRunReviewNeedId(needs: Need[], agentId: string): string | undefined {
  const needId = `review:run:${agentId}`;
  return needs.some(need => need.id === needId) ? needId : undefined;
}

export function describeLatestProgress(comms: CommsData | undefined): string | undefined {
  if (comms === undefined) {
    return undefined;
  }

  const records = Object.values(comms.progressByAgentId);
  if (records.length === 0) {
    return undefined;
  }

  const latest = records.reduce((leftRecord, rightRecord) => (Date.parse(rightRecord.ts) > Date.parse(leftRecord.ts) ? rightRecord : leftRecord));
  return latest.text;
}

export function describeSessionRow(session: SessionSummary, story: StoryState | undefined, chat: HostedChatRow | undefined, comms: CommsData | undefined, lostChats: HostedChatRow[], needs: Need[], runs: RunCard[]): RowDescription {
  const waitingRequests = listPanelRequests(comms);
  const gateNeed = findOpenGate(needs, session, story);
  const isLost = lostChats.some(lostChat => lostChat.sessionId === session.sessionId || (story !== undefined && lostChat.story?.id === story.id));
  const hasGate = story !== undefined && story.gate !== '' && story.gate !== '-';
  const gateText = hasGate ? story.gate : story?.phase ?? 'waiting for you';
  if (waitingRequests.length > 0) {
    const oldestRequestedAt = Math.min(...waitingRequests.map(request => Date.parse(request.requestedAt)));
    return { group: 'input', mark: 'wait', text: `${waitingRequests.length} access ${waitingRequests.length === 1 ? 'request' : 'requests'}`, sinceMilliseconds: Number.isNaN(oldestRequestedAt) ? null : oldestRequestedAt };
  }

  if (gateNeed !== undefined) {
    return { group: 'input', mark: 'wait', text: gateText, sinceMilliseconds: gateNeed.since };
  }

  if (chat?.lastLine === 'waiting') {
    const chatGateNeed = needs.find(need => need.kind === 'gate' && need.id.startsWith(`gate:chat:${session.sessionId}:`));
    return { group: 'input', mark: 'wait', text: 'waiting for you', sinceMilliseconds: chatGateNeed?.since ?? null };
  }

  if (isLost) {
    return { group: 'input', mark: 'wait', text: 'chat lost', sinceMilliseconds: null };
  }

  const hasRunningChild = session.agents.some(agent => !agent.isFinished)
    || runs.some(run => run.state === 'running' && (run.sessionId === session.sessionId || (story !== undefined && run.story === story.id)));
  if (session.status === 'busy' || hasRunningChild) {
    return { group: 'working', mark: 'run', text: story?.phase ?? 'working', sinceMilliseconds: null };
  }

  if (findChatReviewNeedId(needs, session.sessionId) !== undefined) {
    return { group: 'review', mark: 'done', text: 'ready for review', sinceMilliseconds: null };
  }

  return { group: 'done', mark: 'done', text: story?.phase ?? 'done', sinceMilliseconds: null };
}

export function describeRunRow(run: RunCard, needs: Need[]): RowDescription {
  if (run.state === 'running') {
    return { group: 'working', mark: 'run', text: run.state, sinceMilliseconds: null };
  }

  if (run.state === 'finished') {
    const group = findRunReviewNeedId(needs, run.agentId) === undefined ? 'done' : 'review';
    return { group, mark: 'done', text: run.state, sinceMilliseconds: null };
  }

  return { group: 'review', mark: 'fail', text: run.state, sinceMilliseconds: null };
}

export function describeSubagentRow(agent: AgentSummary): RowDescription {
  if (agent.isFinished) {
    return { group: 'done', mark: 'done', text: 'finished', sinceMilliseconds: null };
  }

  return { group: 'working', mark: 'run', text: 'running', sinceMilliseconds: null };
}
