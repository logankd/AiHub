import { isDeepStrictEqual } from 'node:util';
import type { ToolResultShape } from './toolResultText.ts';

export interface ConnectorPlanCall {
  callId: string;
  source: string;
  tool: string;
  pinnedInput: Record<string, unknown>;
  context?: Record<string, string>;
}

export interface ConnectorPlan {
  runId: string;
  attempt: number;
  resultFolder: string;
  logPath: string;
  calls: ConnectorPlanCall[];
}

export interface HookLogLine {
  event: 'pre' | 'post' | 'error';
  callId?: string;
  toolUseId?: string;
  tool?: string;
  decision: string;
  isError?: boolean;
  characters?: number;
  failure?: string;
  shape?: ToolResultShape;
}

export interface PreToolUseDecision {
  callId?: string;
  decision: 'allow' | 'deny';
  output: Record<string, unknown>;
}

export interface PostToolUseDecision {
  callId?: string;
  output: Record<string, unknown>;
}

export const readOnlyToolNames = [
  'mcp__claude_ai_Gmail__search_threads',
  'mcp__claude_ai_Gmail__get_thread',
  'mcp__claude_ai_Google_Calendar__list_events',
  'mcp__claude_ai_Slack__slack_search_public_and_private',
  'mcp__claude_ai_Slack__slack_read_thread',
  'mcp__claude_ai_Slack__slack_read_channel',
  'mcp__claude_ai_Google_Drive__search_files',
  'mcp__claude_ai_Google_Drive__read_file_content',
];

function pickPlannedCall(candidateCalls: ConnectorPlanCall[], toolInput: Record<string, unknown> | undefined): ConnectorPlanCall | undefined {
  if (toolInput !== undefined) {
    const equalCall = candidateCalls.find(call => isDeepStrictEqual(call.pinnedInput, toolInput));
    if (equalCall !== undefined) {
      return equalCall;
    }
  }

  return candidateCalls[0];
}

export function decidePreToolUse(toolName: string, plan: ConnectorPlan, hookLogLines: HookLogLine[], toolInput?: Record<string, unknown>): PreToolUseDecision {
  const allowedCallIds = new Set(hookLogLines.filter(hookLine => hookLine.event === 'pre' && hookLine.decision === 'allow').map(hookLine => hookLine.callId));
  const plannedCall = pickPlannedCall(
    plan.calls.filter(call => call.tool === toolName && !allowedCallIds.has(call.callId)),
    toolInput,
  );
  if (plannedCall === undefined) {
    const reason = plan.calls.some(call => call.tool === toolName) ? 'every planned call of this tool already ran' : `${toolName} is not a planned call`;
    return { decision: 'deny', output: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } } };
  }

  return {
    callId: plannedCall.callId,
    decision: 'allow',
    output: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: plannedCall.pinnedInput } },
  };
}

export function decidePostToolUse(hookInput: { tool_name: string; tool_use_id?: string; tool_input?: Record<string, unknown> }, plan: ConnectorPlan, hookLogLines: HookLogLine[]): PostToolUseDecision {
  const doneCallIds = new Set(hookLogLines.filter(hookLine => hookLine.event === 'post' && hookLine.callId !== undefined).map(hookLine => hookLine.callId));
  let plannedCall: ConnectorPlanCall | undefined;
  if (hookInput.tool_use_id !== undefined) {
    const preLine = hookLogLines.find(hookLine => hookLine.event === 'pre' && hookLine.decision === 'allow' && hookLine.toolUseId === hookInput.tool_use_id);
    plannedCall = plan.calls.find(call => call.callId === preLine?.callId && !doneCallIds.has(call.callId));
  } else {
    plannedCall = pickPlannedCall(
      plan.calls.filter(call => call.tool === hookInput.tool_name && !doneCallIds.has(call.callId)),
      hookInput.tool_input,
    );
  }

  if (plannedCall === undefined) {
    return { output: {} };
  }

  if (doneCallIds.size + 1 >= plan.calls.length) {
    return { callId: plannedCall.callId, output: { continue: false, stopReason: `call ${plannedCall.callId} was the last planned call` } };
  }

  return { callId: plannedCall.callId, output: {} };
}
