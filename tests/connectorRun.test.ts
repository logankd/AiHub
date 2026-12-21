import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, test } from 'node:test';
import { connectorRun, sweepStaleConnectorFolders } from '../src/server/connectorRun.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const calendarTool = 'mcp__claude_ai_Google_Calendar__list_events';
const fakeClaudePath = join(import.meta.dirname, 'helpers', 'fakeClaude.ts');
const sampleCalls = [{ callId: 'call-1', source: 'sample', tool: calendarTool, pinnedInput: { timeZone: 'UTC' } }];
const syntheticTitle = 'Synthetic Sample Title';

let tempLogFolder: TempLogFolder;
let logFolder: string;
let savedFixture: string | undefined;

beforeEach(async () => {
  tempLogFolder = await useTempLogFolder('aihub-connector-run-test-');
  logFolder = tempLogFolder.path;
  savedFixture = process.env.AIHUB_FAKE_CLAUDE_FIXTURE;
});

afterEach(async () => {
  restoreEnv('AIHUB_FAKE_CLAUDE_FIXTURE', savedFixture);
  await tempLogFolder.restore();
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

test('connectorRun_FakeClaudeReplaysOneCall_ReturnsRawResultAndCost', async () => {
  const result = await connectorRun({ calls: sampleCalls, runId: 'sample-run-one', executable: process.execPath, executableArgs: [fakeClaudePath] });

  assert.equal(result.attempts, 1);
  assert.deepEqual(result.missingCallIds, []);
  assert.equal(result.costUsd, 0.012);
  assert.equal(result.terminalReason, 'hook_stopped');
  assert.match(result.results.get('call-1') ?? '', /sample-event-1/);
});

test('connectorRun_FakeClaudeNeverCalls_RetriesOnceAndReportsMissing', async () => {
  const fixturePath = join(logFolder, 'no-call-stream.jsonl');
  await writeFile(fixturePath, `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', total_cost_usd: 0.001 })}\n`);
  process.env.AIHUB_FAKE_CLAUDE_FIXTURE = fixturePath;

  const result = await connectorRun({ calls: sampleCalls, runId: 'sample-run-two', executable: process.execPath, executableArgs: [fakeClaudePath] });

  assert.equal(result.attempts, 2);
  assert.deepEqual(result.missingCallIds, ['call-1']);
  assert.deepEqual(result.failures, [{ callId: 'call-1', failure: 'hook_missing' }]);
});

test('connectorRun_StreamHasTitleAndBody_SavedProjectionHasNeither', async () => {
  await connectorRun({ calls: sampleCalls, runId: 'sample-run-three', executable: process.execPath, executableArgs: [fakeClaudePath] });

  const streamNames = (await readdir(logFolder)).filter(name => name.startsWith('connector-run-'));
  assert.equal(streamNames.length, 1);
  const savedStream = await readFile(join(logFolder, streamNames[0]), 'utf8');
  assert.equal(savedStream.includes(syntheticTitle), false);
  assert.equal(savedStream.includes('sample-event-1'), false);
  assert.equal(savedStream.includes('tool_use_result'), false);
});

test('connectorRun_StreamHoldsPersistedOutputWrapper_ReturnsHookText', async () => {
  process.env.AIHUB_FAKE_CLAUDE_FIXTURE = join(import.meta.dirname, 'fixtures', 'persisted-output-stream.jsonl');

  const result = await connectorRun({ calls: sampleCalls, runId: 'sample-run-wrapper', executable: process.execPath, executableArgs: [fakeClaudePath] });

  assert.deepEqual(result.missingCallIds, []);
  assert.match(result.results.get('call-1') ?? '', /sample-event-1/);
  assert.equal((result.results.get('call-1') ?? '').includes('persisted-output'), false);
});

test('connectorRun_TwoStagesWithOneRunId_LeavesOneStreamFilePerStage', async () => {
  await connectorRun({ calls: sampleCalls, runId: 'sample-run-stages', stage: 1, executable: process.execPath, executableArgs: [fakeClaudePath] });
  await connectorRun({ calls: sampleCalls, runId: 'sample-run-stages', stage: 2, executable: process.execPath, executableArgs: [fakeClaudePath] });

  const streamNames = (await readdir(logFolder)).filter(name => name.startsWith('connector-run-')).sort();
  assert.equal(streamNames.length, 2);
  assert.match(streamNames[0], /-sample-run-stages-stage-1-attempt-1-run-\d+\.jsonl$/);
  assert.match(streamNames[1], /-sample-run-stages-stage-2-attempt-1-run-\d+\.jsonl$/);
});

test('connectorRun_TwoStageTwoRunsInOneRefresh_KeepsTwoDistinctStreamFiles', async () => {
  await connectorRun({ calls: sampleCalls, runId: 'sample-run-two-reads', stage: 2, executable: process.execPath, executableArgs: [fakeClaudePath] });
  await connectorRun({ calls: sampleCalls, runId: 'sample-run-two-reads', stage: 2, executable: process.execPath, executableArgs: [fakeClaudePath] });

  const streamNames = (await readdir(logFolder)).filter(name => name.startsWith('connector-run-'));
  assert.equal(streamNames.length, 2);
  assert.equal(new Set(streamNames).size, 2);
});

test('connectorRun_ResultMessageHasUsage_SavedResultLineHoldsNumbersAndNoText', async () => {
  process.env.AIHUB_FAKE_CLAUDE_FIXTURE = join(import.meta.dirname, 'fixtures', 'usage-stream.jsonl');

  await connectorRun({ calls: sampleCalls, runId: 'sample-run-usage', executable: process.execPath, executableArgs: [fakeClaudePath] });

  const streamNames = (await readdir(logFolder)).filter(name => name.startsWith('connector-run-'));
  const savedStream = await readFile(join(logFolder, streamNames[0]), 'utf8');
  const resultLine = JSON.parse(savedStream.split('\n').filter(streamLine => streamLine.includes('"type":"result"'))[0]);
  assert.deepEqual(resultLine.usage, { input_tokens: 11, output_tokens: 22, cache_creation_input_tokens: 33, cache_read_input_tokens: 44 });
  assert.equal(resultLine.modelUsage['sample-model'].costUSD, 0.012);
  assert.equal(savedStream.includes(syntheticTitle), false);
  assert.equal(savedStream.includes('standard'), false);
});

test('connectorRun_AfterRun_RemovesRunFolder', async () => {
  const savedTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  const isolatedTemp = await mkdtemp(join(tmpdir(), 'aihub-connector-run-temp-'));
  process.env.TEMP = isolatedTemp;
  process.env.TMP = isolatedTemp;
  process.env.TMPDIR = isolatedTemp;
  try {
    await connectorRun({ calls: sampleCalls, runId: 'sample-run-folder', executable: process.execPath, executableArgs: [fakeClaudePath] });

    assert.deepEqual((await readdir(isolatedTemp)).filter(name => name.startsWith('aihub-connector-')), []);
  } finally {
    restoreEnv('TEMP', savedTemp.TEMP);
    restoreEnv('TMP', savedTemp.TMP);
    restoreEnv('TMPDIR', savedTemp.TMPDIR);
  }
});

test('sweepStaleConnectorFolders_FolderOlderThanLease_RemovesIt', async () => {
  const staleFolder = await mkdtemp(join(tmpdir(), 'aihub-connector-'));
  const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(staleFolder, oldTime, oldTime);

  sweepStaleConnectorFolders(new Date(), 60 * 60 * 1000);

  assert.equal(existsSync(staleFolder), false);
});

test('connectorRun_OneTurnCut_PromptAsksOneMessageAndSavesBothResults', async () => {
  const promptRecorderFolder = await mkdtemp(join(tmpdir(), 'aihub-prompt-recorder-'));
  const promptPath = join(promptRecorderFolder, 'prompt.txt');
  const recorderPath = join(promptRecorderFolder, 'recorder.ts');
  await writeFile(recorderPath, `import { readFileSync, writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(promptPath)}, readFileSync(0, 'utf8'));\nprocess.stdin.destroy();\nawait import(${JSON.stringify(pathToFileURL(fakeClaudePath).href)});\n`);
  process.env.AIHUB_FAKE_CLAUDE_FIXTURE = join(import.meta.dirname, 'fixtures', 'calendar-two-calls-one-message-stream.jsonl');
  const twoCalls = [
    { callId: 'call-1', source: 'sample', tool: calendarTool, pinnedInput: { timeZone: 'UTC' } },
    { callId: 'call-2', source: 'sample', tool: calendarTool, pinnedInput: { timeZone: 'Europe/Amsterdam' } },
  ];

  const result = await connectorRun({ calls: twoCalls, runId: 'sample-run-one-turn', cuts: { oneTurn: true }, executable: process.execPath, executableArgs: [recorderPath] });

  assert.match(await readFile(promptPath, 'utf8'), /Call all of these tools in one message, in parallel/);
  assert.deepEqual(result.missingCallIds, []);
  assert.match(result.results.get('call-1') ?? '', /sample-event-1/);
  assert.match(result.results.get('call-2') ?? '', /sample-event-2/);
  assert.equal(result.terminalReason, 'hook_stopped');
});

test('connectorRun_CutsOff_PromptKeepsOneCallPerMessage', async () => {
  const promptRecorderFolder = await mkdtemp(join(tmpdir(), 'aihub-prompt-recorder-'));
  const promptPath = join(promptRecorderFolder, 'prompt.txt');
  const recorderPath = join(promptRecorderFolder, 'recorder.ts');
  await writeFile(recorderPath, `import { readFileSync, writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(promptPath)}, readFileSync(0, 'utf8'));\nprocess.stdin.destroy();\nawait import(${JSON.stringify(pathToFileURL(fakeClaudePath).href)});\n`);

  await connectorRun({ calls: sampleCalls, runId: 'sample-run-no-cuts', executable: process.execPath, executableArgs: [recorderPath] });

  assert.match(await readFile(promptPath, 'utf8'), /Make one tool call per message/);
});
