import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RunEvent } from '../src/server/runLog.ts';
import { sumAgentSpendForDay } from '../src/server/todaySummary.ts';

const timeZone = 'Africa/Johannesburg';
const sampleTokens ={ input: 1, output: 1, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 };

function buildFinishedEvent(agentId: string, ts: string, costUsd: number): RunEvent {
  return { ts, runId: 'sample-run', story: 'sample-story', sessionId: 'sample-session', source: 'aihub', kind: 'agent_finished', agentId, tokens: sampleTokens, costUsd };
}

const readEventCost = async (_agentId: string, event: RunEvent) => ({ costUsd: event.costUsd as number });

test('sumAgentSpendForDay_TwoFinishesOfOneAgent_CountsTheLast', async () => {
  const events = [
    buildFinishedEvent('sample-agent', '2026-12-10T08:00:00Z', 1),
    buildFinishedEvent('sample-agent', '2026-12-10T09:00:00Z', 3),
    buildFinishedEvent('other-agent', '2026-12-10T10:00:00Z', 2),
  ];

  const spend = await sumAgentSpendForDay(events, '2026-12-10', timeZone, readEventCost);

  assert.deepEqual(spend, { costUsd: 5, agentCount: 2 });
});

test('sumAgentSpendForDay_EventOnAnotherLocalDay_IsExcluded', async () => {
  const events = [
    buildFinishedEvent('late-agent', '2026-12-10T22:30:00Z', 4),
    buildFinishedEvent('day-agent', '2026-12-10T08:00:00Z', 2),
  ];

  const spend = await sumAgentSpendForDay(events, '2026-12-10', timeZone, readEventCost);

  assert.deepEqual(spend, { costUsd: 2, agentCount: 1 });
});

test('sumAgentSpendForDay_TranscriptPathOutsideProjectsFolder_SkipsTheAgent', async () => {
  const outsideEvent = { ...buildFinishedEvent('outside-agent', '2026-12-10T08:00:00Z', 4), transcriptPath: '\\\\sample-server\\sample-share\\sample.jsonl' };
  const events = [outsideEvent, buildFinishedEvent('day-agent', '2026-12-10T09:00:00Z', 2)];
  const readAgentIds: string[] = [];

  const spend = await sumAgentSpendForDay(events, '2026-12-10', timeZone, async (agentId, event) => {
    readAgentIds.push(agentId);
    return await readEventCost(agentId, event);
  });

  assert.deepEqual(spend, { costUsd: 2, agentCount: 1 });
  assert.deepEqual(readAgentIds, ['day-agent']);
});
