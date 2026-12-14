import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseThreadDetail } from '../src/server/gmailThread.ts';

test('parseThreadDetail_MinimalThread_ReturnsNewestDateAndSnippet', () => {
  const rawResult = JSON.stringify({
    messages: [
      { id: 'a1', snippet: 'Older sample snippet', date: '2026-12-13T08:00:00Z' },
      { id: 'a2', snippet: '  Newest sample snippet  ', date: 'Mon, 14 Dec 2026 09:30:00 +0000' },
      { id: 'a3', snippet: 'Middle sample snippet', date: 1797150000000 },
    ],
  });

  const detail = parseThreadDetail(rawResult);

  assert.deepEqual(detail, { time: '2026-12-14T09:30:00.000Z', snippet: 'Newest sample snippet' });
});

test('parseThreadDetail_NoDateNoSnippet_ReturnsEmptyDetail', () => {
  const rawResult = JSON.stringify({ thread: { messages: [{ id: 'a1' }] } });

  const detail = parseThreadDetail(rawResult);

  assert.deepEqual(detail, {});
});

test('parseThreadDetail_LongSnippet_CutsToFiveHundredCharacters', () => {
  const rawResult = JSON.stringify({ messages: [{ id: 'a1', snippet: 'x'.repeat(900) }] });

  const detail = parseThreadDetail(rawResult);

  assert.equal(detail?.snippet?.length, 500);
});

test('parseThreadDetail_NotJsonOrNoMessageList_ReturnsUndefined', () => {
  assert.equal(parseThreadDetail('plain text'), undefined);
  assert.equal(parseThreadDetail(JSON.stringify({ threads: [] })), undefined);
  assert.equal(parseThreadDetail(JSON.stringify({ messages: [] })), undefined);
});

test('parseThreadDetail_FixtureStream_ReadsToolResult', () => {
  const streamLines = readFileSync(join(import.meta.dirname, 'fixtures', 'gmail-thread-stream.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const toolResult = streamLines.find(line => line.type === 'user').message.content[0].content;

  const detail = parseThreadDetail(toolResult);

  assert.deepEqual(detail, { time: '2026-12-14T09:30:00.000Z', snippet: 'Second sample reply' });
});
