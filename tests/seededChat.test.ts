import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { slackDraftToolName } from '../src/server/draftHook.ts';
import type { SeededChatPlan } from '../src/server/draftHook.ts';
import { createSeededChat, isInsideChatsFolder } from '../src/server/seededChat.ts';
import type { SeededChatLaunch } from '../src/server/seededChat.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

let tempLogFolder: TempLogFolder;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-seeded-chat-test-');
});

after(async () => {
  await tempLogFolder.restore();
});

test('createSeededChat_DraftPlan_WritesSettingsNamingHookAndPlan', async () => {
  const plan: SeededChatPlan = { kind: 'draft', draftTool: slackDraftToolName, slackTarget: { channel_id: 'C0SAMPLE01', thread_ts: '1700000000.000100' } };
  const chatsFolder = join(tempLogFolder.path, 'hub-chats');
  const launches: SeededChatLaunch[] = [];

  const chat = await createSeededChat({
    chatsFolder,
    plan,
    seedText: 'sample seed text',
    launch: async launch => {
      launches.push(launch);
      return 4242;
    },
    now: () => new Date('2026-12-14T10:11:12.000Z'),
  });

  const settings = JSON.parse(readFileSync(join(chat.runFolder, 'settings.json'), 'utf8'));
  const command = settings.hooks.PreToolUse[0].hooks[0].command as string;
  assert.match(chat.runId, /^20261214-101112-[0-9a-f]{8}$/);
  assert.equal(chat.pid, 4242);
  assert.ok(command.includes('draft-hook.ts'));
  assert.ok(command.includes('plan.json'));
  assert.ok(command.includes(chat.runId));
  assert.deepEqual(JSON.parse(readFileSync(join(chat.runFolder, 'plan.json'), 'utf8')), plan);
  assert.equal(readFileSync(join(chat.runFolder, 'seed.md'), 'utf8'), 'sample seed text');
  assert.equal(existsSync(join(chat.runFolder, 'hook-log.jsonl')), true);
  assert.equal(launches[0].cwd, chatsFolder);
  assert.deepEqual(launches[0].args, ['--settings', join(chat.runFolder, 'settings.json'), 'sample seed text']);
  assert.equal(launches[0].loggedArgs.some(argument => argument.includes('sample seed text')), false);
});

test('isInsideChatsFolder_JunctionToChatsFolder_ReturnsTrue', () => {
  const chatsFolder = join(tempLogFolder.path, 'junction-hub-chats');
  const linkFolder = join(tempLogFolder.path, 'junction-link');
  mkdirSync(join(chatsFolder, 'runs'), { recursive: true });
  symlinkSync(chatsFolder, linkFolder, 'junction');

  assert.equal(isInsideChatsFolder(chatsFolder, join(linkFolder, 'runs')), true);
});

test('isInsideChatsFolder_FolderOutside_ReturnsFalse', () => {
  const chatsFolder = join(tempLogFolder.path, 'outside-hub-chats');
  mkdirSync(chatsFolder, { recursive: true });

  assert.equal(isInsideChatsFolder(chatsFolder, tempLogFolder.path), false);
});
