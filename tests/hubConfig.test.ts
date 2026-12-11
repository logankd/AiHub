import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';
import type { AiHubConfig, HubInboxSettings, HubSettings } from '../src/server/config.ts';

let tempLogFolder: TempLogFolder;
let isConfig: (value: unknown) => boolean;
let defaultHubSettings: HubSettings;
let readHubInboxSettings: (settings: HubSettings) => HubInboxSettings;
let readHubSettings: (config: AiHubConfig) => HubSettings;
let mergeConfigForSave: (body: AiHubConfig, diskConfig: AiHubConfig) => AiHubConfig;
let writeConfig: (config: AiHubConfig) => Promise<void>;
let readConfig: () => Promise<{ config: AiHubConfig; isInvalid: boolean }>;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-hub-config-test-');
  process.env.AIHUB_CONFIG = join(tempLogFolder.path, 'aihub.config.json');
  ({ isConfig, defaultHubSettings, readHubInboxSettings, readHubSettings, mergeConfigForSave, writeConfig, readConfig } = await import('../src/server/config.ts'));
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
  assert.deepEqual(readHubInboxSettings(defaultHubSettings), { accountAlias: 'd2d', addresses: [], trackerSenders: ['azuredevops@microsoft.com'], people: [] });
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
