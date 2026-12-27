import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { answerRunWithAgy } from '../src/server/answerRun.ts';
import { mapCalendarEvents } from '../src/server/calendarEvents.ts';
import { directConnectorRun, hasDirectConnectorCredentials } from '../src/server/directConnectors.ts';
import { parseThreadDetail } from '../src/server/gmailThread.ts';
import { parseAgyJsonOutput } from '../src/server/headlessRun.ts';
import { parseSlackMessage, parseSlackSearchResults } from '../src/server/slackSearchParse.ts';
import { prepareStory } from '../src/server/storyLaunch.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

test('parseAgyJsonOutput_ValidJsonWithWarningPrefix_ReturnsResponse', () => {
  const stdout = 'warning: something\n{"conversation_id":"abc","status":"SUCCESS","response":"Summary text","duration_seconds":1.2,"num_turns":1}\n';
  const parsed = parseAgyJsonOutput(stdout);

  assert.ok(parsed !== undefined);
  assert.equal(parsed.response, 'Summary text');
  assert.equal(parsed.status, 'SUCCESS');
  assert.equal(parsed.conversationId, 'abc');
});

test('answerRunWithAgy_MockAgyProcess_ReturnsParsedAnswer', async () => {
  const tempFolder = await mkdtemp(join(tmpdir(), 'aihub-agy-answer-test-'));
  try {
    const fakeScriptPath = join(tempFolder, 'fake-agy.mjs');
    await writeFile(
      fakeScriptPath,
      'console.log(JSON.stringify({ conversation_id: "conv-1", status: "SUCCESS", response: "Headless Gemini summary", num_turns: 1 }));\n',
    );
    const result = await answerRunWithAgy({
      prompt: 'Summarize inbox',
      runId: 'run-1',
      executable: process.execPath,
      executableArgs: [fakeScriptPath],
    });

    assert.equal(result.text, 'Headless Gemini summary');
    assert.equal(result.terminalReason, 'SUCCESS');
    assert.equal(result.costUsd, 0);
  } finally {
    await rm(tempFolder, { recursive: true, force: true });
  }
});

test('directConnectorRun_CalendarEvents_MapsToAdapterShape', async () => {
  const fakeFetch: typeof fetch = async () =>
    jsonResponse({
      items: [
        {
          id: 'evt-1',
          summary: 'Standup',
          status: 'confirmed',
          start: { dateTime: '2026-12-24T09:00:00Z' },
          end: { dateTime: '2026-12-24T09:30:00Z' },
          htmlLink: 'https://calendar.google.com/event?eid=1',
        },
      ],
    });

  const run = await directConnectorRun({
    runId: 'run-cal',
    credentials: { googleAccessToken: 'tok-google' },
    fetchImpl: fakeFetch,
    calls: [
      {
        callId: 'cal-1',
        source: 'calendar',
        tool: 'mcp__claude_ai_Google_Calendar__list_events',
        pinnedInput: { startTime: '2026-12-24T00:00:00', endTime: '2026-12-25T00:00:00', timeZone: 'UTC', pageSize: 50 },
      },
    ],
  });

  assert.equal(run.missingCallIds.length, 0);
  const raw = run.results.get('cal-1');
  assert.ok(raw !== undefined);
  const mapped = mapCalendarEvents(raw, 'UTC', { onUntitled: 'skip' });
  assert.equal(mapped.items.length, 1);
  assert.equal(mapped.items[0].title, 'Standup');
});

