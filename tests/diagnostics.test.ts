import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { dayLogPath, detail, pruneOldLogs } from '../src/server/diagnostics.ts';

let logFolder: string;
let savedLogDir: string | undefined;
let savedDiagnostics: string | undefined;

beforeEach(async () => {
  logFolder = await mkdtemp(join(tmpdir(), 'aihub-diagnostics-test-'));
  savedLogDir = process.env.AIHUB_LOG_DIR;
  savedDiagnostics = process.env.AIHUB_DIAGNOSTICS;
  process.env.AIHUB_LOG_DIR = logFolder;
});

afterEach(async () => {
  restoreEnv('AIHUB_LOG_DIR', savedLogDir);
  restoreEnv('AIHUB_DIAGNOSTICS', savedDiagnostics);
  await rm(logFolder, { recursive: true, force: true });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function dayName(date: Date): string {
  return `server-${date.toISOString().slice(0, 10)}.log`;
}

test('dayLogPath_FixedUtcDate_NamesTheUtcDay', () => {
  const date = new Date('2026-03-05T12:00:00Z');

  assert.equal(dayLogPath('logs', date), join('logs', 'server-2026-03-05.log'));
});

test('dayLogPath_LateEveningInWestOfUtc_StillNamesTheUtcDay', () => {
  const date = new Date('2026-03-05T23:59:00-08:00');

  assert.equal(dayLogPath('logs', date), join('logs', 'server-2026-03-06.log'));
});

test('pruneOldLogs_OldAndRecentDayFiles_RemovesOnlyTheOldOne', async () => {
  const now = new Date('2026-06-15T12:00:00Z');
  const oldName = dayName(new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000));
  const recentName = dayName(new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000));
  await writeFile(join(logFolder, oldName), 'old\n');
  await writeFile(join(logFolder, recentName), 'recent\n');
  await writeFile(join(logFolder, 'server.log'), 'legacy\n');

  pruneOldLogs(logFolder, now);

  const writtenToday = dayName(new Date());
  const remainingNames = (await readdir(logFolder)).filter(name => name !== writtenToday);
  assert.deepEqual(remainingNames.sort(), [recentName, 'server.log'].sort());
  const prunedLines = (await readFile(join(logFolder, writtenToday), 'utf8')).trim().split('\n');
  assert.equal(JSON.parse(prunedLines.at(-1) as string).event, 'logs_pruned');
});

test('detail_FlagUnset_WritesNothing', async () => {
  delete process.env.AIHUB_DIAGNOSTICS;

  detail('sample_detail', { value: 1 });

  assert.deepEqual(await readdir(logFolder), []);
});

test('detail_FlagSet_WritesOneLine', async () => {
  process.env.AIHUB_DIAGNOSTICS = '1';

  detail('sample_detail', () => ({ value: 1 }));

  const lines = (await readFile(join(logFolder, dayName(new Date())), 'utf8')).trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).event, 'sample_detail');
  assert.equal(JSON.parse(lines[0]).value, 1);
});
