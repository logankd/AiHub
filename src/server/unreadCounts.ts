import { notesSource } from './hubStore.ts';
import type { HubStore } from './hubStore.ts';

export interface UnreadCounts {
  today: number;
  meetings: number;
  agents: number;
  stories: number;
  inbox: number;
  slack: number;
  tasks: number;
  ledger: number;
}

export type HubCounter = Pick<HubStore, 'countNewItems' | 'countItemsSince' | 'countTasksSince'>;

export interface SeenIdsRead {
  ids: string[];
  isReadGood: boolean;
}

interface UnreadInput {
  openGates: number;
  stories: { isDone: boolean; gate: string }[];
  hub: HubCounter | undefined;
  inboxSource: string | undefined;
  slackSource: string | undefined;
  meetingsSeenAt: string | undefined;
  tasksSeenAt: string | undefined;
  agents: SeenIdsRead;
  agentSeenIds: string[] | undefined;
  ledger: SeenIdsRead;
  ledgerSeenIds: string[] | undefined;
}

type SeenIdsPlan = { action: 'store'; ids: string[] } | { action: 'skip'; reason: string };

interface RunLike {
  agentId: string;
  state: string;
}

interface SessionLike {
  agents: { agentId: string; isFinished: boolean }[];
}

function hasOpenGate(story: { isDone: boolean; gate: string }): boolean {
  return !story.isDone && story.gate !== '' && story.gate !== '-';
}

export function listFinishedAgentIds(sessions: SessionLike[], runs: RunLike[]): string[] {
  const finishedIds = new Set<string>();
  for (const session of sessions) {
    for (const agent of session.agents) {
      if (agent.isFinished) {
        finishedIds.add(agent.agentId);
      }
    }
  }

  for (const run of runs) {
    if (run.state === 'finished' || run.state === 'failed') {
      finishedIds.add(run.agentId);
    }
  }

  return [...finishedIds];
}

export function planSeenIds(read: SeenIdsRead): SeenIdsPlan {
  if (!read.isReadGood) {
    return { action: 'skip', reason: 'the read failed or a source did not answer' };
  }

  return { action: 'store', ids: read.ids };
}

function countUnseen(read: SeenIdsRead, seenIds: string[] | undefined): number {
  if (!read.isReadGood || seenIds === undefined) {
    return 0;
  }

  const seen = new Set(seenIds);
  return read.ids.filter(id => !seen.has(id)).length;
}

export function buildUnreadCounts(input: UnreadInput): UnreadCounts {
  const hub = input.hub;
  return {
    today: input.openGates,
    stories: input.stories.filter(hasOpenGate).length,
    meetings: hub === undefined || input.meetingsSeenAt === undefined ? 0 : hub.countItemsSince(notesSource, input.meetingsSeenAt),
    tasks: hub === undefined || input.tasksSeenAt === undefined ? 0 : hub.countTasksSince(input.tasksSeenAt),
    inbox: hub === undefined || input.inboxSource === undefined ? 0 : hub.countNewItems(input.inboxSource, 'noise'),
    slack: hub === undefined || input.slackSource === undefined ? 0 : hub.countNewItems(input.slackSource),
    agents: countUnseen(input.agents, input.agentSeenIds),
    ledger: countUnseen(input.ledger, input.ledgerSeenIds),
  };
}