test('directConnectorRun_GmailThreadsAndDetail_MapsToAdapterShape', async () => {
  const fakeFetch: typeof fetch = async input => {
    const url = String(input);
    if (url.includes('/threads?')) {
      return jsonResponse({ threads: [{ id: '18f0000000000001' }] });
    }

    return jsonResponse({
      id: '18f0000000000001',
      messages: [
        {
          id: '18f0000000000002',
          internalDate: '1766570400000',
          snippet: 'Hello from Gmail',
          payload: {
            headers: [
              { name: 'From', value: 'alice@example.com' },
              { name: 'Subject', value: 'Project update' },
              { name: 'To', value: 'logan@example.com' },
            ],
          },
        },
      ],
    });
  };

  const run = await directConnectorRun({
    runId: 'run-gmail',
    credentials: { googleAccessToken: 'tok-google' },
    fetchImpl: fakeFetch,
    calls: [
      { callId: 'g-search', source: 'gmail:d2d', tool: 'mcp__claude_ai_Gmail__search_threads', pinnedInput: { query: 'in:inbox', pageSize: 10 } },
      { callId: 'g-detail', source: 'gmail:d2d', tool: 'mcp__claude_ai_Gmail__get_thread', pinnedInput: { threadId: '18f0000000000001' } },
    ],
  });

  assert.equal(run.missingCallIds.length, 0);
  const searchParsed = JSON.parse(run.results.get('g-search') as string) as { threads: { id: string; messages: { sender: string; subject: string }[] }[] };
  assert.equal(searchParsed.threads.length, 1);
  assert.equal(searchParsed.threads[0].messages[0].subject, 'Project update');

  const detail = parseThreadDetail(run.results.get('g-detail') as string);
  assert.ok(detail !== undefined);
  assert.equal(detail.snippet, 'Hello from Gmail');
});

test('directConnectorRun_SlackSearchAndChannel_MapsToAdapterShape', async () => {
  const fakeFetch: typeof fetch = async input => {
    const url = String(input);
    if (url.includes('search.messages')) {
      return jsonResponse({
        ok: true,
        messages: {
          matches: [
            {
              channel: { id: 'C1234567', name: 'general' },
              user: 'U1234567',
              username: 'alice',
              ts: '1766570400.000100',
              permalink: 'https://myteam.slack.com/archives/C1234567/p1766570400000100',
              text: 'Ship it today',
            },
          ],
        },
      });
    }

    return jsonResponse({
      ok: true,
      messages: [
        { user: 'U1234567', ts: '1766570400.000100', text: 'Detailed channel line' },
      ],
    });
  };

  const run = await directConnectorRun({
    runId: 'run-slack',
    credentials: { slackToken: 'xoxp-test' },
    fetchImpl: fakeFetch,
    calls: [
      { callId: 's-search', source: 'slack:d2d', tool: 'mcp__claude_ai_Slack__slack_search_public_and_private', pinnedInput: { query: 'ship', limit: 5 } },
      { callId: 's-chan', source: 'slack:d2d', tool: 'mcp__claude_ai_Slack__slack_read_channel', pinnedInput: { channel_id: 'C1234567', limit: 5 } },
    ],
  });

  assert.equal(run.missingCallIds.length, 0);
  const hits = parseSlackSearchResults(run.results.get('s-search') as string);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].text, 'Ship it today');

  const message = parseSlackMessage(run.results.get('s-chan') as string, '1766570400.000100');
  assert.ok(message !== undefined);
  assert.equal(message.text, 'Detailed channel line');
});

test('directConnectorRun_MissingCredentials_ReturnsToolErrorWithoutThrow', async () => {
  assert.equal(hasDirectConnectorCredentials({}), false);
  const run = await directConnectorRun({
    runId: 'run-missing',
    credentials: {},
    calls: [
      { callId: 's-1', source: 'slack:d2d', tool: 'mcp__claude_ai_Slack__slack_search_public_and_private', pinnedInput: { query: 'test' } },
    ],
  });

  assert.deepEqual(run.missingCallIds, ['s-1']);
  assert.deepEqual(run.failures, [{ callId: 's-1', failure: 'tool_error' }]);
});

test('prepareStory_WithAgyTool_UsesInteractiveRunStoryArgs', async () => {
  const tempFolder = await mkdtemp(join(tmpdir(), 'aihub-agy-story-test-'));
  try {
    const result = prepareStory({
      storyRoot: tempFolder,
      storyId: 'gemini-story',
      now: new Date('2026-12-24T10:00:00Z'),
      sessionId: '0a1b2c3d-1111-2222-3333-444455556666',
      tool: 'agy',
    });

    assert.equal(result.isPrepared, true);
    if (result.isPrepared) {
      assert.deepEqual(result.prepared.args, ['-i', '/run-story gemini-story']);
    }
  } finally {
    await rm(tempFolder, { recursive: true, force: true });
  }
});
