import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildAgyLaunchArgs, classifyAgyTurn, dropCandidatesStartedBeforeTerminals, extractAgySubagents, findLastAgyAssistantText, findReplacedGuesses, mapAgyStep, parseAgyLogLines, pickAgyName, pickGuessedConversations, readAgyTranscriptFile, readCompleteAgyLines } from '../src/server/sources/agySource.ts';

const firstId = '11111111-2222-3333-4444-555555555555';
const secondId = '66666666-7777-8888-9999-aaaaaaaaaaaa';

test('buildAgyLaunchArgs_NewChat_AddsLogFileAndNoServer', () => {
  const launch = buildAgyLaunchArgs([], 'C:/logs/one.log');
  assert.deepEqual(launch.args, ['--log-file', 'C:/logs/one.log', '--no-server']);
  assert.equal(launch.logPath, 'C:/logs/one.log');
  assert.equal(launch.expectedConversationId, undefined);
});

test('buildAgyLaunchArgs_Resume_GivesExpectedConversationId', () => {
  const launch = buildAgyLaunchArgs(['--conversation', firstId], 'C:/logs/two.log');
  assert.equal(launch.expectedConversationId, firstId);
  assert.deepEqual(launch.args, ['--log-file', 'C:/logs/two.log', '--no-server', '--conversation', firstId]);
});

test('parseAgyLogLines_CreatedThenStreaming_GivesTheId', () => {
  const parsed = parseAgyLogLines([`Created conversation ${firstId}`, `Streaming conversation ${firstId}`]);
  assert.equal(parsed.conversationId, firstId);
  assert.equal(parsed.matchedLine, `Streaming conversation ${firstId}`);
});

test('parseAgyLogLines_TwoStreamingLines_GivesTheLast', () => {
  const parsed = parseAgyLogLines([`Streaming conversation ${firstId}`, 'other line', `Streaming conversation ${secondId}`]);
  assert.equal(parsed.conversationId, secondId);
});

test('parseAgyLogLines_NoConversationLine_GivesNoId', () => {
  const parsed = parseAgyLogLines(['starting up', 'loaded config']);
  assert.equal(parsed.conversationId, undefined);
  assert.equal(parsed.matchedLine, undefined);
});

test('parseAgyLogLines_QuotaLineAfterConversation_GivesQuotaLine', () => {
  const parsed = parseAgyLogLines([`Streaming conversation ${firstId}`, 'rpc error: ResourceExhausted: quota reached']);
  assert.equal(parsed.quotaLine, 'rpc error: ResourceExhausted: quota reached');
});

test('parseAgyLogLines_UnderscoreSpelling_GivesQuotaLine', () => {
  const parsed = parseAgyLogLines(['rpc error: RESOURCE_EXHAUSTED: try later']);
  assert.equal(parsed.quotaLine, 'rpc error: RESOURCE_EXHAUSTED: try later');
});

test('mapAgyStep_ErrorMessageWithoutCode_HasNoSpaceBeforeColon', () => {
  assert.deepEqual(mapAgyStep({ type: 'ERROR_MESSAGE', error: 'boom' }), [{ role: 'assistant', kind: 'text', text: 'Error: boom' }]);
});

test('mapAgyStep_UserInputWithoutContent_GivesEmptyText', () => {
  assert.deepEqual(mapAgyStep({ type: 'USER_INPUT' }), [{ role: 'user', kind: 'text', text: '' }]);
});

test('classifyAgyTurn_PlannerResponseNoToolCalls_IsFinished', () => {
  const lastStep = { type: 'PLANNER_RESPONSE', content: 'Done.', tool_calls: [] };
  assert.equal(classifyAgyTurn(lastStep, 1000, 2000, undefined), 'finished');
});

test('classifyAgyTurn_UserInputRecent_IsInProgress', () => {
  assert.equal(classifyAgyTurn({ type: 'USER_INPUT', content: 'hi' }, 1000, 2000, undefined), 'in_progress');
});

