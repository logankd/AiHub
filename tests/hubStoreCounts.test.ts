import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { notesSource, openHubStore } from '../src/server/hubStore.ts';
import type { HubItemInput } from '../src/server/hubStore.ts';

let tempFolder: string;

before(async () => {
  tempFolder = await mkdtemp(join(tmpdir(), 'aihub-hub-store-counts-test-'));
});

after(async () => {
  await rm(tempFolder, { recursive: true, force: true });
});

function buildItem(overrides: Partial<HubItemInput>): HubItemInput {
  return {
    source: 'gmail:d2d',
    externalId: 'mail-1',
    title: 'Sample mail',
    time: '2026-12-21T08:00:00.000Z',
    kind: 'ask',
    fetchedAt: '2026-12-21T08:05:00.000Z',
    ...overrides,
  };
}

function openStore(name: string) {
  return openHubStore(join(tempFolder, `${name}.sqlite`), { isPidAlive: () => true });
}

test('countNewItems_InboxSourceWithNoiseAndDone_CountsOnlyNewNonNoise', () => {
  const store = openStore('count-new-items');
  store.upsertItems([
    buildItem({ externalId: 'mail-ask', kind: 'ask' }),
    buildItem({ externalId: 'mail-noise', kind: 'noise' }),
    buildItem({ externalId: 'mail-overridden', kind: 'fyi' }),
    buildItem({ externalId: 'mail-done', kind: 'ask' }),
    buildItem({ source: 'slack:d2d', externalId: 'slack-1', kind: 'ask' }),
    buildItem({ source: 'calendar', externalId: 'event-1', kind: 'event' }),
  ]);
  store.patchItem('gmail:d2d', 'mail-overridden', { kindOverride: 'noise' });
  store.patchItem('gmail:d2d', 'mail-done', { state: 'done' });

  const inboxCount = store.countNewItems('gmail:d2d', 'noise');
  const slackCount = store.countNewItems('slack:d2d');
  store.close();

  assert.equal(inboxCount, 1);
  assert.equal(slackCount, 1);
});

test('countItemsSince_OneOlderOneNewerNote_CountsOne', () => {
  const store = openStore('count-items-since');
  store.upsertItems([
    buildItem({ source: notesSource, externalId: 'note-old', kind: 'notes', fetchedAt: '2026-12-20T08:00:00.000Z' }),
    buildItem({ source: notesSource, externalId: 'note-new', kind: 'notes', fetchedAt: '2026-12-21T09:00:00.000Z' }),
  ]);

  const count = store.countItemsSince(notesSource, '2026-12-21T00:00:00.000Z');
  store.close();

  assert.equal(count, 1);
});

test('countTasksSince_OneOlderOneNewer_CountsOne', () => {
  const store = openStore('count-tasks-since');
  store.insertManualTask({ text: 'Older task', due: null, now: new Date('2026-12-20T08:00:00.000Z') });
  store.insertManualTask({ text: 'Newer task', due: null, now: new Date('2026-12-21T09:00:00.000Z') });

  const count = store.countTasksSince('2026-12-21T00:00:00.000Z');
  store.close();

  assert.equal(count, 1);
});
