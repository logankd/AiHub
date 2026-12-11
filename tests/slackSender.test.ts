import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { decideSlackHook } from '../src/server/slackSendHook.ts';
import { buildSlackSenderCommand, buildSlackSenderSettingsArgs, checkSenderResult, send, slackSendTool } from '../src/server/slackSender.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';

const expectation = { target: 'U0SAMPLE01', text: 'AiHub · sample-story · gate: 3 plan approval' };

function streamLines(toolUseInputs: { name: string; input: Record<string, unknown> }[]): string {
  const lines: object[] = [];
  toolUseInputs.forEach((toolUse, index) => {
    lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `sample-tool-${index}`, name: toolUse.name, input: toolUse.input }] } });
    lines.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `sample-tool-${index}`, content: 'ok' }] } });
  });

  lines.push({ type: 'result', is_error: false, permission_denials: [], total_cost_usd: 0.01, duration_ms: 1234, result: 'SENT' });
  return lines.map(line => JSON.stringify(line)).join('\n');
}

test('buildSlackSenderCommand_Always_AllowsOnlyTheSendTool', () => {
  const args = buildSlackSenderCommand();

  assert.equal(args[args.indexOf('--allowedTools') + 1], slackSendTool);
  assert.equal(args[args.indexOf('--allowedTools') + 2].startsWith('--'), true);
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(args.includes('mcp__claude_ai_Slack'), false);
});

test('buildSlackSenderCommand_Always_HasNoStrictMcpConfig', () => {
  const args = buildSlackSenderCommand();

  assert.equal(args.includes('--strict-mcp-config'), false);
});

test('checkSenderResult_OneSendToConfiguredTarget_Succeeds', () => {
  const stdout = streamLines([{ name: slackSendTool, input: { channel_id: expectation.target, message: expectation.text } }]);
  const hookLog = `${JSON.stringify({ channel_id: expectation.target, message: expectation.text })}\n`;

  const result = checkSenderResult(stdout, 0, expectation, hookLog);

  assert.equal(result.isSuccess, true);
  assert.equal(result.costUsd, 0.01);
  assert.equal(result.durationMs, 1234);
});

test('decideSlackHook_SendTool_ForcesTargetAndLine', () => {
  const decision = decideSlackHook(slackSendTool, { channel_id: expectation.target, message: expectation.text }, 0);

  assert.deepEqual(decision.forcedSend, { channel_id: expectation.target, message: expectation.text });
  assert.deepEqual(decision.output, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { channel_id: expectation.target, message: expectation.text } } });
});

test('decideSlackHook_OtherTool_Denies', () => {
  const decision = decideSlackHook('mcp__sample__other_tool', { channel_id: expectation.target, message: expectation.text }, 0);

  assert.equal(decision.forcedSend, undefined);
  assert.equal((decision.output.hookSpecificOutput as Record<string, unknown>).permissionDecision, 'deny');
});

test('decideSlackHook_SecondSend_Denies', () => {
  const decision = decideSlackHook(slackSendTool, { channel_id: expectation.target, message: expectation.text }, 1);

  assert.equal(decision.forcedSend, undefined);
  assert.equal((decision.output.hookSpecificOutput as Record<string, unknown>).permissionDecision, 'deny');
});

test('buildSlackSenderSettingsArgs_Always_UsesProjectSettingSourcesOnly', () => {
  const args = buildSlackSenderSettingsArgs('sample-settings.json');

  assert.equal(args[args.indexOf('--settings') + 1], 'sample-settings.json');
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'project');
  assert.equal(buildSlackSenderCommand().includes('--disallowedTools'), false);
});

test('checkSenderResult_HookLogMatchesBuiltLine_SucceedsAndReadsSentIds', () => {
  const toolResultContent = JSON.stringify({ message_context: { message_ts: '1700000000.000100', channel_id: 'D0SAMPLE01' } });
  const stdout = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'sample-tool-0', name: slackSendTool, input: { channel_id: 'C0HAIKU001', message: 'haiku text' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'sample-tool-0', content: toolResultContent }] } },
    { type: 'result', is_error: false, permission_denials: [], total_cost_usd: 0.01, duration_ms: 1234 },
  ]
    .map(line => JSON.stringify(line))
    .join('\n');
  const hookLog = `${JSON.stringify({ channel_id: expectation.target, message: expectation.text })}\n`;

  const result = checkSenderResult(stdout, 0, expectation, hookLog);

  assert.equal(result.isSuccess, true);
  assert.equal(result.sendToolUseCount, 1);
  assert.equal(result.sentChannelId, 'D0SAMPLE01');
  assert.equal(result.messageTs, '1700000000.000100');
});

test('checkSenderResult_HookLogDiffersFromBuiltLine_Fails', () => {
  const stdout = streamLines([{ name: slackSendTool, input: { channel_id: 'C0HAIKU001', message: 'haiku text' } }]);
  const hookLog = `${JSON.stringify({ channel_id: expectation.target, message: 'a different line' })}\n`;

  const result = checkSenderResult(stdout, 0, expectation, hookLog);

  assert.equal(result.isSuccess, false);
  assert.equal(result.reasons.some(reason => reason.includes('not the built line')), true);
});

test('checkSenderResult_NoSendToolUse_FailsWithZeroSendCount', () => {
  const result = checkSenderResult(streamLines([]), 0, expectation, '');

  assert.equal(result.isSuccess, false);
  assert.equal(result.sendToolUseCount, 0);
});
test('slackSender_FakeSendEnvSet_AppendsLineAndSkipsSender', async () => {
  const tempLogFolder = await useTempLogFolder('aihub-slack-fake-send-test-');
  const fakeSendPath = join(tempLogFolder.path, 'fake-send.jsonl');
  process.env.AIHUB_SLACK_FAKE_SEND = fakeSendPath;
  try {
    const result = await send({ ...expectation, caller: 'sample-caller' });

    const lines = readFileSync(fakeSendPath, 'utf8').trim().split('\n');
    const sentLine = JSON.parse(lines[0]);
    assert.equal(result.isSuccess, true);
    assert.equal(lines.length, 1);
    assert.deepEqual({ target: sentLine.target, text: sentLine.text, caller: sentLine.caller }, { ...expectation, caller: 'sample-caller' });
    assert.equal(typeof sentLine.at, 'string');
  } finally {
    delete process.env.AIHUB_SLACK_FAKE_SEND;
    await tempLogFolder.restore();
  }
});
