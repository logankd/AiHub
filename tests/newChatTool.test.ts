import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickNewChatTool } from '../src/web/views/agents/newChatTool.ts';

test('pickNewChatTool_LastToolStored_ReturnsLastTool', () => {
  assert.deepEqual(pickNewChatTool('claude', 'agy'), { tool: 'claude', source: 'last tool picked' });
});

test('pickNewChatTool_NothingStored_ReturnsConfigTool', () => {
  assert.deepEqual(pickNewChatTool(null, 'agy'), { tool: 'agy', source: 'defaultChatTool' });
});

test('pickNewChatTool_NothingStoredBadConfig_ReturnsClaude', () => {
  assert.deepEqual(pickNewChatTool(null, 'gemini'), { tool: 'claude', source: 'built-in default' });
});
