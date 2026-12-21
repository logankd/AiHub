import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TranscriptView } from '../src/web/shared/types.ts';
import { foldTranscriptEntries } from '../src/web/views/agents/fold.ts';

type TranscriptEntry = TranscriptView['entries'][number];

function createToolUse(input: string): TranscriptEntry {
  return { role: 'assistant', kind: 'tool_use', text: `Read ${input}` };
}

function createToolResult(output: string): TranscriptEntry {
  return { role: 'user', kind: 'tool_result', text: output };
}

test('foldTranscriptEntries_SequentialToolCalls_FoldsToOneGroupOfThree', () => {
  const entries = [
    createToolUse('{"file_path":"a.ts"}'),
    createToolResult('first file'),
    createToolUse('{"file_path":"b.ts"}'),
    createToolResult('second file'),
    createToolUse('{"file_path":"c.ts"}'),
    createToolResult('third file'),
  ];

  const groups = foldTranscriptEntries(entries);

  assert.equal(groups.length, 1);
  assert.equal(groups[0].count, 3);
  assert.equal(groups[0].first, entries[0]);
  assert.deepEqual(groups[0].items, entries);
});

test('foldTranscriptEntries_SingleToolCall_KeepsUseAndResultAsSeparateRows', () => {
  const entries = [createToolUse('{"file_path":"a.ts"}'), createToolResult('first file')];

  const groups = foldTranscriptEntries(entries);

  assert.deepEqual(groups.map(group => [group.count, group.first]), [[1, entries[0]], [1, entries[1]]]);
});