test('classifyAgyTurn_GenericError_IsStopped', () => {
  assert.equal(classifyAgyTurn({ type: 'GENERIC', status: 'ERROR' }, 1000, 2000, undefined), 'stopped');
});

test('classifyAgyTurn_QuotaAfterLastWrite_IsStopped', () => {
  assert.equal(classifyAgyTurn({ type: 'USER_INPUT', content: 'hi' }, 1000, 2000, 1500), 'stopped');
});

test('pickAgyName_EmptyTitle_UsesPreviewFirstLine', () => {
  const name = pickAgyName({ title: ' ', preview: '\nFix the login bug\nsecond line' }, undefined, 'C:/work/app');
  assert.equal(name, 'Fix the login bug');
});

test('pickAgyName_NoRow_StripsUserRequestWrapper', () => {
  const name = pickAgyName(undefined, '<USER_REQUEST>\nWrite the report\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>', 'C:/work/app');
  assert.equal(name, 'Write the report');
});

test('pickGuessedConversations_OneCandidate_Binds', () => {
  const groups = pickGuessedConversations(
    [{ ptyPid: 10, folderKey: 'c:/work/app', startedAt: 10_000 }],
    [{ conversationId: firstId, folderKeys: ['c:/work/app'], lastUserInputTime: 10_500 }],
  );
  assert.deepEqual(groups[0].chosen, [{ ptyPid: 10, conversationId: firstId }]);
});

test('pickGuessedConversations_CountsDiffer_BindsNothing', () => {
  const groups = pickGuessedConversations(
    [{ ptyPid: 10, folderKey: 'c:/work/app', startedAt: 10_000 }, { ptyPid: 11, folderKey: 'c:/work/app', startedAt: 11_000 }],
    [{ conversationId: firstId, folderKeys: ['c:/work/app'], lastUserInputTime: 10_500 }],
  );
  assert.deepEqual(groups[0].chosen, []);
});

test('dropCandidatesStartedBeforeTerminals_FirstInputBeforeStart_DropsOnlyOlder', () => {
  const { kept, dropped } = dropCandidatesStartedBeforeTerminals(
    [{ ptyPid: 10, folderKey: 'c:/work/app', startedAt: 10_000 }],
    [{ conversationId: firstId, folderKeys: ['c:/work/app'], lastUserInputTime: 10_500 }, { conversationId: secondId, folderKeys: ['c:/work/app'], lastUserInputTime: 10_600 }],
    new Map([[firstId, 10_400], [secondId, 1_000]]),
  );
  assert.deepEqual(kept.map(candidate => candidate.conversationId), [firstId]);
  assert.deepEqual(dropped.map(candidate => candidate.conversationId), [secondId]);
});

test('findReplacedGuesses_BindingWithConversation_ReturnsGuess', () => {
  const replaced = findReplacedGuesses(
    [{ ptyPid: 10, logPath: 'C:/logs/one.log', cwd: 'C:/work/app', startedAt: 10_000, conversationId: secondId, source: 'log' }, { ptyPid: 11, logPath: 'C:/logs/two.log', cwd: 'C:/work/app', startedAt: 11_000, source: 'log' }],
    new Map([[10, firstId], [11, secondId]]),
  );
  assert.deepEqual(replaced.map(item => ({ ptyPid: item.binding.ptyPid, guessedId: item.guessedId, conversationId: item.conversationId })), [{ ptyPid: 10, guessedId: firstId, conversationId: secondId }]);
});

test('readCompleteAgyLines_PartialLastLine_IsLeftOut', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'agy-lines-'));
  const filePath = join(folder, 'transcript.jsonl');
  await writeFile(filePath, '{"a":1}\n{"b":2}\n{"c"', 'utf8');
  const { lines } = await readCompleteAgyLines(filePath, false, 64_000);
  await rm(folder, { recursive: true, force: true });
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
});

