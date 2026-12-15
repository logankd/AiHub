import { randomBytes } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { SeededChatPlan } from './draftHook.ts';
import * as diagnostics from './diagnostics.ts';
import { toShellPath } from './headlessRun.ts';

export interface SeededChatLaunch {
  cwd: string;
  args: string[];
  loggedArgs: string[];
}

export interface SeededChatRequest {
  chatsFolder: string;
  plan: SeededChatPlan;
  seedText: string;
  launch: (launch: SeededChatLaunch) => Promise<number>;
  now: () => Date;
}

export const maximumSeedCharacters = 16000;
export const hookLogFileName = 'hook-log.jsonl';

const hookScriptPath = join(import.meta.dirname, '..', '..', 'scripts', 'draft-hook.ts');

function realPathOrResolved(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

export function isInsideChatsFolder(chatsFolder: string, candidatePath: string): boolean {
  const relativePath = relative(realPathOrResolved(chatsFolder), realPathOrResolved(candidatePath));
  return !relativePath.startsWith('..') && !isAbsolute(relativePath);
}

export function buildSeededChatSettings(planPath: string, runFolder: string): object {
  return {
    hooks: {
      PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: `node "${toShellPath(hookScriptPath)}" "${toShellPath(planPath)}" "${toShellPath(runFolder)}"` }] }],
    },
  };
}

export async function createSeededChat(request: SeededChatRequest): Promise<{ runId: string; runFolder: string; pid: number }> {
  if (request.seedText.length > maximumSeedCharacters) {
    throw new Error(`The seed is ${request.seedText.length} characters; the limit is ${maximumSeedCharacters}. Trim the item text before calling createSeededChat.`);
  }

  const stamp = request.now().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const runId = `${stamp}-${randomBytes(4).toString('hex')}`;
  const runFolder = join(request.chatsFolder, 'runs', runId);
  const planPath = join(runFolder, 'plan.json');
  const settingsPath = join(runFolder, 'settings.json');
  mkdirSync(runFolder, { recursive: true });
  writeFileSync(planPath, JSON.stringify(request.plan, null, 2));
  writeFileSync(join(runFolder, 'seed.md'), request.seedText);
  writeFileSync(settingsPath, JSON.stringify(buildSeededChatSettings(planPath, runFolder), null, 2));
  writeFileSync(join(runFolder, hookLogFileName), '');

  const settingsArgs = ['--settings', settingsPath];
  const pid = await request.launch({
    cwd: request.chatsFolder,
    args: [...settingsArgs, request.seedText],
    loggedArgs: [...settingsArgs, `<seed: ${request.seedText.length} characters>`],
  });
  diagnostics.log('seeded_chat_started', {
    runFolder,
    kind: request.plan.kind,
    draftTool: request.plan.draftTool,
    slackTarget: request.plan.slackTarget ?? null,
    gmailThreadId: request.plan.gmailThreadId ?? null,
    seedCharacters: request.seedText.length,
    pid,
  });
  return { runId, runFolder, pid };
}
