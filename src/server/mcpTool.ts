import * as diagnostics from './diagnostics.ts';

export async function runTool(toolName: string, inputs: Record<string, unknown>, work: () => Promise<unknown>, describeResult: (result: unknown) => unknown = result => result) {
  const startedMilliseconds = performance.now();
  try {
    const result = await work();
    diagnostics.detail('mcp_tool_call', { toolName, inputs, result: describeResult(result), milliseconds: Math.round(performance.now() - startedMilliseconds) });
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
  } catch (error) {
    diagnostics.warn('mcp_tool_call', { toolName, inputs, error: String(error), milliseconds: Math.round(performance.now() - startedMilliseconds) });
    throw error;
  }
}

// Who is calling, as far as the request itself tells. Claude Code sends no caller id, so a claude chat names
// itself through the sessionId argument. agy sends its root conversation id in _meta on every tools/call
// (Y1 probe), so an agy caller is known without any argument: that id is the agy chat's session id.
export interface McpCaller {
  tool: 'agy';
  conversationId: string;
}

export interface McpCallContext {
  batchItemIds?: string[];
  caller?: McpCaller;
}

export const agyRootConversationMetaKey = 'antigravity.google/root_conversation_id';

export function readMcpCaller(rpcParams: unknown): McpCaller | undefined {
  if (typeof rpcParams !== 'object' || rpcParams === null || !('_meta' in rpcParams)) {
    return undefined;
  }

  const meta = (rpcParams as { _meta?: unknown })._meta;
  if (typeof meta !== 'object' || meta === null) {
    return undefined;
  }

  const conversationId = (meta as Record<string, unknown>)[agyRootConversationMetaKey];
  return typeof conversationId === 'string' && conversationId !== '' ? { tool: 'agy', conversationId } : undefined;
}
