import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import express from 'express';
import { defaultHubSettings } from '../src/server/config.ts';
import { registerHubRoutes } from '../src/server/hubRoutes.ts';
import { openHubStore } from '../src/server/hubStore.ts';
import type { HubStore, RuleLinkInput } from '../src/server/hubStore.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const gmailSource = 'gmail:d2d';
const fetchedAt = '2026-12-14T08:00:00.000Z';

let tempLogFolder: TempLogFolder;
let store: HubStore;
let server: Server;
let baseUrl: string;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-hub-links-test-');
  store = openHubStore(join(tempLogFolder.path, 'links.sqlite'), { isPidAlive: () => true });
  const app = express();
  app.use(express.json());
  registerHubRoutes(app, { storeHolder: { store }, hubRefresh: undefined, readSettings: async () => defaultHubSettings });
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.close();
  store.close();
  await tempLogFolder.restore();
});

function seedThread(externalId: string): void {
  store.upsertItems([{ source: gmailSource, externalId, title: `Sample subject ${externalId}`, sender: 'sender@example.com', time: fetchedAt, kind: 'ask', fetchedAt }]);
}

function buildRuleLink(externalId: string, targetId: string): RuleLinkInput {
  return { source: gmailSource, externalId, targetKind: 'story', targetId, rule: 'storyId' };
}

function suggestLink(externalId: string, targetId: string): void {
  store.applySummaries({
    source: gmailSource,
    cutoff: '2026-01-01T00:00:00.000Z',
    now: fetchedAt,
    summaries: [{ externalId, kind: 'ask', summary: 'Sample summary', asks: [], links: [{ targetKind: 'story', targetId }] }],
  });
}

function buildKey(externalId: string, targetId: string) {
  return { source: gmailSource, externalId, targetKind: 'story', targetId };
}

