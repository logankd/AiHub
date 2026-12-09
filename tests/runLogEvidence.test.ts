import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createTempStory } from './helpers/tempStory.ts';
import type { TempStory } from './helpers/tempStory.ts';

const ownStories: TempStory[] = [];
let logFolder: string;
let appendRunEvent: typeof import('../src/server/runLog.ts').appendRunEvent;
let logEvidence: typeof import('../src/server/runLog.ts').logEvidence;

before(async () => {
  logFolder = await mkdtemp(join(tmpdir(), 'aihub-evidence-log-'));
  process.env.AIHUB_LOG_DIR = logFolder;
  ({ appendRunEvent, logEvidence } = await import('../src/server/runLog.ts'));
});

after(async () => {
  delete process.env.AIHUB_LOG_DIR;
  await Promise.all(ownStories.map(ownStory => ownStory.cleanup()));
  await rm(logFolder, { recursive: true, force: true });
});

async function readJsonLines(path: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(path, 'utf8');
  return text
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

function serverLogPath(): string {
  return join(logFolder, `server-${new Date().toISOString().slice(0, 10)}.log`);
}

async function createOwnStory(): Promise<TempStory> {
  const ownStory = await createTempStory();
  ownStories.push(ownStory);
  return ownStory;
}

test('logEvidence_RunWithRunLine_AppendsOneRunLogLineOfTheKind', async () => {
  const ownStory = await createOwnStory();

  await logEvidence(ownStory.storyRef.folder, ownStory.storyRef.story, 'agent_record_saved_before_spawn', { agentId: 'sample-agent' }, { agentId: 'sample-agent', extra: 'server only' });

  const runLines = await readJsonLines(join(ownStory.storyRef.folder, 'runs', 'sample-run.jsonl'));
  assert.equal(runLines.length, 1);
  assert.equal(runLines[0].kind, 'agent_record_saved_before_spawn');
  assert.equal(runLines[0].agentId, 'sample-agent');
  assert.equal(runLines[0].extra, undefined);
});

test('logEvidence_StateWithoutRunLine_ResolvesAndWarnsOnce', async () => {
  const ownStory = await createOwnStory();
  await writeFile(join(ownStory.storyRef.folder, 'state.md'), 'Session: sample-session\n');

  await logEvidence(ownStory.storyRef.folder, ownStory.storyRef.story, 'agent_adoption_checked', { agentId: 'sample-agent' }, { agentId: 'sample-agent' });

  const serverLines = await readJsonLines(serverLogPath());
  assert.equal(serverLines.filter(line => line.event === 'run_log_evidence_failed' && line.storyFolder === ownStory.storyRef.folder).length, 1);
  assert.equal(existsSync(join(ownStory.storyRef.folder, 'runs', 'sample-run.jsonl')), false);
});

test('appendRunEvent_SixThousandCharacterText_AppendsValidJsonUnderFourKilobytes', async () => {
  const ownStory = await createOwnStory();
  await writeFile(join(ownStory.storyRef.folder, 'state.md'), 'Session: sample-session\nRun: long-run\n');

  await appendRunEvent(ownStory.storyRef.folder, {
    ts: new Date().toISOString(),
    runId: 'long-run',
    story: ownStory.storyRef.story,
    sessionId: 'sample-session',
    source: 'aihub',
    kind: 'agent_message',
    text: 'x'.repeat(6000),
  });

  const text = await readFile(join(ownStory.storyRef.folder, 'runs', 'long-run.jsonl'), 'utf8');
  assert.ok(Buffer.byteLength(text) < 4096);
  const event = JSON.parse(text.trim()) as Record<string, unknown>;
  assert.deepEqual(event.truncatedFields, ['text']);
});

test('appendRunEvent_ArrayOfFiveHundredIds_AppendsValidJsonUnderFourKilobytes', async () => {
  const ownStory = await createOwnStory();
  await writeFile(join(ownStory.storyRef.folder, 'state.md'), 'Session: sample-session\nRun: array-run\n');

  await appendRunEvent(ownStory.storyRef.folder, {
    ts: new Date().toISOString(),
    runId: 'array-run',
    story: ownStory.storyRef.story,
    sessionId: 'sample-session',
    source: 'aihub',
    kind: 'session_lost',
    runningAgentIds: Array.from({ length: 500 }, (_, index) => `sample-agent-${index}-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee`),
  });

  const text = await readFile(join(ownStory.storyRef.folder, 'runs', 'array-run.jsonl'), 'utf8');
  assert.ok(Buffer.byteLength(text) <= 4096);
  const event = JSON.parse(text.trim()) as Record<string, unknown>;
  assert.ok((event.truncatedFields as string[]).includes('runningAgentIds'));
  assert.equal(event.runningAgentIdsCount, 500);
});
