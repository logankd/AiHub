import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { prepareStory } from '../src/server/storyLaunch.ts';

const sampleSessionId = '0a1b2c3d-1111-2222-3333-444455556666';
const sampleNow = new Date('2026-01-02T03:04:05Z');
const rsStateScriptPath = join(homedir(), '.claude', 'skills', 'run-story', 'scripts', 'rs-state.ts');

let tempFolder: string;
let savedProfilesDir: string | undefined;

before(async () => {
  tempFolder = await mkdtemp(join(tmpdir(), 'aihub-story-launch-test-'));
  savedProfilesDir = process.env.RUN_STORY_PROFILES_DIR;
  process.env.RUN_STORY_PROFILES_DIR = join(tempFolder, 'profiles');
  await mkdir(join(tempFolder, 'profiles', 'sample-profile'), { recursive: true });
  await writeFile(join(tempFolder, 'profiles', 'sample-profile', 'profile.json'), '{}');
});

after(async () => {
  if (savedProfilesDir === undefined) {
    delete process.env.RUN_STORY_PROFILES_DIR;
  } else {
    process.env.RUN_STORY_PROFILES_DIR = savedProfilesDir;
  }

  await rm(tempFolder, { recursive: true, force: true });
});

async function makeRoot(name: string): Promise<string> {
  const storyRoot = join(tempFolder, name);
  await mkdir(storyRoot);
  return storyRoot;
}

test('prepareStory_ValidId_WritesStateRsStateAccepts', async (testContext) => {
  if (!existsSync(rsStateScriptPath)) {
    testContext.skip(`${rsStateScriptPath} is absent`);
    return;
  }

  const storyRoot = await makeRoot('valid-root');
  const result = prepareStory({ storyRoot, storyId: 'sample-story', now: sampleNow, sessionId: sampleSessionId });

  assert.equal(result.isPrepared, true);
  if (!result.isPrepared) {
    return;
  }

  assert.equal(result.prepared.runId, '20260102-030405-0a1b2c3d');
  assert.deepEqual(result.prepared.args, ['--session-id', sampleSessionId, '/run-story sample-story']);
  const validateResult = spawnSync(process.execPath, [rsStateScriptPath, result.prepared.storyFolder, 'validate'], { encoding: 'utf8' });
  assert.equal(validateResult.status, 0, validateResult.stdout + validateResult.stderr);
});

test('prepareStory_WithProfile_WritesProfileAfterMode', async () => {
  const storyRoot = await makeRoot('profile-root');
  const result = prepareStory({ storyRoot, storyId: 'sample-story', profile: 'sample-profile', now: sampleNow, sessionId: sampleSessionId });

  assert.equal(result.isPrepared, true);
  const lines = (await readFile(join(storyRoot, 'sample-story', 'state.md'), 'utf8')).split('\n');
  assert.equal(lines[2], 'Mode: generic');
  assert.equal(lines[3], 'Profile: sample-profile');
  assert.equal(lines[4], 'Phase: 1 intake');
});

test('prepareStory_InvalidId_WritesNothing', async () => {
  const storyRoot = await makeRoot('invalid-root');
  const result = prepareStory({ storyRoot, storyId: 'Bad Id', now: sampleNow, sessionId: sampleSessionId });

  assert.equal(result.isPrepared, false);
  assert.deepEqual(await readdir(storyRoot), []);
});

test('prepareStory_ExistingState_WritesNothing', async () => {
  const storyRoot = await makeRoot('existing-root');
  await mkdir(join(storyRoot, 'sample-story'));
  await writeFile(join(storyRoot, 'sample-story', 'state.md'), 'Session: earlier\n');
  const result = prepareStory({ storyRoot, storyId: 'sample-story', now: sampleNow, sessionId: sampleSessionId });

  assert.equal(result.isPrepared, false);
  assert.equal(await readFile(join(storyRoot, 'sample-story', 'state.md'), 'utf8'), 'Session: earlier\n');
});

test('prepareStory_JunctionStoryFolder_RefusedWritesNothing', async () => {
  const storyRoot = await makeRoot('junction-root');
  const outsideFolder = join(tempFolder, 'junction-outside');
  await mkdir(outsideFolder);
  await symlink(outsideFolder, join(storyRoot, 'sample-story'), 'junction');
  const result = prepareStory({ storyRoot, storyId: 'sample-story', now: sampleNow, sessionId: sampleSessionId });

  assert.equal(result.isPrepared, false);
  assert.deepEqual(await readdir(outsideFolder), []);
});

test('prepareStory_IssueOnlyFolder_WritesState', async () => {
  const storyRoot = await makeRoot('issue-only-root');
  await mkdir(join(storyRoot, 'sample-story'));
  await writeFile(join(storyRoot, 'sample-story', 'issue.md'), 'sample issue');
  const result = prepareStory({ storyRoot, storyId: 'sample-story', now: sampleNow, sessionId: sampleSessionId });

  assert.equal(result.isPrepared, true);
  assert.equal(await readFile(join(storyRoot, 'sample-story', 'issue.md'), 'utf8'), 'sample issue');
  assert.ok(existsSync(join(storyRoot, 'sample-story', 'state.md')));
});
