import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { createFileStore } from '../src/server/agentCommsFile.ts';
import { applyStoryRules, computeTarget, createRuleStore, sweepStoryRule } from '../src/server/storyRules.ts';
import type { RuleDeps, StoryRule } from '../src/server/storyRules.ts';
import { createTempStory } from './helpers/tempStory.ts';
import type { TempStory } from './helpers/tempStory.ts';

let tempStory: TempStory;
let store: ReturnType<typeof createFileStore>;
let deps: RuleDeps;
let runEventKinds: string[];

beforeEach(async () => {
  tempStory = await createTempStory();
  runEventKinds = [];
  store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1 });
  deps = {
    store,
    rules: createRuleStore({ dataFolder: tempStory.dataFolder, port: 1 }),
    logRunEvent: async (_storyRef, kind) => {
      runEventKinds.push(kind);
    },
  };
});

afterEach(async () => {
  await tempStory.cleanup();
});

function buildRule(overrides: Partial<StoryRule>): StoryRule {
  return { id: 'rule-aaaa1111', story: 'sample-story', requestKind: 'other', target: 'run the migration', decision: 'approve', reason: '', createdAt: '2026-12-21T10:00:00.000Z', sourceRequestId: 'source-request', ...overrides };
}

async function appendOtherRequest(what: string, target: string | undefined, text?: string) {
  const { item } = await store.appendItem(tempStory.storyRef, { kind: 'access_request', from: 'run-1', requestKind: 'other', text: text ?? `what: ${what}\nwhy: needed\nrisk: none`, target });
  return item;
}

test('applyStoryRules_ApproveRuleAtIntake_GrantsWithRuleIdInText', async () => {
  await deps.rules.save(buildRule({}));
  const item = await appendOtherRequest('run the migration', 'run the migration');

  const decision = await applyStoryRules(deps, tempStory.storyRef, item.id, 'intake');

  assert.deepEqual(decision, { ruleId: 'rule-aaaa1111', outcome: 'granted' });
  const [request] = await store.listRequests(tempStory.storyRef);
  assert.equal(request.status, 'granted');
  assert.match(request.answers[0].text, /approved by story rule rule-aaaa1111; AiHub already granted it, do not answer/);
  assert.match(request.answers[1].text, /granted by story rule rule-aaaa1111/);
  assert.ok(runEventKinds.includes('access_answer'));
});

test('applyStoryRules_RefuseRule_RefusesTheRequest', async () => {
  await deps.rules.save(buildRule({ decision: 'refuse' }));
  const item = await appendOtherRequest('run the migration', 'run the migration');

  const decision = await applyStoryRules(deps, tempStory.storyRef, item.id, 'intake');

  assert.deepEqual(decision, { ruleId: 'rule-aaaa1111', outcome: 'refused' });
  assert.equal((await store.listRequests(tempStory.storyRef))[0].status, 'refused');
});

test('applyStoryRules_RequestWithoutTarget_NeverMatches', async () => {
  await deps.rules.save(buildRule({}));
  const item = await appendOtherRequest('run the migration', undefined);

  const decision = await applyStoryRules(deps, tempStory.storyRef, item.id, 'intake');

  assert.equal(decision, undefined);
  assert.equal((await store.listRequests(tempStory.storyRef))[0].status, 'pending');
});

test('applyStoryRules_DifferentTarget_StaysPending', async () => {
  await deps.rules.save(buildRule({}));
  const item = await appendOtherRequest('drop the table', 'drop the table');

  const decision = await applyStoryRules(deps, tempStory.storyRef, item.id, 'intake');

  assert.equal(decision, undefined);
  assert.equal((await store.listRequests(tempStory.storyRef))[0].status, 'pending');
});

test('applyStoryRules_ReadFileAtIntake_StaysPendingThenApprovedAfterEscalation', async () => {
  const target = computeTarget('read-file', 'notes.md', tempStory.storyRef.folder);
  await deps.rules.save(buildRule({ requestKind: 'read-file', target }));
  const { item } = await store.appendItem(tempStory.storyRef, { kind: 'access_request', from: 'run-1', requestKind: 'read-file', text: 'what: notes.md\nwhy: needed\nrisk: none', target });

  const intakeDecision = await applyStoryRules(deps, tempStory.storyRef, item.id, 'intake');
  await store.decideRequest(tempStory.storyRef, { requestId: item.id, decider: 'orchestrator', outcome: 'escalated', text: 'please decide' });
  const escalationDecision = await applyStoryRules(deps, tempStory.storyRef, item.id, 'escalation');

  assert.equal(intakeDecision, undefined);
  assert.deepEqual(escalationDecision, { ruleId: 'rule-aaaa1111', outcome: 'approved' });
  const [request] = await store.listRequests(tempStory.storyRef);
  assert.equal(request.status, 'approved');
  assert.match(request.answers[1].text, /grant and stage it as usual/);
});

test('sweepStoryRule_TextNamesAnotherWhat_NotAutoDecided', async () => {
  const rule = buildRule({});
  await deps.rules.save(rule);
  const matching = await appendOtherRequest('run the migration', 'run the migration');
  const forged = await appendOtherRequest('run the migration', 'run the migration', 'what: something else\nwhy: w\nrisk: r');

  const autoDecidedIds = await sweepStoryRule(deps, tempStory.storyRef, rule);

  assert.deepEqual(autoDecidedIds, [matching.id]);
  const forgedRequest = (await store.listRequests(tempStory.storyRef)).find(request => request.requestId === forged.id);
  assert.equal(forgedRequest?.status, 'pending');
});

test('createRuleStore_BrokenJson_StartsEmptyAndRenamesTheFile', async () => {
  await mkdir(tempStory.dataFolder, { recursive: true });
  await writeFile(join(tempStory.dataFolder, 'story-rules-1.json'), '{ not json');

  const rules = createRuleStore({ dataFolder: tempStory.dataFolder, port: 1 });

  assert.deepEqual(await rules.list('sample-story'), []);
  assert.equal(await readFile(join(tempStory.dataFolder, 'story-rules-1.json.bad'), 'utf8'), '{ not json');
});

test('createRuleStore_SaveSameKey_ReplacesTheRuleAndKeepsOne', async () => {
  const rules = createRuleStore({ dataFolder: tempStory.dataFolder, port: 1 });
  await rules.save(buildRule({ id: 'rule-11111111' }));

  const { replacedRuleId } = await rules.save(buildRule({ id: 'rule-22222222', decision: 'refuse' }));

  assert.equal(replacedRuleId, 'rule-11111111');
  assert.deepEqual((await rules.list('sample-story')).map(rule => rule.id), ['rule-22222222']);
  const stored = JSON.parse(await readFile(join(tempStory.dataFolder, 'story-rules-1.json'), 'utf8')) as { rules: StoryRule[] };
  assert.equal(stored.rules.length, 1);
});

test('createRuleStore_RuleOfDoneStory_DroppedAtLoad', async () => {
  const first = createRuleStore({ dataFolder: tempStory.dataFolder, port: 1 });
  await first.save(buildRule({ story: 'done-story' }));

  const second = createRuleStore({ dataFolder: tempStory.dataFolder, port: 1, readDoneStoryIds: async () => new Set(['done-story']) });

  assert.deepEqual(await second.list('done-story'), []);
});
