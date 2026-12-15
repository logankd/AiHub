import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import type { CostSummary } from '../src/server/cost.ts';
import type { HubRunRow } from '../src/server/hubStore.ts';
import { readRunEvents } from '../src/server/runLog.ts';
import type { RunEvent, RunView } from '../src/server/runLog.ts';
import { buildSpendReport, measurePhases } from '../src/server/spendReport.ts';
import type { SpendReportDeps } from '../src/server/spendReport.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';
import { createTempStory } from './helpers/tempStory.ts';
import type { TempStory } from './helpers/tempStory.ts';

const sampleTokens = { input: 1, output: 1, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 };
const firstSessionId = '11111111-1111-1111-1111-111111111111';
const now = new Date('2026-12-14T12:00:00Z');
const millisecondsPerMinute = 60 * 1000;

const ownStories: TempStory[] = [];
let tempLogFolder: TempLogFolder;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-spend-report-test-');
});

after(async () => {
  await Promise.all(ownStories.map(ownStory => ownStory.cleanup()));
  await tempLogFolder.restore();
});

function buildEvent(ts: string, kind: string, fields: Record<string, unknown> = {}): RunEvent {
  return { ts, runId: 'sample-run', story: 'sample-story', sessionId: 'sample-session', source: 'aihub', kind, ...fields };
}

function buildFinished(agentId: string, ts: string, role: string, model: string, costUsd: number): RunEvent {
  return buildEvent(ts, 'agent_finished', { agentId, role, model, tokens: sampleTokens, costUsd });
}

function buildSessionCost(...modelCosts: { model: string; costUsd: number }[]): CostSummary {
  return {
    models: modelCosts.map(modelCost => ({ model: modelCost.model, tokens: sampleTokens, costUsd: modelCost.costUsd })),
    tokens: sampleTokens,
    costUsd: modelCosts.reduce((sum, modelCost) => sum + modelCost.costUsd, 0),
    isEstimated: false,
    unpricedModels: [],
  };
}

function buildFetchRun(startedAt: string, costUsd: number): HubRunRow {
  return { id: 'sample-fetch', trigger: 'manual', sources: [], startedAt, endedAt: null, status: 'done', attempt: 1, costUsd, durationMs: null, itemCounts: {}, error: null };
}

async function createOwnStory(stateText: string, events: RunEvent[]): Promise<TempStory> {
  const ownStory = await createTempStory();
  ownStories.push(ownStory);
  await writeStoryFiles(ownStory.storyRef.folder, stateText, events);
  return ownStory;
}

