import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { findSessionTranscript } from '../src/server/sessionTranscript.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const agyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const claudeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const missingId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

let tempLogFolder: TempLogFolder;
let workFolder: string;
let agyPath: string;
let claudePath: string;

function buildDeps() {
  return {
    agyTranscriptPath: (conversationId: string) => join(workFolder, 'brain', conversationId, 'transcript_full.jsonl'),
    findClaudeTranscriptPath: async (sessionId: string) => (sessionId === claudeId ? claudePath : undefined),
  };
}

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-session-transcript-log-');
  workFolder = await mkdtemp(join(tmpdir(), 'aihub-session-transcript-'));
  agyPath = join(workFolder, 'brain', agyId, 'transcript_full.jsonl');
  claudePath = join(workFolder, 'claude', `${claudeId}.jsonl`);
  await mkdir(join(workFolder, 'brain', agyId), { recursive: true });
  await mkdir(join(workFolder, 'claude'), { recursive: true });
  await writeFile(agyPath, '');
  await writeFile(claudePath, '');
});

after(async () => {
  await tempLogFolder.restore();
  await rm(workFolder, { recursive: true, force: true });
});

test('findSessionTranscript_AgyTranscriptOnDisk_ReturnsAgyFormat', async () => {
  const transcript = await findSessionTranscript(agyId, buildDeps());

  assert.deepEqual(transcript, { transcriptPath: agyPath, format: 'agy', tool: 'agy' });
});

test('findSessionTranscript_ClaudeTranscriptOnly_ReturnsClaudeFormat', async () => {
  const transcript = await findSessionTranscript(claudeId, buildDeps());

  assert.deepEqual(transcript, { transcriptPath: claudePath, format: 'claude', tool: 'claude' });
});

test('findSessionTranscript_NoTranscript_ReturnsUndefined', async () => {
  assert.equal(await findSessionTranscript(missingId, buildDeps()), undefined);
});

test('findSessionTranscript_NotUuid_ReturnsUndefined', async () => {
  assert.equal(await findSessionTranscript('not-a-session-id', buildDeps()), undefined);
});