test('mapAgyStep_PlannerResponseWithThinkingAndToolCall_GivesThreeEntries', () => {
  const entries = mapAgyStep({ type: 'PLANNER_RESPONSE', thinking: 'plan it', content: 'Reading the file.', tool_calls: [{ name: 'view_file', args: { path: 'a.ts' } }] });
  assert.deepEqual(entries, [
    { role: 'assistant', kind: 'text', text: 'Thinking: plan it' },
    { role: 'assistant', kind: 'text', text: 'Reading the file.' },
    { role: 'assistant', kind: 'tool_use', text: 'view_file {"path":"a.ts"}' },
  ]);
});

test('mapAgyStep_GenericError_GivesErrorToolResult', () => {
  const entries = mapAgyStep({ type: 'GENERIC', status: 'ERROR', error: 'file not found' });
  assert.deepEqual(entries, [{ role: 'user', kind: 'tool_result', text: 'Error: file not found' }]);
});

test('mapAgyStep_ErrorMessageAndCheckpoint_GiveTextEntries', () => {
  assert.deepEqual(mapAgyStep({ type: 'ERROR_MESSAGE', error_code: '429', error: 'quota reached' }), [{ role: 'assistant', kind: 'text', text: 'Error 429: quota reached' }]);
  assert.deepEqual(mapAgyStep({ type: 'CHECKPOINT', content: 'summary of work' }), [{ role: 'user', kind: 'text', text: 'Context compacted: summary of work' }]);
});

test('readAgyTranscriptFile_MalformedAndPartialLines_SkipsThem', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'agy-transcript-'));
  const filePath = join(folder, 'transcript_full.jsonl');
  const goodFirst = JSON.stringify({ type: 'USER_INPUT', content: 'hello' });
  const goodLast = JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'hi there', tool_calls: [] });
  await writeFile(filePath, `${goodFirst}\n{"type":"GENERIC",\n${goodLast}\n{"type":"PLAN`, 'utf8');
  const view = await readAgyTranscriptFile(filePath, firstId);
  await rm(folder, { recursive: true, force: true });
  assert.deepEqual(view.entries, [{ role: 'user', kind: 'text', text: 'hello' }, { role: 'assistant', kind: 'text', text: 'hi there' }]);
});

test('findLastAgyAssistantText_ToolCallLast_GivesEarlierText', () => {
  const lines = [
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Earlier answer', tool_calls: [] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: '', tool_calls: [{ name: 'run', args: {} }] }),
    'not json',
  ];
  assert.equal(findLastAgyAssistantText(lines), 'Earlier answer');
});

test('extractAgySubagents_ParallelInvokeSubagent_ExtractsIdsRolesAndModels', () => {
  const steps = [
    {
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-24T12:00:00Z',
      tool_calls: [
        { name: 'invoke_subagent', args: { Role: '"Codebase Researcher"', TypeName: '"research"', Model: '"flash"', Prompt: '"Find all routes"' } },
        { name: 'invoke_subagent', args: { Role: '"Implementer"', TypeName: '"self"', Model: '"inherit"', Prompt: '"Apply the fix"' } },
      ],
    },
    { type: 'GENERIC', status: 'DONE', content: `Subagent started with conversationId: ${firstId}` },
    { type: 'GENERIC', status: 'DONE', content: `Launched subagent ${secondId}` },
  ];
  assert.deepEqual(extractAgySubagents(steps), [
    { conversationId: firstId, agentType: 'Codebase Researcher', roleName: 'Codebase Researcher', description: 'research', model: 'flash', startedAt: Date.parse('2026-12-24T12:00:00Z') },
    { conversationId: secondId, agentType: 'Implementer', roleName: 'Implementer', description: 'self', model: undefined, startedAt: Date.parse('2026-12-24T12:00:00Z') },
  ]);
});
