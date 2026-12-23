import assert from 'node:assert/strict';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, before, after, test } from 'node:test';
import { createAgyQuotaScanner } from '../src/server/agyQuota.ts';
import type { AgyQuotaDeps } from '../src/server/agyQuota.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const fixtureFolder = join(import.meta.dirname, 'fixtures', 'agy-quota');
const afterFirstHit = new Date(2026, 11, 8, 12, 0, 0);
const afterReset = new Date(2026, 11, 20, 12, 0, 0);
const expectedResetsAt = new Date(new Date(2026, 11, 7, 23, 37, 15, 299).getTime() + (157 * 3600 + 38 * 60 + 51) * 1000).toISOString();

let tempLogFolder: TempLogFolder;
const folders: string[] = [];

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-agy-quota-test-');
});

after(async () => {
  await tempLogFolder.restore();
});

afterEach(async () => {
  for (const folder of folders.splice(0)) {
    await rm(folder, { recursive: true, force: true });
  }
});

async function makeLogFolder(fixtureNames: string[]): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'aihub-agy-quota-logs-'));
  folders.push(folder);
  for (const name of fixtureNames) {
    await copyFile(join(fixtureFolder, name), join(folder, name.replace('cli-', 'cli-20261207_')));
    const modified = new Date(2026, 11, 7, 23, 40, 0);
    await utimes(join(folder, name.replace('cli-', 'cli-20261207_')), modified, modified);
  }

  return folder;
}

function makeDeps(defaultLogFolder: string, stories: { id: string; root: string; openQuestions: string[] }[] = []): AgyQuotaDeps {
  return { defaultLogFolder, hostedLogFolder: join(defaultLogFolder, 'no-hosted-logs'), listStories: async () => stories };
}

test('scanAgyQuota_FixtureLogWith429_ReturnsOutUntilReset', async () => {
  const folder = await makeLogFolder(['cli-quota.log', 'cli-ok.log']);
  const scanner = createAgyQuotaScanner(makeDeps(folder));
  await scanner.scanAgyQuota(afterFirstHit);
  const quota = scanner.readAgyQuota(afterFirstHit);
  assert.equal(quota.state, 'out');
  if (quota.state === 'out') {
    assert.equal(quota.resetsAt, expectedResetsAt);
    assert.equal(quota.source, 'agy log');
    assert.equal(quota.observedAt, new Date(2026, 11, 7, 23, 37, 15, 299).toISOString());
  }
});

test('scanAgyQuota_ResourceExhaustedErrorLine_ReturnsOut', async () => {
  const folder = await makeLogFolder(['cli-ok.log']);
  await writeFile(join(folder, 'cli-20261207_exhausted.log'), 'E1207 23:37:15.299000       1 session.go:1] rpc error: ResourceExhausted. Resets in 2h0m0s.\n');
  const modified = new Date(2026, 11, 7, 23, 40, 0);
  await utimes(join(folder, 'cli-20261207_exhausted.log'), modified, modified);
  const scanner = createAgyQuotaScanner(makeDeps(folder));
  await scanner.scanAgyQuota(afterFirstHit);
  assert.equal(scanner.readAgyQuota(new Date(2026, 11, 8, 0, 0, 0)).state, 'out');
});

test('scanAgyQuota_ResetPassed_ReturnsOk', async () => {
  const folder = await makeLogFolder(['cli-quota.log']);
  const scanner = createAgyQuotaScanner(makeDeps(folder));
  await scanner.scanAgyQuota(afterFirstHit);
  assert.deepEqual(scanner.readAgyQuota(afterReset), { state: 'ok' });
});

test('scanAgyQuota_LineWithoutResetText_ReturnsOutWithNullResetsAt', async () => {
  const folder = await makeLogFolder(['cli-no-reset.log']);
  const scanner = createAgyQuotaScanner(makeDeps(folder));
  await scanner.scanAgyQuota(afterFirstHit);
  const quota = scanner.readAgyQuota(new Date(2026, 11, 7, 23, 50, 0));
  assert.equal(quota.state === 'out' ? quota.resetsAt : 'not out', null);
  assert.deepEqual(scanner.readAgyQuota(new Date(2026, 11, 8, 1, 0, 0)), { state: 'ok' });
});

