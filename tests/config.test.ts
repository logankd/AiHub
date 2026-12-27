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

test('readHubConnectorCuts_NoCutsKey_DefaultsOneTurnOn', async () => {
  const { readHubConnectorCuts, defaultHubSettings } = await import('../src/server/config.ts');

  assert.deepEqual(readHubConnectorCuts(defaultHubSettings), { oneTurn: true });
});

test('readHubConnectorCuts_OneTurnFalse_ReturnsOff', async () => {
  const { readHubConnectorCuts, defaultHubSettings } = await import('../src/server/config.ts');

  assert.deepEqual(readHubConnectorCuts({ ...defaultHubSettings, connectorCuts: { oneTurn: false } }), { oneTurn: false });
});

test('readHubConnectorCuts_NonBooleanValueTwice_FallsBackToDefaultAndWarnsOnce', async () => {
  const { readHubConnectorCuts, defaultHubSettings } = await import('../src/server/config.ts');
  const invalidSettings = { ...defaultHubSettings, connectorCuts: { oneTurn: 'yes' as unknown as boolean } };

  assert.deepEqual(readHubConnectorCuts(invalidSettings), { oneTurn: true });
  assert.deepEqual(readHubConnectorCuts(invalidSettings), { oneTurn: true });

  const logName = `server-${new Date().toISOString().slice(0, 10)}.log`;
  const lines = (await readFile(join(tempFolder, logName), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.filter(line => line.event === 'hub_connector_cuts_invalid').length, 1);
});

test('mergeConfigForSave_BodyWithRemote_KeepsDiskRemote', async () => {
  const { mergeConfigForSave } = await import('../src/server/config.ts');
  const diskRemote = { host: 'aihub-test.example.ts.net', login: 'phone-user@example.com', port: 4436 };
  const diskConfig = { storyRoots: ['C:\\Sample\\roots\\first'], prices: {}, remote: diskRemote };
  const body = { storyRoots: ['C:\\Sample\\roots\\first'], prices: {}, remote: { host: 'evil.example.ts.net', login: 'other-user@example.com', port: 4437 } };

  assert.deepEqual(mergeConfigForSave(body, diskConfig).remote, diskRemote);
});

test('mergeConfigForSave_BodyWithoutDefaultChatTool_KeepsDiskValue', async () => {
  const { mergeConfigForSave } = await import('../src/server/config.ts');
  const diskConfig = { storyRoots: ['C:\\Sample\\roots\\first'], prices: {}, defaultChatTool: 'agy' as const };
  const body = { storyRoots: ['C:\\Sample\\roots\\first'], prices: {} };

  assert.equal(mergeConfigForSave(body, diskConfig).defaultChatTool, 'agy');
});

test('isConfig_DefaultChatToolNotATool_ReturnsFalse', async () => {
  const { isConfig } = await import('../src/server/config.ts');
  const baseConfig = { storyRoots: ['C:\\Sample\\roots\\first'], prices: {} };

  assert.equal(isConfig({ ...baseConfig, defaultChatTool: 'gemini' }), false);
  assert.equal(isConfig({ ...baseConfig, defaultChatTool: 'agy' }), true);
});

test('readDefaultChatTool_KeyMissing_ReturnsClaude', async () => {
  const { readDefaultChatTool } = await import('../src/server/config.ts');

  assert.equal(readDefaultChatTool({ storyRoots: [], prices: {} }), 'claude');
});

test('readConfig_BadRemoteBlock_RestOfConfigLoads', async () => {
  const { readRemoteSettings } = await import('../src/server/config.ts');
  const slack = { isEnabled: true, target: 'U0AAAAAAAA', delaySeconds: 30 };
  const badBlocks = [
    { host: 'aihub-test.example.ts.net', login: 'phone-user@example.com', port: 80 },
    { host: 'Not A Host', login: 'phone-user@example.com', port: 4436 },
  ];
  for (const remote of badBlocks) {
    await writeFile(configFilePath, JSON.stringify({ storyRoots: ['C:\\Sample\\roots\\third'], prices: {}, slack, remote }));

    const { config, isInvalid } = await readConfig() as { config: { storyRoots: string[]; slack: unknown; remote: Parameters<typeof readRemoteSettings>[0]['remote'] }; isInvalid: boolean };

    assert.equal(isInvalid, false);
    assert.deepEqual(config.storyRoots, ['C:\\Sample\\roots\\third']);
    assert.deepEqual(config.slack, slack);
    assert.equal(readRemoteSettings(config as Parameters<typeof readRemoteSettings>[0], 4317), undefined);
  }
});