async function writeStoryFiles(storyFolder: string, stateText: string, events: RunEvent[]): Promise<void> {
  await mkdir(join(storyFolder, 'runs'), { recursive: true });
  await writeFile(join(storyFolder, 'state.md'), stateText);
  await writeFile(join(storyFolder, 'runs', 'sample-run.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
}

function buildDeps(ownStory: TempStory, extraStoryIds: string[], sessionCost: CostSummary | undefined, fetchRuns: HubRunRow[]): SpendReportDeps {
  const storyRoot = dirname(ownStory.storyRef.folder);
  return {
    listStories: async () => [ownStory.storyRef.story, ...extraStoryIds].map(storyId => ({ id: storyId, root: storyRoot, session: 'sample-session' })),
    readRunViews: storyFolder => readRunEvents(storyFolder),
    readTimeZone: async () => 'UTC',
    readAgentCost: async (_agentId, event) => ({ costUsd: event.costUsd as number }),
    readSessionCost: async () => sessionCost,
    listFetchRuns: () => fetchRuns,
  };
}

function keyedTotals(groups: { key: string; totalUsd: number }[]): Record<string, number> {
  return Object.fromEntries(groups.map(group => [group.key, group.totalUsd]));
}

test('buildSpendReport_AgentsSessionAndFetchRun_DayTotalIsTheirSum', async () => {
  const ownStory = await createOwnStory('Session: sample-session\n', [
    buildFinished('agent-one', '2026-12-13T08:00:00Z', 'reviewer', 'model-a', 1),
    buildFinished('agent-one', '2026-12-13T09:00:00Z', 'reviewer', 'model-a', 3),
    buildFinished('agent-two', '2026-12-14T08:00:00Z', 'implementer', 'model-a', 2),
    buildFinished('agent-old', '2026-12-11T08:00:00Z', 'implementer', 'model-a', 5),
    buildEvent('2026-12-14T09:00:00Z', 'note', { sessionId: firstSessionId }),
  ]);
  const deps = buildDeps(ownStory, [], buildSessionCost({ model: 'model-b', costUsd: 4 }), [buildFetchRun('2026-12-14T07:00:00Z', 0.5)]);

  const report = await buildSpendReport(deps, 3, now);

  assert.equal(report.fromDay, '2026-12-12');
  assert.deepEqual(report.byDay.map(group => group.key), ['2026-12-12', '2026-12-13', '2026-12-14']);
  assert.deepEqual(report.byDay.map(group => group.totalUsd), [0, 3, 6.5]);
  assert.equal(report.totalUsd, 9.5);
});

test('buildSpendReport_StoryWithProfileLineAndStoryWithout_GroupsUnderAihubNoneAndHub', async () => {
  const ownStory = await createOwnStory('Session: sample-session\nProfile: aihub\n', [buildFinished('agent-one', '2026-12-14T08:00:00Z', 'reviewer', 'model-a', 2)]);
  await writeStoryFiles(join(dirname(ownStory.storyRef.folder), 'other-story'), 'Session: sample-session\n', [buildFinished('agent-two', '2026-12-14T08:00:00Z', 'reviewer', 'model-a', 3)]);
  const deps = buildDeps(ownStory, ['other-story'], undefined, [buildFetchRun('2026-12-14T07:00:00Z', 0.5)]);

  const report = await buildSpendReport(deps, 3, now);

  assert.deepEqual(keyedTotals(report.byProfile), { aihub: 2, none: 3, hub: 0.5 });
});

test('buildSpendReport_OneStory_ShowsAgentAndOrchestratorCostApart', async () => {
  const ownStory = await createOwnStory('Session: sample-session\n', [
    buildFinished('agent-one', '2026-12-14T08:00:00Z', 'reviewer', 'model-a', 2),
    buildEvent('2026-12-14T09:00:00Z', 'note', { sessionId: firstSessionId }),
  ]);
  const deps = buildDeps(ownStory, [], buildSessionCost({ model: 'model-b', costUsd: 4 }), []);

  const report = await buildSpendReport(deps, 3, now);

  assert.equal(report.byStory.length, 1);
  assert.equal(report.byStory[0].key, 'sample-story');
  assert.equal(report.byStory[0].agentUsd, 2);
  assert.equal(report.byStory[0].orchestratorUsd, 4);
});

test('buildSpendReport_AgentRolesAndSession_GroupsByRoleWithOrchestratorAndHubFetch', async () => {
  const ownStory = await createOwnStory('Session: sample-session\n', [
    buildFinished('agent-one', '2026-12-14T08:00:00Z', 'reviewer', 'model-a', 1),
    buildFinished('agent-two', '2026-12-14T08:30:00Z', 'implementer', 'model-a', 2),
    buildEvent('2026-12-14T09:00:00Z', 'note', { sessionId: firstSessionId }),
  ]);
  const deps = buildDeps(ownStory, [], buildSessionCost({ model: 'model-b', costUsd: 4 }), [buildFetchRun('2026-12-14T07:00:00Z', 0.5)]);

  const report = await buildSpendReport(deps, 3, now);

  assert.deepEqual(keyedTotals(report.byRole), { orchestrator: 4, implementer: 2, reviewer: 1, 'hub-fetch': 0.5 });
});

test('buildSpendReport_SessionWithTwoModels_GroupsByModel', async () => {
  const ownStory = await createOwnStory('Session: sample-session\n', [buildEvent('2026-12-14T09:00:00Z', 'note', { sessionId: firstSessionId })]);
  const deps = buildDeps(ownStory, [], buildSessionCost({ model: 'model-b', costUsd: 4 }, { model: 'model-c', costUsd: 1.5 }), []);

  const report = await buildSpendReport(deps, 3, now);

  assert.deepEqual(keyedTotals(report.byModel), { 'model-b': 4, 'model-c': 1.5 });
});

test('measurePhases_TwoTransitionsThenRunEnded_GivesTenAndFifteenMinutes', () => {
  const startMilliseconds = Date.parse('2026-12-14T08:00:00Z');
  const runViews: RunView[] = [{
    runId: 'sample-run',
    events: [
      buildEvent('2026-12-14T08:00:00Z', 'phase', { text: 'set: Phase: 1 intake -> 2 grill' }),
      buildEvent('2026-12-14T08:10:00Z', 'phase', { text: 'set: Phase: 2 grill -> 3 plan; Next: write the plan' }),
      buildEvent('2026-12-14T08:25:00Z', 'run_ended'),
    ],
  }];

  const measure = measurePhases(runViews);

  assert.deepEqual(measure.segments, [
    { phase: '2 grill', startMilliseconds, milliseconds: 10 * millisecondsPerMinute },
    { phase: '3 plan', startMilliseconds: startMilliseconds + 10 * millisecondsPerMinute, milliseconds: 15 * millisecondsPerMinute },
  ]);
  assert.equal(measure.unparsedPhaseEvents, 0);
});

test('measurePhases_PhaseEventWithDetailsToThenRunEnded_GivesTenMinutesAndNoUnparsed', () => {
  const startMilliseconds = Date.parse('2026-12-14T08:00:00Z');
  const runViews: RunView[] = [{
    runId: 'sample-run',
    events: [
      buildEvent('2026-12-14T08:00:00Z', 'phase', { text: 'Phase 2 grill', details: { from: '1 intake', to: '2 grill' } }),
      buildEvent('2026-12-14T08:10:00Z', 'run_ended'),
    ],
  }];

  const measure = measurePhases(runViews);

  assert.deepEqual(measure.segments, [{ phase: '2 grill', startMilliseconds, milliseconds: 10 * millisecondsPerMinute }]);
  assert.equal(measure.unparsedPhaseEvents, 0);
});
