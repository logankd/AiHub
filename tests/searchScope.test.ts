import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import { defaultHubSettings } from '../src/server/config.ts';
import { openHubStore } from '../src/server/hubStore.ts';
import type { HubStore } from '../src/server/hubStore.ts';
import { registerSearchRoutes } from '../src/server/searchRoutes.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

interface SearchBody {
  query?: string;
  scope?: string;
  error?: string;
  groups?: { results: { kind: string; ref: string }[] }[];
}

let tempLogFolder: TempLogFolder;
let store: HubStore;
let server: Server;
let baseUrl: string;

async function getSearch(queryString: string): Promise<{ status: number; body: SearchBody }> {
  const response = await fetch(`${baseUrl}/api/hub/search?${queryString}`);
  return { status: response.status, body: (await response.json()) as SearchBody };
}

function readRefs(body: SearchBody): string[] {
  return (body.groups ?? []).flatMap(group => group.results.map(result => result.ref));
}

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-search-scope-test-');
  const storyRoot = join(tempLogFolder.path, 'stories');
  await mkdir(join(storyRoot, 'scope-story'), { recursive: true });
  await writeFile(join(storyRoot, 'scope-story', 'spec.md'), 'The wombat spec\n');
  store = openHubStore(join(tempLogFolder.path, 'scope.sqlite'), { isPidAlive: () => true });
  store.upsertItems([
    { source: 'gmail:main', externalId: 'mail-1', title: 'Wombat mail', kind: 'ask', time: '2026-12-10T08:00:00.000Z', fetchedAt: '2026-12-10T08:05:00.000Z' },
    { source: 'slack:T1', externalId: 'slack-1', title: 'Wombat slack', kind: 'ask', time: '2026-12-10T08:00:00.000Z', fetchedAt: '2026-12-10T08:05:00.000Z' },
  ]);
  const app = express();
  registerSearchRoutes(
    app,
    { now: () => new Date('2026-12-14T09:00:00.000Z'), storeHolder: { store }, hubRefresh: undefined, readSettings: async () => defaultHubSettings },
    async () => [storyRoot],
  );
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.close();
  store.close();
  await tempLogFolder.restore();
});

test('getSearch_ScopeMail_ReturnsOnlyMailHit', async () => {
  const { status, body } = await getSearch('q=wombat&scope=mail');

  assert.equal(status, 200);
  assert.equal(body.scope, 'mail');
  assert.deepEqual(readRefs(body), ['gmail:main/mail-1']);
});

test('getSearch_ScopeStories_ReturnsOnlyStoryFile', async () => {
  const { status, body } = await getSearch('q=wombat&scope=stories');

  assert.equal(status, 200);
  assert.deepEqual(readRefs(body), ['scope-story/spec.md']);
});

test('getSearch_ScopeBogus_Returns400NamingAllowedValues', async () => {
  const { status, body } = await getSearch('q=wombat&scope=bogus');

  assert.equal(status, 400);
  assert.match(body.error ?? '', /mail, slack, stories/);
});

test('getSearch_NoScope_ReturnsAllThreeHits', async () => {
  const { status, body } = await getSearch('q=wombat');

  assert.equal(status, 200);
  assert.equal(body.scope, undefined);
  assert.deepEqual(readRefs(body).sort(), ['gmail:main/mail-1', 'scope-story/spec.md', 'slack:T1/slack-1']);
});

test('getSearch_ScopedQueryOver200Chars_Returns400', async () => {
  const { status } = await getSearch(`q=${'a'.repeat(201)}&scope=mail`);

  assert.equal(status, 400);
});
