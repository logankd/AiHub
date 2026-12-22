import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildUnreadCounts, listFinishedAgentIds, planSeenIds } from '../src/server/unreadCounts.ts';

const emptyRead = { ids: [], isReadGood: true };

function buildInput(overrides: Partial<Parameters<typeof buildUnreadCounts>[0]>): Parameters<typeof buildUnreadCounts>[0] {
  return {
    openGates: 0,
    stories: [],
    hub: undefined,
    inboxSource: undefined,
    slackSource: undefined,
    meetingsSeenAt: undefined,
    tasksSeenAt: undefined,
    agents: emptyRead,
    agentSeenIds: undefined,
    ledger: emptyRead,
    ledgerSeenIds: undefined,
    ...overrides,
  };
}

test('buildUnreadCounts_TwoNotesAfterLastVisit_MeetingsIsTwo', () => {
  const sinceValues: string[] = [];
  const hub = {
    countItemsSince: (source: string, sinceIso: string) => {
      sinceValues.push(`${source}|${sinceIso}`);
      return 2;
    },
    countTasksSince: () => 0,
    countNewItems: () => 0,
  };

  const counts = buildUnreadCounts(buildInput({ hub, meetingsSeenAt: '2026-12-21T08:00:00.000Z' }));

  assert.equal(counts.meetings, 2);
  assert.deepEqual(sinceValues, ['notes|2026-12-21T08:00:00.000Z']);
});

test('buildUnreadCounts_FinishedAgentNotSeen_AgentsIsOne', () => {
  const sessions = [{ agents: [{ agentId: 'agent-old', isFinished: true }, { agentId: 'agent-new', isFinished: true }, { agentId: 'agent-busy', isFinished: false }] }];
  const runs = [{ agentId: 'run-failed', state: 'failed' }, { agentId: 'run-running', state: 'running' }];
  const finishedIds = listFinishedAgentIds(sessions, runs);

  const counts = buildUnreadCounts(buildInput({ agents: { ids: finishedIds, isReadGood: true }, agentSeenIds: ['agent-old', 'run-failed'] }));

  assert.deepEqual(finishedIds, ['agent-old', 'agent-new', 'run-failed']);
  assert.equal(counts.agents, 1);
});

test('buildUnreadCounts_LedgerRowNotInSeenSet_LedgerIsOne', () => {
  const counts = buildUnreadCounts(buildInput({ ledger: { ids: ['done:A1', 'outstanding:B2'], isReadGood: true }, ledgerSeenIds: ['done:A1'] }));

  assert.equal(counts.ledger, 1);
});

test('buildUnreadCounts_FailedLedgerRead_KeepsSeenSet', () => {
  const failedRead = { ids: [], isReadGood: false };

  const counts = buildUnreadCounts(buildInput({ ledger: failedRead, ledgerSeenIds: ['done:A1'] }));
  const plan = planSeenIds(failedRead);

  assert.equal(counts.ledger, 0);
  assert.equal(plan.action, 'skip');
});

test('planSeenIds_GoodReadWithRows_StoresTheIds', () => {
  const plan = planSeenIds({ ids: ['done:A1'], isReadGood: true });

  assert.deepEqual(plan, { action: 'store', ids: ['done:A1'] });
});

test('buildUnreadCounts_StoriesWithOneOpenGate_StoriesIsOne', () => {
  const counts = buildUnreadCounts(buildInput({ openGates: 3, stories: [{ isDone: false, gate: 'plan' }, { isDone: false, gate: '-' }, { isDone: true, gate: 'plan' }] }));

  assert.equal(counts.stories, 1);
  assert.equal(counts.today, 3);
});
