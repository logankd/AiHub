import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import type { ModelPrice } from '../src/server/config.ts';
import { readCost } from '../src/server/cost.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const execFileAsync = promisify(execFile);
const fixturePath = join(import.meta.dirname, 'fixtures', 'agy-transcript', 'transcript_full.jsonl');
const pricedModel = 'gemini-4-hydrogen-high';
const prices: Record<string, ModelPrice> = { [pricedModel]: { input: 1.5, output: 7.5, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0.075 } };

let tempLogFolder: TempLogFolder;
let workFolder: string;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-agy-cost-log-');
  workFolder = await mkdtemp(join(tmpdir(), 'aihub-agy-cost-'));
});

after(async () => {
  await tempLogFolder.restore();
  await rm(workFolder, { recursive: true, force: true });
});

test('readCost_AgyTranscriptWithCheckpoint_CountsCheckpointUnderLastModel', async () => {
  const transcriptPath = join(workFolder, 'with-checkpoint.jsonl');
  await copyFile(fixturePath, transcriptPath);

  const cost = await readCost(transcriptPath, 'agy', prices);

  assert.equal(cost.models.length, 1);
  assert.equal(cost.models[0].model, pricedModel);
  assert.deepEqual(cost.tokens, { input: 3300, output: 350, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 900 });
  assert.deepEqual(cost.unpricedModels, []);
  assert.ok(Math.abs((cost.costUsd ?? 0) - 0.0076425) < 1e-9);
});

test('readCost_AgyCheckpointBeforeAnyResponse_UnknownModelIsUnpriced', async () => {
  const transcriptPath = join(workFolder, 'checkpoint-first.jsonl');
  await writeFile(transcriptPath, '{"step_index":1,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE","input_tokens":300,"cache_read_tokens":400,"output_tokens":50}\n');

  const cost = await readCost(transcriptPath, 'agy', prices);

  assert.deepEqual(cost.unpricedModels, ['agy checkpoint (model unknown)']);
  assert.equal(cost.costUsd, undefined);
  assert.equal(cost.tokens.output, 50);
});

test('readCost_OneShotProcessThroughWorker_SettlesAndExits', async () => {
  const transcriptPath = join(workFolder, 'one-shot.jsonl');
  await copyFile(fixturePath, transcriptPath);
  const scriptPath = join(workFolder, 'one-shot.ts');
  const costModulePath = join(import.meta.dirname, '..', 'src', 'server', 'cost.ts');
  await writeFile(scriptPath, `import { readCost } from ${JSON.stringify(pathToFileURL(costModulePath).href)};\nconst cost = await readCost(${JSON.stringify(transcriptPath)}, 'agy', {});\nconsole.log('read ' + cost.tokens.input);\n`);

  const result = await execFileAsync(process.execPath, [scriptPath], { timeout: 20000, env: { ...process.env, AIHUB_LOG_DIR: tempLogFolder.path } });

  assert.match(result.stdout, /read 3300/);
});
