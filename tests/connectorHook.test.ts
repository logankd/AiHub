import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decidePostToolUse, decidePreToolUse } from '../src/server/connectorHook.ts';
import type { ConnectorPlan, HookLogLine } from '../src/server/connectorHook.ts';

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

test('decidePostToolUse_PostLineWithoutCallId_DoesNotStop', () => {
  const decision = decidePostToolUse({ tool_name: calendarTool }, buildPlan(2), [{ event: 'post', tool: calendarTool, decision: 'recorded' }]);

  assert.equal(decision.callId, 'call-1');
  assert.deepEqual(decision.output, {});
});

test('decidePreToolUse_InputEqualsSecondPlannedCall_PicksSecondCall', () => {
  const decision = decidePreToolUse(calendarTool, buildPlan(2), [], { pageSize: 2 });

  assert.equal(decision.decision, 'allow');
  assert.equal(decision.callId, 'call-2');
  assert.deepEqual(decision.output, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { pageSize: 2 } } });
});

test('decidePostToolUse_PostsOutOfOrder_MatchesCallByToolUseId', () => {
  const hookLogLines: HookLogLine[] = [
    { event: 'pre', callId: 'call-1', toolUseId: 'toolu-1', tool: calendarTool, decision: 'allow' },
    { event: 'pre', callId: 'call-2', toolUseId: 'toolu-2', tool: calendarTool, decision: 'allow' },
  ];

  const decision = decidePostToolUse({ tool_name: calendarTool, tool_use_id: 'toolu-2' }, buildPlan(3), hookLogLines);

  assert.equal(decision.callId, 'call-2');
  assert.deepEqual(decision.output, {});
});

test('decidePostToolUse_SecondPostForSameCall_HasNoCallId', () => {
  const hookLogLines: HookLogLine[] = [
    { event: 'pre', callId: 'call-1', toolUseId: 'toolu-1', tool: calendarTool, decision: 'allow' },
    { event: 'post', callId: 'call-1', tool: calendarTool, decision: 'recorded' },
  ];

  const decision = decidePostToolUse({ tool_name: calendarTool, tool_use_id: 'toolu-1' }, buildPlan(3), hookLogLines);

  assert.equal(decision.callId, undefined);
  assert.deepEqual(decision.output, {});
});

test('connectorHookScript_BlockArrayResponse_WritesJoinedText', () => {
  const runFolder = mkdtempSync(join(tmpdir(), 'aihub-connector-hook-test-'));
  try {
    const resultFolder = join(runFolder, 'results');
    mkdirSync(resultFolder);
    const planPath = join(runFolder, 'plan.json');
    const plan = { ...buildPlan(1), resultFolder, logPath: join(runFolder, 'hook-log.jsonl') };
    writeFileSync(planPath, JSON.stringify(plan));

    const hookResult = spawnSync(process.execPath, [hookScriptPath, planPath], {
      input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: calendarTool, tool_response: [{ type: 'text', text: '{"sample":' }, { type: 'text', text: '1}' }] }),
      encoding: 'utf8',
    });

    assert.equal(hookResult.status, 0);
    assert.equal(readFileSync(join(resultFolder, 'call-1.txt'), 'utf8'), '{"sample":1}');
    const hookLogLine = JSON.parse(readFileSync(plan.logPath, 'utf8').trim());
    assert.equal(hookLogLine.shape, 'blocks');
    assert.equal(hookLogLine.characters, 12);
  } finally {
    rmSync(runFolder, { recursive: true, force: true });
  }
});

test('connectorHookScript_PlanFileMissing_PreToolUseExitsTwo', () => {
  const hookResult = spawnSync(process.execPath, [hookScriptPath, join(import.meta.dirname, 'missing-plan.json')], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: calendarTool }),
    encoding: 'utf8',
  });

  assert.equal(hookResult.status, 2);
  assert.equal(hookResult.stderr, 'hook_failed');
});

test('connectorHookScript_TwoPreHooksAtOnce_GetDistinctCallIds', async () => {
  const runFolder = mkdtempSync(join(tmpdir(), 'aihub-connector-hook-lock-test-'));
  try {
    const resultFolder = join(runFolder, 'results');
    mkdirSync(resultFolder);
    const planPath = join(runFolder, 'plan.json');
    const plan = { ...buildPlan(2), calls: buildPlan(2).calls.map(call => ({ ...call, pinnedInput: {} })), resultFolder, logPath: join(runFolder, 'hook-log.jsonl') };
    writeFileSync(planPath, JSON.stringify(plan));

    const exitCodes = await Promise.all(
      ['toolu-1', 'toolu-2'].map(
        toolUseId =>
          new Promise<number | null>(resolve => {
            const hookProcess = spawn(process.execPath, [hookScriptPath, planPath]);
            hookProcess.on('close', resolve);
            hookProcess.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: calendarTool, tool_use_id: toolUseId, tool_input: {} }));
          }),
      ),
    );

    assert.deepEqual(exitCodes, [0, 0]);
    const preLines = readFileSync(plan.logPath, 'utf8').trim().split('\n').map(hookLine => JSON.parse(hookLine));
    assert.deepEqual(preLines.map(preLine => preLine.callId).sort(), ['call-1', 'call-2']);
    assert.equal(existsSync(`${plan.logPath}.lock`), false);
  } finally {
    rmSync(runFolder, { recursive: true, force: true });
  }
});
