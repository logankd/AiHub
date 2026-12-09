import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSessionLost, markSilenceAlert } from '../src/server/storyAlerts.ts';

const minuteMilliseconds = 60_000;
const startMilliseconds = Date.parse('2026-01-01T12:00:00Z');

test('buildSessionLost_GateSetAndNoRecords_ReturnsGate', () => {
  const sessionLost = buildSessionLost({ id: 'sample-story', gate: '3 plan' }, []);

  assert.deepEqual(sessionLost, { gate: '3 plan', runningAgentIds: [], roles: [] });
});

test('buildSessionLost_NoGateAndOneRunningRecord_ReturnsItsId', () => {
  const records = [
    { agentId: 'agent-1', story: 'sample-story', role: 'implementer', state: 'running' },
    { agentId: 'agent-2', story: 'sample-story', role: 'reviewer', state: 'finished' },
  ];

  const sessionLost = buildSessionLost({ id: 'sample-story', gate: '-' }, records);

  assert.deepEqual(sessionLost, { gate: '-', runningAgentIds: ['agent-1'], roles: ['implementer'] });
});

test('buildSessionLost_NoGateAndNoRunningRecord_ReturnsUndefined', () => {
  const sessionLost = buildSessionLost({ id: 'sample-story', gate: '-' }, []);

  assert.equal(sessionLost, undefined);
});

test('markSilenceAlert_NineMinutesSilent_ReturnsFalse', () => {
  const silenceStartByAgentId = new Map<string, number>();

  assert.equal(markSilenceAlert(silenceStartByAgentId, 'agent-1', startMilliseconds, startMilliseconds + 9 * minuteMilliseconds, 10 * minuteMilliseconds), false);
});

test('markSilenceAlert_TenMinutesSilent_ReturnsTrue', () => {
  const silenceStartByAgentId = new Map<string, number>();

  assert.equal(markSilenceAlert(silenceStartByAgentId, 'agent-1', startMilliseconds, startMilliseconds + 10 * minuteMilliseconds), true);
});

test('markSilenceAlert_FifteenMinutesSilentAfterAlert_ReturnsFalse', () => {
  const silenceStartByAgentId = new Map<string, number>();
  markSilenceAlert(silenceStartByAgentId, 'agent-1', startMilliseconds, startMilliseconds + 10 * minuteMilliseconds);

  assert.equal(markSilenceAlert(silenceStartByAgentId, 'agent-1', startMilliseconds, startMilliseconds + 15 * minuteMilliseconds), false);
});

test('markSilenceAlert_ActivityThenFiveMinutes_ReturnsFalse', () => {
  const silenceStartByAgentId = new Map<string, number>();
  markSilenceAlert(silenceStartByAgentId, 'agent-1', startMilliseconds, startMilliseconds + 10 * minuteMilliseconds);
  const activityMilliseconds = startMilliseconds + 11 * minuteMilliseconds;

  assert.equal(markSilenceAlert(silenceStartByAgentId, 'agent-1', activityMilliseconds, activityMilliseconds + 5 * minuteMilliseconds), false);
});

test('markSilenceAlert_ActivityThenTenMinutes_ReturnsTrueAgain', () => {
  const silenceStartByAgentId = new Map<string, number>();
  markSilenceAlert(silenceStartByAgentId, 'agent-1', startMilliseconds, startMilliseconds + 10 * minuteMilliseconds);
  const activityMilliseconds = startMilliseconds + 11 * minuteMilliseconds;

  assert.equal(markSilenceAlert(silenceStartByAgentId, 'agent-1', activityMilliseconds, activityMilliseconds + 10 * minuteMilliseconds), true);
});