test('scanAgyQuota_StoryNote_ReturnsOutWithNoteSource', async () => {
  const folder = await makeLogFolder(['cli-ok.log']);
  const storyRoot = await mkdtemp(join(tmpdir(), 'aihub-agy-quota-story-'));
  folders.push(storyRoot);
  await mkdir(join(storyRoot, 'demo'));
  await writeFile(join(storyRoot, 'demo', 'state.md'), 'Session: x\n');
  const scanner = createAgyQuotaScanner(makeDeps(folder, [{ id: 'demo', root: storyRoot, openQuestions: ['note: agy quota until 2026-12-10T10:00:00.000Z'] }]));
  await scanner.scanAgyQuota(afterFirstHit);
  const quota = scanner.readAgyQuota(afterFirstHit);
  assert.equal(quota.state, 'out');
  if (quota.state === 'out') {
    assert.equal(quota.source, 'story note');
    assert.equal(quota.resetsAt, '2026-12-10T10:00:00.000Z');
  }
});

test('scanAgyQuota_AppendedLine_ReadsOnlyNewBytes', async () => {
  const folder = await makeLogFolder(['cli-quota.log']);
  const logPath = join(folder, 'cli-20261207_quota.log');
  const scanner = createAgyQuotaScanner(makeDeps(folder));
  await scanner.scanAgyQuota(afterFirstHit);
  const original = await readFile(logPath, 'utf8');
  await writeFile(logPath, original.replaceAll('157h38m51s', '999h38m51s'));
  await appendFile(logPath, 'E1208 11:00:00.000000       1 session.go:1] quota reached. Resets in 10h0m0s.\nE1208 11:30:00.000000       1 session.go:1] quota reached. Resets in 50h0m0s.');
  const later = new Date(afterFirstHit.getTime() + 31_000);
  await scanner.scanAgyQuota(later);
  const quota = scanner.readAgyQuota(later);
  assert.equal(quota.state === 'out' ? quota.resetsAt : 'not out', new Date(2026, 11, 8, 21, 0, 0).toISOString());
});

test('scanAgyQuota_NewerHitEndedAndFileDeleted_OlderHitStaysGone', async () => {
  const folder = await makeLogFolder(['cli-quota.log']);
  const scanner = createAgyQuotaScanner(makeDeps(folder));
  await scanner.scanAgyQuota(afterFirstHit);
  await rm(join(folder, 'cli-20261207_quota.log'));
  await writeFile(join(folder, 'cli-20261208_short.log'), 'E1208 11:00:00.000000       1 session.go:1] quota reached. Resets in 0h1m0s.\n');
  const later = new Date(afterFirstHit.getTime() + 31_000);
  await scanner.scanAgyQuota(later);
  const afterShortReset = new Date(afterFirstHit.getTime() + 62_000);
  await scanner.scanAgyQuota(afterShortReset);
  assert.deepEqual(scanner.readAgyQuota(afterShortReset), { state: 'ok' });
});

test('scanAgyQuota_EchoedPromptWithQuotaWords_GivesNoHit', async () => {
  const folder = await makeLogFolder([]);
  const promptLines = [
    'I1207 23:36:00.000000       1 handler.go:10] HandleUserInput called with text: why does agy say quota reached, code 429? Resets in 144h22m42s',
    'E1207 23:36:01.000000       1 handler.go:10] HandleUserInput called with text: RESOURCE_EXHAUSTED quota reached',
    'and a continuation line of that prompt: quota reached. Resets in 144h22m42s.',
  ];
  await writeFile(join(folder, 'cli-20261207_prompt.log'), `${promptLines.join('\n')}\n`);
  const scanner = createAgyQuotaScanner(makeDeps(folder));
  await scanner.scanAgyQuota(afterFirstHit);
  assert.deepEqual(scanner.readAgyQuota(afterFirstHit), { state: 'ok' });
});

test('scanAgyQuota_SecondCallWhileScanRuns_ReturnsSameScan', async () => {
  const folder = await makeLogFolder(['cli-quota.log']);
  const scanner = createAgyQuotaScanner(makeDeps(folder));
  const firstScan = scanner.scanAgyQuota(afterFirstHit);
  const secondScan = scanner.scanAgyQuota(new Date(afterFirstHit.getTime() + 60_000));
  assert.equal(secondScan, firstScan);
  await firstScan;
});

test('scanAgyQuota_HostedLogFolder_ReturnsHostedSource', async () => {
  const defaultFolder = await makeLogFolder([]);
  const hostedFolder = await makeLogFolder([]);
  await copyFile(join(fixtureFolder, 'cli-quota.log'), join(hostedFolder, 'terminal-1.log'));
  const modified = new Date(2026, 11, 7, 23, 40, 0);
  await utimes(join(hostedFolder, 'terminal-1.log'), modified, modified);
  const scanner = createAgyQuotaScanner({ ...makeDeps(defaultFolder), hostedLogFolder: hostedFolder });
  await scanner.scanAgyQuota(afterFirstHit);
  const quota = scanner.readAgyQuota(afterFirstHit);
  assert.equal(quota.state === 'out' ? quota.source : 'not out', 'hosted chat log');
});
