import { readOnlyToolNames } from './connectorHook.ts';

export const gmailDraftToolName = 'mcp__claude_ai_Gmail__create_draft';
export const slackDraftToolName = 'mcp__claude_ai_Slack__slack_send_message_draft';
export const gmailGetThreadToolName = 'mcp__claude_ai_Gmail__get_thread';

const passiveToolNames = ['ToolSearch', 'AskUserQuestion', 'TodoWrite'];

export interface SeededChatPlan {
  kind: 'draft' | 'prep';
  draftTool: string | null;
  slackTarget?: { channel_id: string; thread_ts: string };
  gmailThreadId?: string;
}

export interface DraftHookDecision {
  output: Record<string, unknown>;
  isDraftWrite: boolean;
}

const draftClaimedReason = 'the one allowed draft already ran (or its approval was declined); click Draft reply again for a new one';

function buildHookOutput(permissionDecision: 'allow' | 'deny' | 'ask', reason: string | undefined, updatedInput?: Record<string, unknown>): Record<string, unknown> {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason: reason, updatedInput } };
}

function isFilled(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length > 0;
  }

  return value !== undefined && value !== null && value !== '';
}

export function decideDraftHook(toolName: string, plan: SeededChatPlan, isDraftClaimed: boolean, toolInput: Record<string, unknown>): DraftHookDecision {
  if (passiveToolNames.includes(toolName)) {
    return { output: buildHookOutput('allow', undefined), isDraftWrite: false };
  }

  if (readOnlyToolNames.includes(toolName)) {
    if (toolName === gmailGetThreadToolName && plan.draftTool === gmailDraftToolName && toolInput.threadId !== plan.gmailThreadId) {
      return { output: buildHookOutput('deny', `this chat may only read thread ${plan.gmailThreadId}, not ${String(toolInput.threadId)}`), isDraftWrite: false };
    }

    return { output: buildHookOutput('allow', undefined), isDraftWrite: false };
  }

  if (plan.draftTool === null || toolName !== plan.draftTool) {
    return { output: buildHookOutput('deny', `${toolName} is not allowed in this chat`), isDraftWrite: false };
  }

  if (isDraftClaimed) {
    return { output: buildHookOutput('deny', draftClaimedReason), isDraftWrite: false };
  }

  if (toolName === slackDraftToolName) {
    const slackTarget = plan.slackTarget as { channel_id: string; thread_ts: string };
    const isOtherChannel = isFilled(toolInput.channel_id) && toolInput.channel_id !== slackTarget.channel_id;
    const isOtherThread = isFilled(toolInput.thread_ts) && toolInput.thread_ts !== slackTarget.thread_ts;
    if (isOtherChannel || isOtherThread) {
      return { output: buildHookOutput('deny', `the draft must go to channel_id ${slackTarget.channel_id} and thread_ts ${slackTarget.thread_ts}`), isDraftWrite: false };
    }

    const { file_ids: _fileIds, ...slackInput } = toolInput;
    const updatedSlackInput = { ...slackInput, ...slackTarget };
    return {
      output: buildHookOutput('ask', `Slack draft in channel ${slackTarget.channel_id}, thread ${slackTarget.thread_ts}; nothing is sent`, updatedSlackInput),
      isDraftWrite: true,
    };
  }

  if (!isFilled(toolInput.replyToMessageId)) {
    return {
      output: buildHookOutput('deny', `call get_thread with messageFormat MINIMAL for thread ${plan.gmailThreadId} and pass the last message id as replyToMessageId`),
      isDraftWrite: false,
    };
  }

  if (isFilled(toolInput.to) || isFilled(toolInput.cc) || isFilled(toolInput.bcc)) {
    return { output: buildHookOutput('deny', "omit to, cc and bcc; the reply's recipients come from replyToMessageId"), isDraftWrite: false };
  }

  const { to: _to, cc: _cc, bcc: _bcc, attachments: _attachments, ...gmailInput } = toolInput;
  return {
    output: buildHookOutput('ask', `Gmail draft replying to message ${String(toolInput.replyToMessageId)} in thread ${plan.gmailThreadId}; nothing is sent`, gmailInput),
    isDraftWrite: true,
  };
}
