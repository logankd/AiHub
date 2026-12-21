import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import { defaultHubSettings } from '../src/server/config.ts';
import { openHubStore } from '../src/server/hubStore.ts';
import type { HubItemInput, HubStore } from '../src/server/hubStore.ts';
import { createSearchHandler, groupHits, registerSearchRoutes } from '../src/server/searchRoutes.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

interface SearchBody {
  query: string;
  groups: { group: string; profile: string | null; results: { kind: string; ref: string; link: string }[] }[];
}

const maximumMillisecondsForBigIndex = 100;
const bigItemCount = 20000;

let tempLogFolder: TempLogFolder;
let storyRoot: string;
let store: HubStore;
let bigStore: HubStore;
let server: Server;
let bigServer: Server;
let baseUrl: string;
let bigBaseUrl: string;

async function startServer(targetStore: HubStore): Promise<{ server: Server; baseUrl: string }> {
  const app = express();
  registerSearchRoutes(
    app,
    { now: () => new Date('2026-12-14T09:00:00.000Z'), storeHolder: { store: targetStore }, hubRefresh: undefined, readSettings: async () => defaultHubSettings },
    async () => [storyRoot],
  );
  const listeningServer = app.listen(0, '127.0.0.1');
  await new Promise(resolve => listeningServer.once('listening', resolve));
  return { server: listeningServer, baseUrl: `http://127.0.0.1:${(listeningServer.address() as AddressInfo).port}` };
}

function buildItem(overrides: Partial<HubItemInput>): HubItemInput {
  return {
    source: 'slack:T1',
    externalId: 'message-1',
    title: 'Sample title',
    kind: 'ask',
    time: '2026-12-10T08:00:00.000Z',
    fetchedAt: '2026-12-10T08:05:00.000Z',
    ...overrides,
  };
}

async function writeStoryFile(storyId: string, fileName: string, text: string): Promise<void> {
  await mkdir(join(storyRoot, storyId), { recursive: true });
  await writeFile(join(storyRoot, storyId, fileName), text);
}

async function getSearch(address: string, queryText: string): Promise<{ status: number; body: SearchBody }> {
  const response = await fetch(`${address}/api/hub/search?q=${encodeURIComponent(queryText)}`);
  return { status: response.status, body: (await response.json()) as SearchBody };
}

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-search-routes-test-');
  storyRoot = join(tempLogFolder.path, 'stories');
  await mkdir(storyRoot, { recursive: true });
  store = openHubStore(join(tempLogFolder.path, 'search.sqlite'), { isPidAlive: () => true });
  bigStore = openHubStore(join(tempLogFolder.path, 'big.sqlite'), { isPidAlive: () => true });
  ({ server, baseUrl } = await startServer(store));
  ({ server: bigServer, baseUrl: bigBaseUrl } = await startServer(bigStore));
});

after(async () => {
  server.close();
  bigServer.close();
  store.close();
  bigStore.close();
  await tempLogFolder.restore();
});

test('getSearch_ItemsNotesAndStoryFiles_GroupedBySourceThenProfile', async () => {
  store.upsertItems([
    buildItem({ externalId: 'group-item-1', title: 'Quokka item', text: 'quokka in a message', url: 'https://chat.example.test/quokka' }),
    buildItem({ source: 'gmail:main', externalId: 'group-item-2', title: 'Quokka mail', text: 'quokka in a mail' }),
    buildItem({ source: 'notes', externalId: 'group-note-1', title: 'Quokka note', kind: 'meeting', details: { summary: 'quokka notes' } }),
  ]);
  await writeStoryFile('group-story-a', 'state.md', 'Profile: beta\n');
  await writeStoryFile('group-story-a', 'spec.md', 'quokka spec');
  await writeStoryFile('group-story-b', 'state.md', 'Profile: alpha\n');
  await writeStoryFile('group-story-b', 'findings.md', 'quokka findings');
  await writeStoryFile('group-story-c', 'spec.md', 'quokka without profile');

  const { status, body } = await getSearch(baseUrl, 'quokka');

  assert.equal(status, 200);
  assert.deepEqual(body.groups.map(group => [group.group, group.profile]), [
    ['Hub items', null],
    ['Meeting notes', null],
    ['Story files', 'alpha'],
    ['Story files', 'beta'],
    ['Story files', null],
  ]);
  const itemLinks = body.groups[0].results.map(result => result.link).sort();
  assert.deepEqual(itemLinks, ['#/inbox', 'https://chat.example.test/quokka']);
  assert.equal(body.groups[1].results[0].link, '#/meetings');
  assert.equal(body.groups[2].results[0].link, '#/stories?story=group-story-b');
  assert.equal(body.groups[3].results[0].link, '#/stories?story=group-story-a');
  assert.equal(body.groups[4].results[0].link, '#/stories?story=group-story-c');
  assert.equal('fileLink' in body.groups[2].results[0], false);
});

