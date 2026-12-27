import * as diagnostics from './diagnostics.ts';
import type { ToolName } from './sources/sessionSource.ts';

export interface ChatToolChoice {
  tool: ToolName;
  wantedTool: ToolName;
  source: 'request' | 'defaultChatTool';
  isFallback: boolean;
  reason: string | undefined;
}

export const claudeOnlyReasons = {
  handoffResume: 'the resume handoff runs the /run-story skill and finishHandoff finds the new chat by its --session-id, which agy lacks',
  handoffWrapUp: 'the wrap-up handoff finds the new chat by its --session-id, which agy lacks, and its chat posts run events through the aihub MCP tools, which agy does not have',
  seededChat: 'the seeded chat passes a PreToolUse hook with --settings, which agy rejects',
  storyLaunch: 'the story launch runs the /run-story skill and binds the chat by its --session-id, which agy lacks',
};

export function chooseChatTool(options: { requestedTool?: ToolName; defaultTool: ToolName; claudeOnlyReason?: string }): ChatToolChoice {
  const wantedTool = options.requestedTool ?? options.defaultTool;
  const source = options.requestedTool === undefined ? 'defaultChatTool' : 'request';
  if (wantedTool === 'agy' && options.claudeOnlyReason !== undefined) {
    return { tool: 'claude', wantedTool, source, isFallback: true, reason: options.claudeOnlyReason };
  }

  return { tool: wantedTool, wantedTool, source, isFallback: false, reason: undefined };
}

export function readRequestedTool(value: unknown): ToolName | undefined | 'invalid' {
  if (value === undefined) {
    return undefined;
  }

  if (value === 'claude' || value === 'agy') {
    return value;
  }

  return 'invalid';
}

export function logChatToolChoice(launch: string, choice: ChatToolChoice, details: Record<string, unknown>): void {
  if (choice.isFallback) {
    diagnostics.log('chat_tool_fallback', { launch, wantedTool: choice.wantedTool, tool: choice.tool, source: choice.source, reason: choice.reason, ...details });
    return;
  }

  diagnostics.detail('chat_tool_chosen', { launch, wantedTool: choice.wantedTool, tool: choice.tool, source: choice.source, ...details });
}
