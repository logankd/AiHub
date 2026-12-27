import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyLastLine, describeLastLine } from '../src/server/hostedChats.ts';
import { findLastAssistantText } from '../src/server/sources/claudeSource.ts';

test('classifyLastLine_DoneLine_ReturnsDone', () => {
  assert.equal(classifyLastLine('Some summary.\n\nDONE: sample slice is applied\n'), 'done');
});

test('classifyLastLine_WaitingLine_ReturnsWaiting', () => {
  assert.equal(classifyLastLine('Some summary.\nWAITING: sample gate needs an answer  \n\n'), 'waiting');
});

test('classifyLastLine_OtherLine_ReturnsUndefined', () => {
  assert.equal(classifyLastLine('DONE: an earlier line\nAnd then some other closing line'), undefined);
});

test('classifyLastLine_BoldDoneMarker_ReturnsDone', () => {
  assert.equal(classifyLastLine('Some summary.\n**DONE:** sample slice is applied'), 'done');
});

test('classifyLastLine_BoldWaitingMarker_ReturnsWaiting', () => {
  assert.equal(classifyLastLine('Some summary.\n**WAITING:** sample gate needs an answer'), 'waiting');
});

test('describeLastLine_DoneMarker_ReturnsDone', () => {
  assert.deepEqual(describeLastLine('Some summary.\nDONE: sample slice is applied'), { lastLine: 'done' });
});

test('describeLastLine_WaitingMarker_ReturnsWaitingWithText', () => {
  assert.deepEqual(describeLastLine('Some summary.\nWAITING: sample gate needs an answer\n'), { lastLine: 'waiting', waitingText: 'WAITING: sample gate needs an answer' });
});

test('describeLastLine_NoMarker_ReturnsNothing', () => {
  assert.deepEqual(describeLastLine('Just some closing line'), { lastLine: undefined });
});

test('findLastAssistantText_LastTurnToolUseOnly_ReturnsUndefined', () => {
  const lines = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'DONE: an earlier turn' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'sample_tool', input: {} }] } }),
  ];

  assert.equal(findLastAssistantText(lines), undefined);
});

test('findLastAssistantText_LongLastMessage_KeepsEnd', () => {
  const longText = `${'sample filler line\n'.repeat(500)}DONE: sample end`;
  const lines = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'an earlier message' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: longText }] } }),
    JSON.stringify({ type: 'user', message: { content: 'a later user message' } }),
  ];

  assert.equal(findLastAssistantText(lines), longText);
});
