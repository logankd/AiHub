import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { calendarAdapter } from '../src/server/calendarAdapter.ts';
import { defaultHubSettings } from '../src/server/config.ts';
import { connectorRun } from '../src/server/connectorRun.ts';
import { pruneOldLogs } from '../src/server/diagnostics.ts';
import { createHubRefresh } from '../src/server/hubRefresh.ts';
import { openHubStore } from '../src/server/hubStore.ts';
import { meetingHistoryAdapter } from '../src/server/meetingHistoryAdapter.ts';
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

test('historyRefresh_DocBodyMarker_IsInNoLogFile', async () => {
  const savedFixtures = process.env.AIHUB_FAKE_CLAUDE_FIXTURES;
  process.env.AIHUB_FAKE_CLAUDE_FIXTURES = JSON.stringify({
    mcp__claude_ai_Google_Calendar__list_events: join(import.meta.dirname, 'fixtures', 'history-stream.jsonl'),
    mcp__claude_ai_Google_Drive__read_file_content: join(import.meta.dirname, 'fixtures', 'notes-read-stream.jsonl'),
  });
  const store = openHubStore(join(logFolder, 'history-log.sqlite'), { isPidAlive: () => true });
  const hubRefresh = createHubRefresh({
    store,
    adapters: [calendarAdapter, meetingHistoryAdapter],
    runConnector: ({ calls, runId }) => connectorRun({ calls, runId, executable: process.execPath, executableArgs: [join(import.meta.dirname, 'helpers', 'fakeClaude.ts')] }),
    readSettings: async () => defaultHubSettings,
    port: 4999,
    pid: process.pid,
    now: () => new Date('2026-12-14T08:00:00.000Z'),
    leaseMilliseconds: 60000,
  });

  hubRefresh.refresh({ trigger: 'manual' });
  await hubRefresh.whenIdle();
  if (savedFixtures === undefined) {
    delete process.env.AIHUB_FAKE_CLAUDE_FIXTURES;
  } else {
    process.env.AIHUB_FAKE_CLAUDE_FIXTURES = savedFixtures;
  }

  const notesRows = store.listItems({ source: 'notes', limit: 10 });
  assert.equal(notesRows.length, 1);
  assert.equal(notesRows[0].details?.summary, 'SYNTHETIC-SUMMARY-MARKER first line.');
  store.close();
  for (const name of await readdir(logFolder)) {
    if (name.includes('.sqlite')) {
      continue;
    }

    const content = await readFile(join(logFolder, name), 'utf8');
    assert.equal(content.includes('SYNTHETIC-TRANSCRIPT-MARKER'), false, `${name} holds the transcript marker`);
    assert.equal(content.includes('SYNTHETIC-SUMMARY-MARKER'), false, `${name} holds the summary marker`);
    assert.equal(content.includes('SYNTHETIC-NEXT-STEP-MARKER'), false, `${name} holds the next step marker`);
  }
});
