import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { answerRun } from '../src/server/answerRun.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const fakeClaudePath = join(import.meta.dirname, 'helpers', 'fakeClaude.ts');
const summaryFixturePath = join(import.meta.dirname, 'fixtures', 'summary-stream.jsonl');

let tempLogFolder: TempLogFolder;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-answer-run-test-');
});

after(async () => {
  await tempLogFolder.restore();
});

test('answerRun_FakeClaudeWithExtraEnvFixture_ReturnsTextAndZeroToolAttempts', async () => {
  const result = await answerRun({
    prompt: 'Sample prompt',
    runId: 'sample-answer-run',
    executable: process.execPath,
    executableArgs: [fakeClaudePath],
    extraEnv: { AIHUB_FAKE_CLAUDE_FIXTURE: summaryFixturePath },
  });

  assert.match(result.text, /"ref":"t1"/);
  assert.equal(result.toolAttemptCount, 0);
  assert.equal(result.mcpServerCount, 0);
  assert.equal(result.costUsd, 0.003);
  assert.equal(result.terminalReason, 'completed');
});
