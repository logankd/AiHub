import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decidePostToolUse, decidePreToolUse } from '../src/server/connectorHook.ts';
import type { HookLogLine } from '../src/server/connectorHook.ts';
import { createSlackAdapter } from '../src/server/slackAdapter.ts';
import { buildSlackBlock, buildSlackRawResult, sampleChannelId, sampleUserId } from './helpers/slackFixture.ts';

const searchTool = 'mcp__claude_ai_Slack__slack_search_public_and_private';
const hookScriptPath = join(import.meta.dirname, '..', 'scripts', 'connector-hook.ts');
const firstFetchDependencies = { readSlackWindow: () => ({ lastCleanRunAt: undefined, resumeRanges: new Map() }), retentionDays: 30 };

function runHook(planFolder: string, hookInput: Record<string, unknown>) {
  const resultFolder = join(planFolder, 'results');
  mkdirSync(resultFolder, { recursive: true });
  const planPath = join(planFolder, 'plan.json');
  const calls = createSlackAdapter({ workspaceAlias: 'sample', userId: sampleUserId, channels: [] }, firstFetchDependencies).planCalls(undefined, new Date('2026-12-14T08:00:00.000Z'), 'UTC');
  writeFileSync(planPath, JSON.stringify({ runId: 'sample-run', attempt: 1, resultFolder, logPath: join(planFolder, 'hook-log.jsonl'), calls }));
  const hookResult = spawnSync(process.execPath, [hookScriptPath, planPath], { input: JSON.stringify(hookInput), encoding: 'utf8' });
  return { hookResult, resultFolder, calls };
}

function planFiveSlackCalls() {
  const adapter = createSlackAdapter({ workspaceAlias: 'sample', userId: sampleUserId, channels: ['sample-channel-one', 'sample-channel-two'] }, firstFetchDependencies);
  const calls = adapter.planCalls(undefined, new Date('2026-12-14T08:00:00.000Z'), 'UTC');
  const plan = { runId: 'sample-run', attempt: 1, resultFolder: 'sample-results', logPath: 'sample-log', calls };
  return { calls, plan };
}

test('decidePostToolUse_FiveSlackCallsAndOnePostWithoutCallId_DoesNotStopEarly', () => {
  const { calls, plan } = planFiveSlackCalls();
  const hookLogLines: HookLogLine[] = [
    { event: 'post', callId: calls[0].callId, decision: 'allow' },
    { event: 'post', callId: calls[1].callId, decision: 'allow' },
    { event: 'post', callId: calls[2].callId, decision: 'allow' },
    { event: 'post', callId: undefined, decision: 'allow' },
  ];

  const decision = decidePostToolUse({ tool_name: searchTool, tool_input: calls[3].pinnedInput }, plan, hookLogLines);

  assert.equal(calls.length, 5);
  assert.equal(decision.callId, calls[3].callId);
  assert.deepEqual(decision.output, {});
});

test('decidePostToolUse_FiveHeadCallsAndOneBackfill_StopsOnlyAfterBackfill', () => {
  const resumeRanges = new Map([['slack-dms', { after: '1797200000', before: '1797220000', failCount: 0 }]]);
  const adapter = createSlackAdapter(
    { workspaceAlias: 'sample', userId: sampleUserId, channels: ['sample-channel-one', 'sample-channel-two'] },
    { readSlackWindow: () => ({ lastCleanRunAt: new Date('2026-12-14T07:00:00.000Z'), resumeRanges }), retentionDays: 30 },
  );
  const calls = adapter.planCalls(undefined, new Date('2026-12-14T08:00:00.000Z'), 'UTC');
  const plan = { runId: 'sample-run', attempt: 1, resultFolder: 'sample-results', logPath: 'sample-log', calls };
  const headLogLines: HookLogLine[] = calls.slice(0, 4).map(call => ({ event: 'post', callId: call.callId, decision: 'allow' }));

  const lastHeadDecision = decidePostToolUse({ tool_name: searchTool, tool_input: calls[4].pinnedInput }, plan, headLogLines);
  const backfillDecision = decidePostToolUse({ tool_name: searchTool, tool_input: calls[5].pinnedInput }, plan, [...headLogLines, { event: 'post', callId: calls[4].callId, decision: 'allow' }]);

  assert.equal(calls.length, 6);
  assert.equal(calls[5].callId, 'slack-dms-backfill');
  assert.deepEqual(lastHeadDecision.output, {});
  assert.equal(backfillDecision.callId, 'slack-dms-backfill');
  assert.equal(backfillDecision.output.continue, false);
});

test('decidePreToolUse_SlackInputEqualsThirdPlannedCall_PicksThatCall', () => {
  const { calls, plan } = planFiveSlackCalls();

  const decision = decidePreToolUse(searchTool, plan, [], calls[2].pinnedInput);

  assert.equal(decision.decision, 'allow');
  assert.equal(decision.callId, calls[2].callId);
});

test('connectorHookScript_SlackSearchPreToolUse_PinsPlannedInput', () => {
  const planFolder = mkdtempSync(join(tmpdir(), 'aihub-slack-connector-test-'));
  try {
    const { hookResult, calls } = runHook(planFolder, { hook_event_name: 'PreToolUse', tool_name: searchTool, tool_use_id: 'toolu-1', tool_input: { keywords: [`<@${sampleUserId}>`], limit: 5 } });

    assert.equal(hookResult.status, 0);
    const output = JSON.parse(hookResult.stdout);
    assert.equal(output.hookSpecificOutput.permissionDecision, 'allow');
    assert.deepEqual(output.hookSpecificOutput.updatedInput, calls[0].pinnedInput);
  } finally {
    rmSync(planFolder, { recursive: true, force: true });
  }
});

test('connectorHookScript_SlackSearchPostToolUse_WritesResultThatParses', () => {
  const planFolder = mkdtempSync(join(tmpdir(), 'aihub-slack-connector-test-'));
  try {
    const rawResult = buildSlackRawResult([buildSlackBlock()]);
    const { hookResult, resultFolder } = runHook(planFolder, { hook_event_name: 'PostToolUse', tool_name: searchTool, tool_response: [{ type: 'text', text: rawResult }] });

    assert.equal(hookResult.status, 0);
    const writtenResult = readFileSync(join(resultFolder, 'slack-mentions.txt'), 'utf8');
    assert.equal(writtenResult, rawResult);
    const adapter = createSlackAdapter({ workspaceAlias: 'sample', userId: sampleUserId, channels: [] }, firstFetchDependencies);
    assert.equal(adapter.toItems(writtenResult, 'UTC').items[0].externalId, `${sampleChannelId}:1797231600.000100`);
  } finally {
    rmSync(planFolder, { recursive: true, force: true });
  }
});
