import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { killLiveHeadlessChildren, runHeadlessClaude } from '../src/server/headlessRun.ts';

let tempFolder: string;
let savedLogDir: string | undefined;

before(async () => {
  tempFolder = await mkdtemp(join(tmpdir(), 'aihub-headless-run-test-'));
  savedLogDir = process.env.AIHUB_LOG_DIR;
  process.env.AIHUB_LOG_DIR = tempFolder;
});

after(async () => {
  if (savedLogDir === undefined) {
    delete process.env.AIHUB_LOG_DIR;
  } else {
    process.env.AIHUB_LOG_DIR = savedLogDir;
  }

  await rm(tempFolder, { recursive: true, force: true });
});

test('killLiveHeadlessChildren_ChildRunning_KillsItBeforeTimeout', async () => {
  const runPromise = runHeadlessClaude({
    executable: process.execPath,
    executableArgs: ['-e', 'setTimeout(() => {}, 60000)'],
    args: [],
    settings: {},
    prompt: 'sample prompt',
    timeoutMilliseconds: 60000,
    runFolder: tempFolder,
  });

  const killedCount = killLiveHeadlessChildren('test stop');
  const runResult = await runPromise;

  assert.equal(killedCount, 1);
  assert.equal(runResult.isTimedOut, false);
  assert.equal(killLiveHeadlessChildren('test stop again'), 0);
});
