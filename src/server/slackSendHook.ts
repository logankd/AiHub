export interface SlackSendPlan {
  channel_id: string;
  message: string;
}

export interface SlackHookDecision {
  output: Record<string, unknown>;
  forcedSend?: SlackSendPlan;
}

export const slackSendToolName = 'mcp__claude_ai_Slack__slack_send_message';

export function decideSlackHook(toolName: string, plan: SlackSendPlan, sendCountSoFar: number): SlackHookDecision {
  if (toolName !== slackSendToolName) {
    return { output: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `only ${slackSendToolName} may run, not ${toolName}` } } };
  }

  if (sendCountSoFar > 0) {
    return { output: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'the one allowed send already ran' } } };
  }

  const forcedSend = { channel_id: plan.channel_id, message: plan.message };
  return { output: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: forcedSend } }, forcedSend };
}
