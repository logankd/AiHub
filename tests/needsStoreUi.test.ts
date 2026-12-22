import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { dayLogPath } from '../src/server/diagnostics.ts';
import { createNeedsStore } from '../src/server/needsStore.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

let tempLogFolder: TempLogFolder;
let savedDiagnostics: string | undefined;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-needs-store-ui-test-');
  savedDiagnostics = process.env.AIHUB_DIAGNOSTICS;
  process.env.AIHUB_DIAGNOSTICS = '1';
});

after(async () => {
  if (savedDiagnostics === undefined) {
    delete process.env.AIHUB_DIAGNOSTICS;
  } else {
    process.env.AIHUB_DIAGNOSTICS = savedDiagnostics;
  }

  await tempLogFolder.restore();
});

async function waitForLogText(pattern: RegExp): Promise<boolean> {
  const logPath = dayLogPath(tempLogFolder.path, new Date());
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (existsSync(logPath) && pattern.test(readFileSync(logPath, 'utf8'))) {
      return true;
    }

    await new Promise(resolve => setTimeout(resolve, 50));
  }

  return false;
}

test('createNeedsStore_BadSectionFields_ReadsEmptyAndLogs', async () => {
  const dataFolder = join(tempLogFolder.path, 'bad-fields');
  await mkdir(dataFolder, { recursive: true });
  await writeFile(join(dataFolder, 'needs-7.json'), JSON.stringify({ firstSeenAt: {}, seen: {}, sectionSeenAt: 5, ledgerSeenIds: 'x', agentSeenIds: [1, 2] }));

  const store = createNeedsStore({ dataFolder, port: 7 });

  assert.equal(store.readSectionSeenAt('meetings'), undefined);
  assert.equal(store.readSeenIds('ledger'), undefined);
  assert.equal(store.readSeenIds('agents'), undefined);
  assert.equal(await waitForLogText(/"event":"needs_store_field_ignored"[^\n]*"field":"ledgerSeenIds"/), true);
});

test('createNeedsStore_StoredSectionFields_ReadBackAfterReopen', async () => {
  const dataFolder = join(tempLogFolder.path, 'good-fields');
  const store = createNeedsStore({ dataFolder, port: 8 });
  await store.markSectionSeen('meetings', '2026-12-21T08:00:00.000Z');
  await store.writeSeenIds('ledger', ['done:A1', 'outstanding:B2']);

  const reopened = createNeedsStore({ dataFolder, port: 8 });

  assert.equal(reopened.readSectionSeenAt('meetings'), '2026-12-21T08:00:00.000Z');
  assert.deepEqual(reopened.readSeenIds('ledger'), ['done:A1', 'outstanding:B2']);
  assert.equal(reopened.readSeenIds('agents'), undefined);
});
