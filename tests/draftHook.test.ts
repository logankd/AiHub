import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decideDraftHook, gmailDraftToolName, gmailGetThreadToolName, slackDraftToolName } from '../src/server/draftHook.ts';
import type { SeededChatPlan } from '../src/server/draftHook.ts';

const slackPlan: SeededChatPlan = { kind: 'draft', draftTool: slackDraftToolName, slackTarget: { channel_id: 'C0SAMPLE01', thread_ts: '1700000000.000100' } };
const gmailPlan: SeededChatPlan = { kind: 'draft', draftTool: gmailDraftToolName, gmailThreadId: 'sample-thread-1' };
const prepPlan: SeededChatPlan = { kind: 'prep', draftTool: null };
const hookScriptPath = join(import.meta.dirname, '..', 'scripts', 'draft-hook.ts');

interface HookAnswer {
  permissionDecision: string;
  permissionDecisionReason?: string;
  updatedInput?: Record<string, unknown>;
}

function readAnswer(output: Record<string, unknown>): HookAnswer {
  return output.hookSpecificOutput as HookAnswer;
}

function runHookScript(planPath: string, runFolder: string, hookInput: object) {
  return spawnSync(process.execPath, [hookScriptPath, planPath, runFolder], { input: JSON.stringify(hookInput), encoding: 'utf8' });
}

test('decideDraftHook_PinnedDraftFirstCall_Asks', () => {
  const decision = decideDraftHook(slackDraftToolName, slackPlan, false, { channel_id: 'C0SAMPLE01', thread_ts: '1700000000.000100', message: 'sample reply' });

  assert.equal(readAnswer(decision.output).permissionDecision, 'ask');
  assert.equal(decision.isDraftWrite, true);
});

test('decideDraftHook_DraftClaimed_Denies', () => {
  const decision = decideDraftHook(slackDraftToolName, slackPlan, true, { message: 'sample reply' });

  assert.equal(readAnswer(decision.output).permissionDecision, 'deny');
  assert.equal(decision.isDraftWrite, false);
});

test('decideDraftHook_SendTool_Denies', () => {
  const decision = decideDraftHook('mcp__claude_ai_Slack__slack_send_message', slackPlan, false, {});

  assert.equal(readAnswer(decision.output).permissionDecision, 'deny');
  assert.match(readAnswer(decision.output).permissionDecisionReason as string, /slack_send_message/);
});

test('decideDraftHook_SlackDraftMissingThread_FillsFromPlan', () => {
  const decision = decideDraftHook(slackDraftToolName, slackPlan, false, { message: 'sample reply', file_ids: ['F0SAMPLE'] });

  assert.deepEqual(readAnswer(decision.output).updatedInput, { message: 'sample reply', channel_id: 'C0SAMPLE01', thread_ts: '1700000000.000100' });
});

test('decideDraftHook_SlackDraftOtherChannel_Denies', () => {
  const decision = decideDraftHook(slackDraftToolName, slackPlan, false, { channel_id: 'C0OTHER001', message: 'sample reply' });

  assert.equal(readAnswer(decision.output).permissionDecision, 'deny');
  assert.equal(decision.isDraftWrite, false);
});

test('decideDraftHook_GmailDraftNoReplyId_Denies', () => {
  const decision = decideDraftHook(gmailDraftToolName, gmailPlan, false, { body: 'sample reply' });

  assert.equal(readAnswer(decision.output).permissionDecision, 'deny');
  assert.match(readAnswer(decision.output).permissionDecisionReason as string, /sample-thread-1/);
});

test('decideDraftHook_GmailDraftWithRecipients_Denies', () => {
  const decision = decideDraftHook(gmailDraftToolName, gmailPlan, false, { replyToMessageId: 'sample-message-1', to: ['someone@example.test'], body: 'sample reply' });

  assert.equal(readAnswer(decision.output).permissionDecision, 'deny');
});

test('decideDraftHook_GmailGetThreadOtherThread_Denies', () => {
  const decision = decideDraftHook(gmailGetThreadToolName, gmailPlan, false, { threadId: 'sample-thread-2' });

  assert.equal(readAnswer(decision.output).permissionDecision, 'deny');
});

test('decideDraftHook_ReadOnlyTool_Allows', () => {
  const decision = decideDraftHook('mcp__claude_ai_Slack__slack_read_thread', slackPlan, false, { channel_id: 'C0OTHER001' });

  assert.equal(readAnswer(decision.output).permissionDecision, 'allow');
});

test('decideDraftHook_PrepPlan_DeniesDraftTool', () => {
  const decision = decideDraftHook(slackDraftToolName, prepPlan, false, { message: 'sample reply' });

  assert.equal(readAnswer(decision.output).permissionDecision, 'deny');
});

test('decideDraftHook_BuiltInWrite_Denies', () => {
  const decision = decideDraftHook('Write', slackPlan, false, { file_path: 'sample.txt' });

  assert.equal(readAnswer(decision.output).permissionDecision, 'deny');
});

test('draftHookScript_BrokenPlan_ExitsTwo', () => {
  const runFolder = mkdtempSync(join(tmpdir(), 'aihub-draft-hook-test-'));
  try {
    writeFileSync(join(runFolder, 'plan.json'), 'not json');

    const result = runHookScript(join(runFolder, 'plan.json'), runFolder, { tool_name: 'ToolSearch', tool_input: {} });

    assert.equal(result.status, 2);
  } finally {
    rmSync(runFolder, { recursive: true, force: true });
  }
});

test('draftHookScript_FirstDraftCall_AsksAndTakesClaim', () => {
  const runFolder = mkdtempSync(join(tmpdir(), 'aihub-draft-hook-test-'));
  try {
    writeFileSync(join(runFolder, 'plan.json'), JSON.stringify(slackPlan));

    const result = runHookScript(join(runFolder, 'plan.json'), runFolder, { tool_name: slackDraftToolName, tool_input: { message: 'sample reply' } });

    assert.equal(result.status, 0);
    assert.equal(readAnswer(JSON.parse(result.stdout)).permissionDecision, 'ask');
    assert.equal(existsSync(join(runFolder, 'draft-claim')), true);
    assert.equal(JSON.parse(readFileSync(join(runFolder, 'hook-log.jsonl'), 'utf8').trim()).isDraftWrite, true);
  } finally {
    rmSync(runFolder, { recursive: true, force: true });
  }
});

test('draftHookScript_ClaimExists_Denies', () => {
  const runFolder = mkdtempSync(join(tmpdir(), 'aihub-draft-hook-test-'));
  try {
    writeFileSync(join(runFolder, 'plan.json'), JSON.stringify(slackPlan));
    writeFileSync(join(runFolder, 'draft-claim'), '');

    const result = runHookScript(join(runFolder, 'plan.json'), runFolder, { tool_name: slackDraftToolName, tool_input: { message: 'sample reply' } });

    assert.equal(result.status, 0);
    assert.equal(readAnswer(JSON.parse(result.stdout)).permissionDecision, 'deny');
  } finally {
    rmSync(runFolder, { recursive: true, force: true });
  }
});
