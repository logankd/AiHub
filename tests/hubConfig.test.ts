import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';
import type { AiHubConfig, HubInboxSettings, HubSettings, HubSlackSettings } from '../src/server/config.ts';

let tempLogFolder: TempLogFolder;
let isConfig: (value: unknown) => boolean;
let defaultHubSettings: HubSettings;
let defaultHubSlackSettings: HubSlackSettings;
let readHubInboxSettings: (settings: HubSettings) => HubInboxSettings;
let readHubSettings: (config: AiHubConfig) => HubSettings;
let readHubSlackSettings: (settings: HubSettings) => HubSlackSettings;
let mergeConfigForSave: (body: AiHubConfig, diskConfig: AiHubConfig) => AiHubConfig;
let writeConfig: (config: AiHubConfig) => Promise<void>;
let readConfig: () => Promise<{ config: AiHubConfig; isInvalid: boolean }>;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-hub-config-test-');
  process.env.AIHUB_CONFIG = join(tempLogFolder.path, 'aihub.config.json');
  ({ isConfig, defaultHubSettings, defaultHubSlackSettings, readHubInboxSettings, readHubSettings, readHubSlackSettings, mergeConfigForSave, writeConfig, readConfig } = await import('../src/server/config.ts'));
});

after(async () => {
  delete process.env.AIHUB_CONFIG;
  await tempLogFolder.restore();
});

function buildConfig(hub: unknown): unknown {
  return { storyRoots: ['C:\\Sample\\roots\\first'], prices: {}, hub };
}

test('isConfig_ValidHubShape_ReturnsTrue', () => {
  assert.equal(isConfig(buildConfig(defaultHubSettings)), true);
});

test('isConfig_HubEndBeforeStart_ReturnsFalse', () => {
  const hub = { ...defaultHubSettings, workHours: { ...defaultHubSettings.workHours, start: '22:30', end: '10:00' } };
  assert.equal(isConfig(buildConfig(hub)), false);
});

test('isConfig_ValidInbox_ReturnsTrue', () => {
  const hub = { ...defaultHubSettings, inbox: { accountAlias: 'sample1', addresses: ['person@example.com'], trackerSenders: ['@example.org'], people: ['colleague@example.com'] } };
  assert.equal(isConfig(buildConfig(hub)), true);
});

test('isConfig_InboxAliasWithUpperCase_ReturnsFalse', () => {
  const hub = { ...defaultHubSettings, inbox: { accountAlias: 'Sample' } };
  assert.equal(isConfig(buildConfig(hub)), false);
});

test('readHubInboxSettings_HubWithoutInbox_ReturnsDefaults', () => {
  assert.deepEqual(readHubInboxSettings(defaultHubSettings), { accountAlias: 'default', addresses: [], trackerSenders: [], people: [] });
});

