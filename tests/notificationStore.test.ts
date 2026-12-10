import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createNotificationStore } from '../src/server/notificationStore.ts';

test('notificationStore_PruneClosed_DropsOnlyOldClosedKeys', () => {
  const nowMilliseconds = Date.parse('2026-03-01T00:00:00.000Z');
  const store = createNotificationStore({ dataFolder: join(tmpdir(), 'aihub-notifications-unused'), port: 4998 });
  store.add('gate:old-closed', '2026-01-01T00:00:00.000Z', false);
  store.add('gate:old-open', '2026-01-01T00:00:00.000Z', false);
  store.add('gate:recent-closed', '2026-02-20T00:00:00.000Z', false);

  const prunedCount = store.pruneClosed(new Set(['gate:old-open']), nowMilliseconds);

  assert.equal(prunedCount, 1);
  assert.equal(store.has('gate:old-closed'), false);
  assert.equal(store.has('gate:old-open'), true);
  assert.equal(store.has('gate:recent-closed'), true);
});

test('notificationStore_SaveThenLoad_KeepsSentKeys', async () => {
  const dataFolder = await mkdtemp(join(tmpdir(), 'aihub-notifications-'));
  try {
    const firstStore = createNotificationStore({ dataFolder, port: 4999 });
    assert.equal(firstStore.isFresh, true);
    firstStore.add('gate:sample-story:sample-run:0123456789abcdef', '2026-01-01T00:00:00.000Z', false);
    await firstStore.save();

    const secondStore = createNotificationStore({ dataFolder, port: 4999 });

    assert.equal(secondStore.isFresh, false);
    assert.equal(secondStore.has('gate:sample-story:sample-run:0123456789abcdef'), true);
    assert.equal(secondStore.get('gate:sample-story:sample-run:0123456789abcdef')?.notifiedAt, '2026-01-01T00:00:00.000Z');
  } finally {
    await rm(dataFolder, { recursive: true, force: true });
  }
});
