import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ToolName } from './sources/sessionSource.ts';
import { isStoryId } from './stories.ts';

const invalidIdReason = 'invalid-id';
const invalidProfileReason = 'invalid-profile';

interface PreparedStory {
  storyFolder: string;
  statePath: string;
  sessionId: string;
  runId: string;
  cwd: string;
  args: string[];
}

type PrepareResult =
  | { isPrepared: true; prepared: PreparedStory }
  | { isPrepared: false; reason: typeof invalidIdReason | typeof invalidProfileReason | 'no-root' | 'exists'; message: string };

type LaunchResult =
  | { isLaunched: true; pid: number }
  | { isLaunched: false; reason: 'down' | 'refused'; message: string };

const profileNamePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const launchTimeoutMilliseconds = 15000;

export function invalidStoryIdMessage(storyId: string): string {
  return `"${storyId}" is not a valid story id (lowercase letters, digits and dashes, at most 64 characters)`;
}

export function buildRunId(now: Date, sessionId: string): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${stamp}-${sessionId.slice(0, 8)}`;
}

export function buildStateText(options: { sessionId: string; runId: string; profile?: string; mode?: string; phase?: string }): string {
  const lines = [
    `Session: ${options.sessionId}`,
    `Run: ${options.runId}`,
    `Mode: ${options.mode ?? 'generic'}`,
  ];
  if (options.profile !== undefined) {
    lines.push(`Profile: ${options.profile}`);
  }

  lines.push(
    `Phase: ${options.phase ?? '1 intake'}`,
    'Slice: -',
    'Gate: -',
    'Done: -',
    'Skipped: -',
    'Next: intake; folder and state.md written by run-story-launch',
    'Overrides: -',
    'Repos: -',
    'Open questions:',
    '- -',
  );
  return `${lines.join('\n')}\n`;
}

export function detectMode(repoRoot: string): 'mcg' | 'generic' {
  const isMcgRepo = existsSync(join(repoRoot, 'Mcg.Api'));
  const isStoryConfigPresent = existsSync(join(homedir(), '.claude', 'skills', 'story-config'));
  return isMcgRepo && isStoryConfigPresent ? 'mcg' : 'generic';
}

export function prepareStory(options: {
  storyRoot: string;
  storyId: string;
  profile?: string;
  now: Date;
  sessionId: string;
  isStartAtPlanWhenSpecPresent?: boolean;
  tool?: ToolName;
}): PrepareResult {
  if (!isStoryId(options.storyId)) {
    return { isPrepared: false, reason: invalidIdReason, message: invalidStoryIdMessage(options.storyId) };
  }

  if (options.profile !== undefined) {
    const geminiProfiles = join(homedir(), '.gemini', 'config', 'profiles');
    const claudeProfiles = join(homedir(), '.claude', 'profiles');
    const profilesFolder = process.env.RUN_STORY_PROFILES_DIR ?? (existsSync(join(geminiProfiles, options.profile, 'profile.json')) ? geminiProfiles : claudeProfiles);
    if (!profileNamePattern.test(options.profile) || !existsSync(join(profilesFolder, options.profile, 'profile.json'))) {
      return { isPrepared: false, reason: invalidProfileReason, message: `profile "${options.profile}" has no profile.json under ${profilesFolder}` };
    }
  }

  if (!existsSync(options.storyRoot)) {
    return { isPrepared: false, reason: 'no-root', message: `story root ${options.storyRoot} does not exist` };
  }

  const storyFolder = join(options.storyRoot, options.storyId);
  if (existsSync(storyFolder) && realpathSync(storyFolder) !== join(realpathSync(options.storyRoot), options.storyId)) {
    return { isPrepared: false, reason: invalidIdReason, message: `${storyFolder} resolves outside the story root` };
  }

  const statePath = join(storyFolder, 'state.md');
  const existsMessage = `${statePath} already exists`;
  if (existsSync(statePath)) {
    return { isPrepared: false, reason: 'exists', message: existsMessage };
  }

  const runId = buildRunId(options.now, options.sessionId);
  const isPlanReady = options.isStartAtPlanWhenSpecPresent === true && existsSync(join(storyFolder, 'spec.md')) && existsSync(join(storyFolder, 'decisions.md'));
  const phase = isPlanReady ? '3 plan' : undefined;
  const mode = detectMode(dirname(options.storyRoot));
  mkdirSync(storyFolder, { recursive: true });
  try {
    writeFileSync(statePath, buildStateText({ sessionId: options.sessionId, runId, profile: options.profile, mode, phase }), { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return { isPrepared: false, reason: 'exists', message: existsMessage };
    }

    throw error;
  }

  const launchArgs = options.tool === 'agy' ? ['-i', `/run-story ${options.storyId}`] : ['--session-id', options.sessionId, `/run-story ${options.storyId}`];
  return {
    isPrepared: true,
    prepared: {
      storyFolder,
      statePath,
      sessionId: options.sessionId,
      runId,
      cwd: dirname(options.storyRoot),
      args: launchArgs,
    },
  };
}

export async function requestLaunch(prepared: PreparedStory, options: { port: number; tool?: ToolName }): Promise<LaunchResult> {
  let response: Response;
  let responseText: string;
  try {
    response = await fetch(`http://127.0.0.1:${options.port}/api/launch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: options.tool ?? 'claude', cwd: prepared.cwd, args: prepared.args }),
      signal: AbortSignal.timeout(launchTimeoutMilliseconds),
    });
    responseText = await response.text();
  } catch (error) {
    return { isLaunched: false, reason: 'down', message: String(error) };
  }

  let body: { pid?: number; error?: string };
  try {
    body = JSON.parse(responseText) as { pid?: number; error?: string };
  } catch {
    return { isLaunched: false, reason: 'refused', message: `HTTP ${response.status} with a non-JSON body: ${responseText.slice(0, 200)}` };
  }

  if (response.status !== 200) {
    return { isLaunched: false, reason: 'refused', message: body.error ?? `HTTP ${response.status}` };
  }

  return { isLaunched: true, pid: body.pid as number };
}
