import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

let tempLogFolder: TempLogFolder;
let isConfig: (value: unknown) => boolean;
let defaultHubSettings: { workHours: { start: string; end: string } };

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-hub-config-test-');
  ({ isConfig, defaultHubSettings } = await import('../src/server/config.ts'));
});

after(async () => {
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
