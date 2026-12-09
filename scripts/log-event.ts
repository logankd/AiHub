import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eventKinds, logRunEvent } from '../src/server/runLog.ts';
import { isStoryId, listStories } from '../src/server/stories.ts';

const usage = 'Usage: node scripts/log-event.ts <story> <kind> "<text>" [detailsJson]   or   node scripts/log-event.ts <story> <kind> --text-file <path> [--details-file <path>]';
const textFileFlag = '--text-file';
const detailsFileFlag = '--details-file';

function takeFlagValue(argumentList: string[], flag: string): string | undefined {
  const flagIndex = argumentList.indexOf(flag);
  if (flagIndex === -1) {
    return undefined;
  }

  const value = argumentList[flagIndex + 1];
  if (value === undefined) {
    throw new Error(`${flag} needs a file path. ${usage}`);
  }

  argumentList.splice(flagIndex, 2);
  return value;
}

function readUtf8File(path: string): string {
  return readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
}

try {
  const argumentList = process.argv.slice(2);
  const textFile = takeFlagValue(argumentList, textFileFlag);
  const detailsFile = takeFlagValue(argumentList, detailsFileFlag);
  const [storyId, kind, positionalText, positionalDetails] = argumentList;
  if (storyId === undefined || kind === undefined) {
    throw new Error(usage);
  }

  if (textFile !== undefined && positionalText !== undefined) {
    throw new Error(`Give the text either positionally or with ${textFileFlag}, not both. ${usage}`);
  }

  if (detailsFile !== undefined && positionalDetails !== undefined) {
    throw new Error(`Give the details either positionally or with ${detailsFileFlag}, not both. ${usage}`);
  }

  const text = textFile === undefined ? positionalText : readUtf8File(textFile);
  if (text === undefined) {
    throw new Error(usage);
  }

  if (!isStoryId(storyId)) {
    throw new Error(`Story id "${storyId}" must match ^[a-z0-9][a-z0-9-]{0,63}$`);
  }

  if (!(eventKinds as readonly string[]).includes(kind)) {
    throw new Error(`Event kind "${kind}" must be one of ${eventKinds.join(', ')}`);
  }

  const story = (await listStories()).find(candidate => candidate.id === storyId);
  if (story === undefined) {
    throw new Error(`No story "${storyId}" with a Session: line in state.md under a configured story root`);
  }

  const detailsJson = detailsFile === undefined ? positionalDetails : readUtf8File(detailsFile);
  const details = detailsJson === undefined ? undefined : JSON.parse(detailsJson);
  const { runId, path } = await logRunEvent(join(story.root, story.id), story.id, 'orchestrator', kind, { text, details });
  console.log(JSON.stringify({ isLogged: true, runId, path }));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
