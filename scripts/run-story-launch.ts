import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readConfig } from '../src/server/config.ts';
import { prepareStory, requestLaunch } from '../src/server/storyLaunch.ts';

const usage = 'Usage: node scripts/run-story-launch.ts <story-id> [--project <name>] [--batch <coordinator story folder>]';
const argumentList = process.argv.slice(2);
let profile: string | undefined;
const projectIndex = argumentList.indexOf('--project');
if (projectIndex !== -1) {
  profile = argumentList[projectIndex + 1];
  argumentList.splice(projectIndex, 2);
}

let batchFolder: string | undefined;
const batchIndex = argumentList.indexOf('--batch');
if (batchIndex !== -1) {
  batchFolder = argumentList[batchIndex + 1];
  argumentList.splice(batchIndex, 2);
}

if (argumentList.length !== 1 || profile === '' || (projectIndex !== -1 && profile === undefined) || batchFolder === '' || (batchIndex !== -1 && batchFolder === undefined)) {
  console.error(usage);
  process.exit(2);
}

const storyId = argumentList[0];
const { config, isInvalid } = await readConfig();
if (isInvalid) {
  console.error('aihub.config.json is invalid; fix it or pass AIHUB_CONFIG');
  process.exit(2);
}

const port = Number(process.env.AIHUB_PORT ?? 4317);
const sessionId = randomUUID();
const prepareResult = prepareStory({ storyRoot: config.storyRoots[0], storyId, profile, now: new Date(), sessionId, isStartAtPlanWhenSpecPresent: batchFolder !== undefined });
if (!prepareResult.isPrepared) {
  console.error(prepareResult.message);
  process.exit(prepareResult.reason === 'exists' ? 3 : 2);
}

const { prepared } = prepareResult;
if (batchFolder !== undefined) {
  const sessionsPath = join(batchFolder, 'sessions.md');
  if (!existsSync(sessionsPath)) {
    console.error(`--batch: ${sessionsPath} does not exist, so no sessions.md row was added; the story was prepared and is still launched.`);
  } else {
    const sessionsText = readFileSync(sessionsPath, 'utf8');
    const updatedAt = new Date().toISOString().slice(0, 16) + 'Z';
    const startPhase = existsSync(join(prepared.storyFolder, 'spec.md')) && existsSync(join(prepared.storyFolder, 'decisions.md')) ? '3 plan' : '1 intake';
    const row = `| ${storyId} | - | ${sessionId} | - | ${startPhase} (launched) | - | ${updatedAt} |`;
    const separator = sessionsText.endsWith(String.fromCharCode(10)) ? '' : String.fromCharCode(10);
    appendFileSync(sessionsPath, `${separator}${row}${String.fromCharCode(10)}`);
    console.error(`--batch: appended to ${sessionsPath}: ${row}`);
  }
}

const launchResult = await requestLaunch(prepared, { port });
if (!launchResult.isLaunched) {
  const keptFolderText = `The story folder ${prepared.storyFolder} is kept; open a chat in ${prepared.cwd} and run /run-story ${storyId}.`;
  if (launchResult.reason === 'refused') {
    console.error(`AiHub refused the launch: ${launchResult.message}. ${keptFolderText}`);
  } else {
    console.error(`AiHub is not reachable on port ${port}. ${keptFolderText} (${launchResult.message})`);
  }

  process.exit(7);
}

console.log(JSON.stringify({ story: storyId, storyFolder: prepared.storyFolder, sessionId, runId: prepared.runId, pid: launchResult.pid }));
