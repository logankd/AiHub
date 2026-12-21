import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Need } from '../src/server/needs.ts';
import type { CommsData } from '../src/web/comms.ts';
import type { AgentSummary, RunCard, SessionSummary, StoryState } from '../src/web/shared/types.ts';
import { describeRunRow, describeSessionRow, describeSubagentRow } from '../src/web/views/agents/rowState.ts';

const session: SessionSummary = { tool: 'claude', pid: 10, sessionId: 'session-1', name: 'chat', cwd: 'C:/repo', startedAt: 0, status: 'idle', agents: [] };
const story = { id: 'story-1', session: 'session-1', phase: 'implement', gate: '-' } as StoryState;

function createNeed(id: string, kind: Need['kind'], extra: Partial<Need> = {}): Need {
  return { id, kind, title: 'title', line: 'line', since: 1000, actions: ['open'], ...extra };
}

function createRun(state: string): RunCard {
  return { agentId: 'agent-1', kind: 'headless', story: 'story-1', sessionId: 'session-1', role: 'implementer', state, summary: '' };
}

test('describeSessionRow_WithWaitingRequest_ReturnsInputWaitWithRequestAge', () => {
  const comms: CommsData = {
    items: [],
    progressByAgentId: {},
    requests: [{ requestId: 'r1', from: 'agent', requestKind: 'other', text: 'x', requestedAt: '2026-01-01T00:00:00.000Z', status: 'pending', isPanelDecided: false, answers: [] }],
  };
  const description = describeSessionRow(session, story, undefined, comms, [], [], []);
  assert.equal(description.group, 'input');
  assert.equal(description.mark, 'wait');
  assert.equal(description.sinceMilliseconds, Date.parse('2026-01-01T00:00:00.000Z'));
});

test('describeSessionRow_WithGateNeed_ReturnsInputWithGateSince', () => {
  const description = describeSessionRow(session, story, undefined, undefined, [], [createNeed('gate:1', 'gate', { storyId: 'story-1', since: 5000 })], []);
  assert.equal(description.group, 'input');
  assert.equal(description.sinceMilliseconds, 5000);
});

test('describeSessionRow_WithBusySession_ReturnsWorkingRun', () => {
  const description = describeSessionRow({ ...session, status: 'busy' }, story, undefined, undefined, [], [], []);
  assert.equal(description.group, 'working');
  assert.equal(description.mark, 'run');
});

test('describeSessionRow_WithChatReviewNeed_ReturnsReview', () => {
  const description = describeSessionRow(session, story, undefined, undefined, [], [createNeed('review:chat:session-1', 'review')], []);
  assert.equal(description.group, 'review');
});

test('describeSessionRow_WithoutNeeds_ReturnsDone', () => {
  const description = describeSessionRow(session, story, undefined, undefined, [], [], []);
  assert.equal(description.group, 'done');
  assert.equal(description.mark, 'done');
});

test('describeRunRow_WithFailedRun_ReturnsReviewFail', () => {
  const description = describeRunRow(createRun('failed'), []);
  assert.equal(description.group, 'review');
  assert.equal(description.mark, 'fail');
});

test('describeRunRow_WithFinishedRunAndReviewNeed_ReturnsReview', () => {
  assert.equal(describeRunRow(createRun('finished'), [createNeed('review:run:agent-1', 'review')]).group, 'review');
  assert.equal(describeRunRow(createRun('finished'), []).group, 'done');
});

test('describeSubagentRow_WithRunningAndFinishedAgent_ReturnsRunThenDone', () => {
  const agent: AgentSummary = { agentId: 'a', agentType: 'x', description: '', isFinished: false, startedAt: 0 };
  assert.equal(describeSubagentRow(agent).mark, 'run');
  assert.equal(describeSubagentRow({ ...agent, isFinished: true }).mark, 'done');
});
