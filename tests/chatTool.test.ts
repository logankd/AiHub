import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseChatTool, readRequestedTool } from '../src/server/chatTool.ts';

test('chooseChatTool_DefaultAgyNoClaudeOnlyNeed_ReturnsAgy', () => {
  const choice = chooseChatTool({ defaultTool: 'agy' });

  assert.equal(choice.tool, 'agy');
  assert.equal(choice.source, 'defaultChatTool');
  assert.equal(choice.isFallback, false);
});

test('chooseChatTool_DefaultAgyWithClaudeOnlyReason_FallsBackToClaude', () => {
  const choice = chooseChatTool({ defaultTool: 'agy', claudeOnlyReason: 'needs the skill' });

  assert.equal(choice.tool, 'claude');
  assert.equal(choice.wantedTool, 'agy');
  assert.equal(choice.isFallback, true);
  assert.equal(choice.reason, 'needs the skill');
});

test('chooseChatTool_RequestedClaude_ReturnsClaudeNoFallback', () => {
  const choice = chooseChatTool({ requestedTool: 'claude', defaultTool: 'agy', claudeOnlyReason: 'needs the skill' });

  assert.equal(choice.tool, 'claude');
  assert.equal(choice.source, 'request');
  assert.equal(choice.isFallback, false);
});

test('readRequestedTool_Agy_ReturnsAgy', () => {
  assert.equal(readRequestedTool('agy'), 'agy');
});

test('readRequestedTool_Missing_ReturnsUndefined', () => {
  assert.equal(readRequestedTool(undefined), undefined);
});

test('readRequestedTool_Unknown_ReturnsInvalid', () => {
  assert.equal(readRequestedTool('gpt'), 'invalid');
});
