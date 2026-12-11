import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { decidePostToolUse, decidePreToolUse } from '../src/server/connectorHook.ts';
import type { ConnectorPlan } from '../src/server/connectorHook.ts';

const calendarTool = 'mcp__claude_ai_Google_Calendar__list_events';
const hookScriptPath = join(import.meta.dirname, '..', 'scripts', 'connector-hook.ts');

function buildPlan(callCount: number): ConnectorPlan {
  return {
    runId: 'sample-run',
    attempt: 1,
    resultFolder: 'sample-results',
    logPath: 'sample-log.jsonl',
    calls: Array.from({ length: callCount }, (_, index) => ({ callId: `call-${index + 1}`, source: 'sample', tool: calendarTool, pinnedInput: { pageSize: index + 1 } })),
  };
}

test('decidePreToolUse_PlannedCall_AllowsWithPinnedInput', () => {
  const decision = decidePreToolUse(calendarTool, buildPlan(1), []);

  assert.equal(decision.decision, 'allow');
  assert.equal(decision.callId, 'call-1');
  assert.deepEqual(decision.output, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { pageSize: 1 } } });
});

test('decidePreToolUse_ToolNotInPlan_Denies', () => {
  const decision = decidePreToolUse('mcp__sample__other_tool', buildPlan(1), []);

  assert.equal(decision.decision, 'deny');
  assert.equal(decision.callId, undefined);
});

test('decidePreToolUse_PlannedCallSecondTime_Denies', () => {
  const decision = decidePreToolUse(calendarTool, buildPlan(1), [{ event: 'pre', callId: 'call-1', tool: calendarTool, decision: 'allow' }]);

  assert.equal(decision.decision, 'deny');
});

test('decidePostToolUse_LastPlannedCall_ReturnsContinueFalse', () => {
  const decision = decidePostToolUse({ tool_name: calendarTool }, buildPlan(2), [{ event: 'post', callId: 'call-1', tool: calendarTool, decision: 'recorded' }]);

  assert.equal(decision.callId, 'call-2');
  assert.equal(decision.output.continue, false);
  assert.match(String(decision.output.stopReason), /call-2/);
});

test('decidePostToolUse_FirstOfTwoCalls_DoesNotStop', () => {
  const decision = decidePostToolUse({ tool_name: calendarTool }, buildPlan(2), []);

  assert.equal(decision.callId, 'call-1');
  assert.deepEqual(decision.output, {});
});

test('connectorHookScript_PlanFileMissing_PreToolUseExitsTwo', () => {
  const hookResult = spawnSync(process.execPath, [hookScriptPath, join(import.meta.dirname, 'missing-plan.json')], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: calendarTool }),
    encoding: 'utf8',
  });

  assert.equal(hookResult.status, 2);
  assert.equal(hookResult.stderr, 'hook_failed');
});
