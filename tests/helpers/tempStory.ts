import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StoryRef } from '../../src/server/agentComms.ts';

export interface TempStory {
  storyRef: StoryRef;
  dataFolder: string;
  cleanup: () => Promise<void>;
}

export async function createTempStory(): Promise<TempStory> {
  const rootFolder = await mkdtemp(join(tmpdir(), 'aihub-comms-'));
  const storyFolder = join(rootFolder, 'sample-story');
  const dataFolder = join(rootFolder, 'data');
  await mkdir(storyFolder);
  await writeFile(join(storyFolder, 'state.md'), 'Session: sample-session\nRun: sample-run\n');
  return {
    storyRef: { story: 'sample-story', folder: storyFolder },
    dataFolder,
    cleanup: () => rm(rootFolder, { recursive: true, force: true }),
  };
}