function patchLinkRoute(body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/api/hub/links`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

test('upsertItems_RuleLinkOnSuggestedRow_UpgradesToConfirmed', () => {
  seedThread('upgrade-thread');
  suggestLink('upgrade-thread', 'sample-upgrade-story');

  store.upsertItems([], undefined, undefined, { links: [buildRuleLink('upgrade-thread', 'sample-upgrade-story')] });

  const link = store.listLinks(gmailSource, 'upgrade-thread')[0];
  assert.deepEqual({ status: link.status, origin: link.origin, rule: link.rule }, { status: 'confirmed', origin: 'rule', rule: 'storyId' });
});

test('upsertItems_RuleLinkOnRejectedRow_KeepsRejection', () => {
  seedThread('rejected-thread');
  suggestLink('rejected-thread', 'sample-rejected-story');
  store.patchLink(buildKey('rejected-thread', 'sample-rejected-story'), 'rejected');

  store.upsertItems([], undefined, undefined, { links: [buildRuleLink('rejected-thread', 'sample-rejected-story')] });

  assert.equal(store.listLinks(gmailSource, 'rejected-thread')[0].status, 'rejected');
});

test('patchLink_SuggestedToConfirmed_ReturnsConfirmedRow', () => {
  seedThread('patch-thread');
  suggestLink('patch-thread', 'sample-patch-story');

  const link = store.patchLink(buildKey('patch-thread', 'sample-patch-story'), 'confirmed');

  assert.equal(typeof link === 'object' ? link.status : link, 'confirmed');
});

test('patchLink_RejectedToConfirmed_ReturnsRefused', () => {
  seedThread('refused-thread');
  suggestLink('refused-thread', 'sample-refused-story');
  const key = buildKey('refused-thread', 'sample-refused-story');
  store.patchLink(key, 'rejected');

  assert.equal(store.patchLink(key, 'confirmed'), 'refused');
});

test('applySummaries_RejectedSuggestion_IsNotInsertedAgain', () => {
  seedThread('again-thread');
  suggestLink('again-thread', 'sample-again-story');
  store.patchLink(buildKey('again-thread', 'sample-again-story'), 'rejected');
  const database = new DatabaseSync(join(tempLogFolder.path, 'links.sqlite'));
  database.prepare('UPDATE items SET summary = NULL WHERE external_id = ?').run('again-thread');
  database.close();
  store.applySummaries({
    source: gmailSource,
    cutoff: '2026-01-01T00:00:00.000Z',
    now: fetchedAt,
    summaries: [{ externalId: 'again-thread', kind: 'ask', summary: 'Second summary', asks: [], links: [{ targetKind: 'story', targetId: 'sample-again-story' }] }],
  });

  assert.equal(store.readItem(gmailSource, 'again-thread')?.summary, 'Second summary');
  assert.deepEqual(store.listLinks(gmailSource, 'again-thread').map(link => link.status), ['rejected']);
});

test('patchRoute_SuggestedLink_ReturnsConfirmedRow', async () => {
  seedThread('route-thread');
  suggestLink('route-thread', 'sample-route-story');

  const response = await patchLinkRoute({ ...buildKey('route-thread', 'sample-route-story'), status: 'confirmed' });
  const link = (await response.json()) as { status: string };

  assert.equal(response.status, 200);
  assert.equal(link.status, 'confirmed');
});

test('patchRoute_UnknownLink_Returns404', async () => {
  const response = await patchLinkRoute({ ...buildKey('missing-thread', 'sample-missing-story'), status: 'confirmed' });
  assert.equal(response.status, 404);
});

test('patchRoute_RejectedLinkToConfirmed_Returns409', async () => {
  seedThread('route-refused-thread');
  suggestLink('route-refused-thread', 'sample-route-refused-story');
  const key = buildKey('route-refused-thread', 'sample-route-refused-story');
  await patchLinkRoute({ ...key, status: 'rejected' });

  const response = await patchLinkRoute({ ...key, status: 'confirmed' });

  assert.equal(response.status, 409);
});

test('patchRoute_BadStatus_Returns400', async () => {
  const response = await patchLinkRoute({ ...buildKey('any-thread', 'sample-story'), status: 'suggested' });
  assert.equal(response.status, 400);
});

test('getLinkCounts_ConfirmedStoryLinks_ReturnsCountPerStory', async () => {
  seedThread('count-thread-1');
  seedThread('count-thread-2');
  store.upsertItems([], undefined, undefined, { links: [buildRuleLink('count-thread-1', 'sample-count-story'), buildRuleLink('count-thread-2', 'sample-count-story')] });

  const response = await fetch(`${baseUrl}/api/hub/links/counts`);
  const body = (await response.json()) as { storyLinks: { storyId: string; count: number }[] };

  assert.deepEqual(body.storyLinks.find(entry => entry.storyId === 'sample-count-story'), { storyId: 'sample-count-story', count: 2 });
});

test('getStoryLinks_StoryWithLinks_ReturnsConfirmedAndSuggested', async () => {
  seedThread('story-thread-1');
  seedThread('story-thread-2');
  store.upsertItems([], undefined, undefined, { links: [buildRuleLink('story-thread-1', 'sample-listed-story')] });
  suggestLink('story-thread-2', 'sample-listed-story');

  const response = await fetch(`${baseUrl}/api/hub/links/story/sample-listed-story`);
  const body = (await response.json()) as { confirmed: { externalId: string; title: string }[]; suggested: { externalId: string }[] };

  assert.deepEqual(body.confirmed.map(link => link.externalId), ['story-thread-1']);
  assert.equal(body.confirmed[0].title, 'Sample subject story-thread-1');
  assert.deepEqual(body.suggested.map(link => link.externalId), ['story-thread-2']);
});

test('getStoryLinks_InvalidStoryId_Returns400', async () => {
  const response = await fetch(`${baseUrl}/api/hub/links/story/Not%20A%20Story`);
  assert.equal(response.status, 400);
});