test('groupHits_NoHits_ReturnsNoGroups', () => {
  assert.deepEqual(groupHits([]), []);
});

test('getSearch_EmptyQuery_ReturnsNoGroups', async () => {
  const { status, body } = await getSearch(baseUrl, '   ');

  assert.equal(status, 200);
  assert.deepEqual(body, { query: '', groups: [] });
});

test('getSearch_MalformedQuery_NeverReturns500', async () => {
  for (const queryText of ['foo"', 'AND', 'a:b', '*', '-x']) {
    const { status } = await getSearch(baseUrl, queryText);

    assert.ok(status < 500, `query ${queryText} gave ${status}`);
  }
});

test('getSearch_QueryOver200Chars_Returns400', async () => {
  const { status } = await getSearch(baseUrl, 'a'.repeat(201));

  assert.equal(status, 400);
});

test('getSearch_StoryFileEdited_FoundWithoutRestart', async () => {
  await writeStoryFile('edit-story', 'spec.md', 'first text');

  assert.equal((await getSearch(baseUrl, 'zebrafinch')).body.groups.length, 0);

  await writeStoryFile('edit-story', 'spec.md', 'now the zebrafinch appears');

  const afterEdit = await getSearch(baseUrl, 'zebrafinch');
  assert.deepEqual(afterEdit.body.groups.map(group => group.results.map(result => result.ref)), [['edit-story/spec.md']]);

  await rm(join(storyRoot, 'edit-story', 'spec.md'));

  assert.equal((await getSearch(baseUrl, 'zebrafinch')).body.groups.length, 0);
});

test('getSearch_TwentyThousandItems_AnswersUnder100Ms', async () => {
  const items: HubItemInput[] = [];
  for (let itemIndex = 0; itemIndex < bigItemCount; itemIndex += 1) {
    const needle = itemIndex % 100 === 0 ? 'needle' : `filler${itemIndex % 977}`;
    items.push(buildItem({ externalId: `big-${itemIndex}`, title: `Title ${itemIndex}`, text: `common words ${needle} ${itemIndex}` }));
  }

  bigStore.upsertItems(items);
  const firstResponse = await getSearch(bigBaseUrl, 'needle');
  assert.equal(firstResponse.status, 200);

  const startedAt = performance.now();
  const secondResponse = await getSearch(bigBaseUrl, 'needle');
  const elapsedMilliseconds = performance.now() - startedAt;

  assert.equal(secondResponse.body.groups[0].results.length, 30);
  assert.ok(elapsedMilliseconds < maximumMillisecondsForBigIndex, `search took ${elapsedMilliseconds} ms`);
});

test('createSearchHandler_Query_ReturnsSameBodyAsDeskRoute', async () => {
  store.upsertItems([buildItem({ externalId: 'handler-item-1', title: 'Pangolin item', text: 'pangolin in a message' })]);
  const handlerApp = express();
  handlerApp.get('/api/hub/search', createSearchHandler(
    { now: () => new Date('2026-12-14T09:00:00.000Z'), storeHolder: { store }, hubRefresh: undefined, readSettings: async () => defaultHubSettings },
    async () => [storyRoot],
  ));
  const handlerServer = handlerApp.listen(0, '127.0.0.1');
  await new Promise(resolve => handlerServer.once('listening', resolve));
  const handlerBaseUrl = `http://127.0.0.1:${(handlerServer.address() as AddressInfo).port}`;

  const fromHandler = await getSearch(handlerBaseUrl, 'pangolin');
  const fromDesk = await getSearch(baseUrl, 'pangolin');
  handlerServer.close();

  assert.equal(fromHandler.status, 200);
  assert.ok(fromHandler.body.groups.length > 0);
  assert.deepEqual(fromHandler.body, fromDesk.body);
});
