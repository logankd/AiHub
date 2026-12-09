import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

let tempFolder: string;
let configFilePath: string;
let readConfig: () => Promise<unknown>;

before(async () => {
  tempFolder = await mkdtemp(join(tmpdir(), 'aihub-config-test-'));
  configFilePath = join(tempFolder, 'aihub.config.json');
  await writeFile(configFilePath, JSON.stringify({ storyRoots: ['C:\\Sample\\roots\\first'], prices: {} }));
  process.env.AIHUB_CONFIG = configFilePath;
  process.env.AIHUB_LOG_DIR = tempFolder;
  ({ readConfig } = await import('../src/server/config.ts'));
});

after(async () => {
  delete process.env.AIHUB_CONFIG;
  delete process.env.AIHUB_LOG_DIR;
  await rm(tempFolder, { recursive: true, force: true });
});

async function readConfigReadLines(): Promise<Record<string, unknown>[]> {
  const logName = `server-${new Date().toISOString().slice(0, 10)}.log`;
  const text = await readFile(join(tempFolder, logName), 'utf8');
  return text
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(line => line.event === 'config_read');
}

test('readConfig_UnchangedFileReadTwice_LogsOneConfigRead', async () => {
  await readConfig();
  await readConfig();

  assert.equal((await readConfigReadLines()).length, 1);
});

test('readConfig_StoryRootChanged_LogsASecondConfigRead', async () => {
  await readConfig();
  await writeFile(configFilePath, JSON.stringify({ storyRoots: ['C:\\Sample\\roots\\second'], prices: {} }));

  await readConfig();

  const lines = await readConfigReadLines();
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[1].storyRoots, ['C:\\Sample\\roots\\second']);
});
