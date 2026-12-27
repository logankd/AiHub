import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { chooseChatTool, claudeOnlyReasons, logChatToolChoice } from './chatTool.ts';
import * as diagnostics from './diagnostics.ts';
import * as hostedChats from './hostedChats.ts';
import { agySource } from './sources/agySource.ts';
import { claudeExecutablePath, claudeSource } from './sources/claudeSource.ts';
import type { ToolName } from './sources/sessionSource.ts';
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

export function createHubLaunchers(options: { fakeLaunchPath: string | undefined; readDefaultChatTool: () => Promise<ToolName> }): HubLaunchers {
  function stub(kind: string, cwd: string, args: string[]): number {
    const fakeLaunchPath = options.fakeLaunchPath as string;
    mkdirSync(dirname(fakeLaunchPath), { recursive: true });
    appendFileSync(fakeLaunchPath, `${JSON.stringify({ at: new Date().toISOString(), kind, cwd, args })}\n`);
    diagnostics.warn('hub_launch_stubbed', { fakeLaunchPath, kind, cwd, argCount: args.length, action: 'the line was appended to the file and no chat was opened' });
    return 0;
  }

  return {
    async launchSeededChat(request) {
      const toolChoice = chooseChatTool({ defaultTool: await options.readDefaultChatTool(), claudeOnlyReason: claudeOnlyReasons.seededChat });
      logChatToolChoice('seeded_chat', toolChoice, { cwd: request.cwd, argCount: request.args.length });
      if (options.fakeLaunchPath !== undefined) {
        return stub('seeded', request.cwd, request.args);
      }

      const executablePath = claudeExecutablePath();
      if (!executablePath.toLowerCase().endsWith('.exe')) {
        throw new Error(`The claude executable is ${executablePath}, not an .exe; free text in the seed is only safe through node-pty to an .exe, so no Draft reply chat can open. Install the native claude.exe.`);
      }

      const terminal = await terminals.launch(claudeSource.newChatCommand(request.args), request.cwd, 'claude', { loggedArgs: request.loggedArgs });
      terminals.requestFocus(terminal.pid);
      return terminal.pid;
    },

    async launchStoryChat(request) {
      const toolChoice = chooseChatTool({ defaultTool: await options.readDefaultChatTool() });
      logChatToolChoice('story_launch', toolChoice, { cwd: request.cwd, story: request.story, sessionId: request.sessionId });
      if (options.fakeLaunchPath !== undefined) {
        const launchArgs = toolChoice.tool === 'agy' ? ['-i', `/run-story ${request.story}`] : request.args;
        return stub('story', request.cwd, launchArgs);
      }

      if (toolChoice.tool === 'agy') {
        const agyArgs = ['-i', `/run-story ${request.story}`];
        const terminal = await terminals.launch(agySource.newChatCommand(agyArgs), request.cwd, 'agy', hostedChats.launchOptions());
        await hostedChats.track(terminal, { story: request.story });
        terminals.requestFocus(terminal.pid);
        return terminal.pid;
      }

      const terminal = await terminals.launch(claudeSource.newChatCommand(request.args), request.cwd, 'claude', hostedChats.launchOptions());
      await hostedChats.track(terminal, { sessionId: request.sessionId, story: request.story });
      terminals.requestFocus(terminal.pid);
      return terminal.pid;
    },
  };
}
