import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { pruneOldLogs } from '../src/server/diagnostics.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

let tempLogFolder: TempLogFolder;
let logFolder: string;

beforeEach(async () => {
  tempLogFolder = await useTempLogFolder('aihub-connector-logs-test-');
  logFolder = tempLogFolder.path;
});

afterEach(async () => {
  await tempLogFolder.restore();
});

test('pruneOldLogs_OldConnectorRunFile_RemovesIt', async () => {
  await writeFile(join(logFolder, 'connector-run-2026-03-01-sample-run-attempt-1.jsonl'), '{}');
  await writeFile(join(logFolder, 'connector-run-2026-03-09-sample-run-attempt-1.jsonl'), '{}');

  pruneOldLogs(logFolder, new Date('2026-03-10T12:00:00Z'));

  const remainingNames = (await readdir(logFolder)).filter(name => name.startsWith('connector-run-'));
  assert.deepEqual(remainingNames, ['connector-run-2026-03-09-sample-run-attempt-1.jsonl']);
});
