import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import * as diagnostics from './diagnostics.ts';
import * as hostedChats from './hostedChats.ts';
import { claudeExecutablePath, claudeSource } from './sources/claudeSource.ts';
import * as terminals from './terminals.ts';

export interface SeededLaunchRequest {
  cwd: string;
  args: string[];
  loggedArgs: string[];
}

export interface StoryLaunchRequest {
  cwd: string;
  args: string[];
  sessionId: string;
  story: string;
}

export interface HubLaunchers {
  launchSeededChat: (request: SeededLaunchRequest) => Promise<number>;
  launchStoryChat: (request: StoryLaunchRequest) => Promise<number>;
}

export function createHubLaunchers(options: { fakeLaunchPath: string | undefined }): HubLaunchers {
  function stub(kind: string, cwd: string, args: string[]): number {
    const fakeLaunchPath = options.fakeLaunchPath as string;
    mkdirSync(dirname(fakeLaunchPath), { recursive: true });
    appendFileSync(fakeLaunchPath, `${JSON.stringify({ at: new Date().toISOString(), kind, cwd, args })}\n`);
    diagnostics.warn('hub_launch_stubbed', { fakeLaunchPath, kind, cwd, argCount: args.length, action: 'the line was appended to the file and no chat was opened' });
    return 0;
  }

  return {
    async launchSeededChat(request) {
      if (options.fakeLaunchPath !== undefined) {
        return stub('seeded', request.cwd, request.args);
      }

      const executablePath = claudeExecutablePath();
      if (!executablePath.toLowerCase().endsWith('.exe')) {
        throw new Error(`The claude executable is ${executablePath}, not an .exe; free text in the seed is only safe through node-pty to an .exe, so no Draft reply or Prep chat can open. Install the native claude.exe.`);
      }

      const terminal = await terminals.launch(claudeSource.newChatCommand(request.args), request.cwd, 'claude', { loggedArgs: request.loggedArgs });
      terminals.requestFocus(terminal.pid);
      return terminal.pid;
    },

    async launchStoryChat(request) {
      if (options.fakeLaunchPath !== undefined) {
        return stub('story', request.cwd, request.args);
      }

      const terminal = await terminals.launch(claudeSource.newChatCommand(request.args), request.cwd, 'claude', hostedChats.launchOptions());
      await hostedChats.track(terminal, { sessionId: request.sessionId, story: request.story });
      terminals.requestFocus(terminal.pid);
      return terminal.pid;
    },
  };
}