test('readHubSettings_HubWithoutBrief_ReturnsDefaultBrief', () => {
  const config = buildConfig(defaultHubSettings) as AiHubConfig;
  assert.deepEqual(readHubSettings(config).brief, { isEnabled: false, time: '10:00', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'] });
});

test('isConfig_HubWithValidBrief_ReturnsTrue', () => {
  const hub = { ...defaultHubSettings, brief: { isEnabled: true, time: '08:30', days: ['Mon', 'Wed'] } };
  assert.equal(isConfig(buildConfig(hub)), true);
});

test('isConfig_HubWithBadBriefTime_ReturnsFalse', () => {
  const hub = { ...defaultHubSettings, brief: { isEnabled: true, time: '25:00', days: ['Mon'] } };
  assert.equal(isConfig(buildConfig(hub)), false);
});

test('isConfig_HubWithoutBrief_ReturnsTrue', () => {
  assert.equal(isConfig(buildConfig(defaultHubSettings)), true);
});

test('writeConfig_HubWithBrief_RoundTripsBrief', async () => {
  const brief = { isEnabled: true, time: '07:45', days: ['Tue', 'Thu'] };
  await writeConfig(buildConfig({ ...defaultHubSettings, brief }) as AiHubConfig);
  const { config } = await readConfig();
  assert.deepEqual(config.hub?.brief, brief);
});

test('mergeConfigForSave_BodyHubWithoutBrief_KeepsBriefFromDisk', () => {
  const brief = { isEnabled: true, time: '09:15', days: ['Fri'] };
  const diskConfig = buildConfig({ ...defaultHubSettings, brief }) as AiHubConfig;
  const body = buildConfig(defaultHubSettings) as AiHubConfig;
  assert.deepEqual(mergeConfigForSave(body, diskConfig).hub?.brief, brief);
});

test('writeConfig_HubWithConnectorCuts_RoundTripsCutsAndMergeKeepsDiskCuts', async () => {
  const connectorCuts = { oneTurn: false };
  const diskConfig = buildConfig({ ...defaultHubSettings, connectorCuts }) as AiHubConfig;
  const body = buildConfig(defaultHubSettings) as AiHubConfig;
  await writeConfig(mergeConfigForSave(body, diskConfig));
  const { config } = await readConfig();
  assert.deepEqual(config.hub?.connectorCuts, connectorCuts);
});

test('readHubSlackSettings_HubWithoutSlack_ReturnsDefaults', () => {
  assert.deepEqual(readHubSlackSettings(defaultHubSettings), defaultHubSlackSettings);
});

test('readHubSettings_HubWithoutSlack_FillsSlackDefaults', () => {
  const config = buildConfig(defaultHubSettings) as AiHubConfig;
  assert.deepEqual(readHubSettings(config).slack, readHubSlackSettings(defaultHubSettings));
});

test('isConfig_ValidSlack_ReturnsTrue', () => {
  const hub = { ...defaultHubSettings, slack: { workspaceAlias: 'sample', userId: 'U0SAMPLE01', channels: ['sample-channel-one', 'sample-channel-two'] } };
  assert.equal(isConfig(buildConfig(hub)), true);
});

test('isConfig_SlackBadUserId_ReturnsFalse', () => {
  const hub = { ...defaultHubSettings, slack: { userId: 'sample-user' } };
  assert.equal(isConfig(buildConfig(hub)), false);
});

test('isConfig_HubSlackEmptyUserId_ReturnsTrue', () => {
  const hub = { ...defaultHubSettings, slack: { workspaceAlias: 'default', userId: '', channels: [] } };
  assert.equal(isConfig(buildConfig(hub)), true);
});

test('isConfig_SlackDisabledWithEmptyTarget_ReturnsTrue', () => {
  const config = { storyRoots: ['C:\\Sample\\roots\\first'], prices: {}, slack: { isEnabled: false, target: '', delaySeconds: 120 } };
  assert.equal(isConfig(config), true);
});

test('isConfig_SlackEnabledWithEmptyTarget_ReturnsFalse', () => {
  const config = { storyRoots: ['C:\\Sample\\roots\\first'], prices: {}, slack: { isEnabled: true, target: '', delaySeconds: 120 } };
  assert.equal(isConfig(config), false);
});

test('isConfig_ExampleConfigFile_ReturnsTrue', async () => {
  const exampleText = await readFile(join(import.meta.dirname, '..', 'aihub.config.example.json'), 'utf8');
  assert.equal(isConfig(JSON.parse(exampleText)), true);
});

test('isConfig_SlackChannelWithHashPrefix_ReturnsFalse', () => {
  const hub = { ...defaultHubSettings, slack: { channels: ['#sample-channel-one'] } };
  assert.equal(isConfig(buildConfig(hub)), false);
});

test('isConfig_SlackDuplicateChannels_ReturnsFalse', () => {
  const hub = { ...defaultHubSettings, slack: { channels: ['sample-channel-one', 'sample-channel-one'] } };
  assert.equal(isConfig(buildConfig(hub)), false);
});

test('isConfig_SlackMoreThanTenChannels_ReturnsFalse', () => {
  const channels = Array.from({ length: 11 }, (_, index) => `sample-channel-${index}`);
  const hub = { ...defaultHubSettings, slack: { channels } };
  assert.equal(isConfig(buildConfig(hub)), false);
});

test('writeConfig_HubWithSlack_RoundTripsSlack', async () => {
  const slack = { workspaceAlias: 'sample', userId: 'U0SAMPLE01', channels: ['sample-channel-one'] };
  await writeConfig(buildConfig({ ...defaultHubSettings, slack }) as AiHubConfig);
  const { config } = await readConfig();
  assert.deepEqual(config.hub?.slack, slack);
});

test('mergeConfigForSave_BodyHubWithoutSlack_KeepsSlackFromDisk', () => {
  const slack = { workspaceAlias: 'sample', userId: 'U0SAMPLE01', channels: ['sample-channel-one'] };
  const diskConfig = buildConfig({ ...defaultHubSettings, slack }) as AiHubConfig;
  const body = buildConfig(defaultHubSettings) as AiHubConfig;
  assert.deepEqual(mergeConfigForSave(body, diskConfig).hub?.slack, slack);
});

test('mergeConfigForSave_BodyWithoutLedgerFolder_KeepsDiskValue', () => {
  const diskConfig = buildConfig({ ...defaultHubSettings, ledgerFolder: 'C:\\Sample\\lists' }) as AiHubConfig;
  const body = buildConfig(defaultHubSettings) as AiHubConfig;
  assert.equal(mergeConfigForSave(body, diskConfig).hub?.ledgerFolder, 'C:\\Sample\\lists');
});

test('isConfig_RelativeLedgerFolder_IsRejected', () => {
  const hub = { ...defaultHubSettings, ledgerFolder: 'sample\\lists' };
  assert.equal(isConfig(buildConfig(hub)), false);
});

test('writeConfig_HubWithLedgerFolder_RoundTripsLedgerFolder', async () => {
  await writeConfig(buildConfig({ ...defaultHubSettings, ledgerFolder: 'C:\\Sample\\lists' }) as AiHubConfig);
  const { config } = await readConfig();
  assert.equal(config.hub?.ledgerFolder, 'C:\\Sample\\lists');
});

test('isConfig_ValidStoryIdPattern_Accepts', () => {
  const hub = { ...defaultHubSettings, links: { storyIdPattern: 'SAMPLE-\\d+' } };
  assert.equal(isConfig(buildConfig(hub)), true);
});

test('isConfig_InvalidStoryIdPattern_Refuses', () => {
  const hub = { ...defaultHubSettings, links: { storyIdPattern: '(' } };
  assert.equal(isConfig(buildConfig(hub)), false);
});

test('isConfig_NestedQuantifierStoryIdPattern_Refuses', () => {
  const hub = { ...defaultHubSettings, links: { storyIdPattern: '([a-z]+-?)+\\d' } };
  assert.equal(isConfig(buildConfig(hub)), false);
});

test('writeConfig_HubWithLinks_RoundTripsStoryIdPattern', async () => {
  await writeConfig(buildConfig({ ...defaultHubSettings, links: { storyIdPattern: 'SAMPLE-\\d+' } }) as AiHubConfig);
  const { config } = await readConfig();
  assert.equal(config.hub?.links?.storyIdPattern, 'SAMPLE-\\d+');
});

test('mergeConfigForSave_BodyHubWithoutLinks_KeepsLinksFromDisk', () => {
  const links = { storyIdPattern: 'SAMPLE-\\d+' };
  const diskConfig = buildConfig({ ...defaultHubSettings, links }) as AiHubConfig;
  const body = buildConfig(defaultHubSettings) as AiHubConfig;
  assert.deepEqual(mergeConfigForSave(body, diskConfig).hub?.links, links);
});
