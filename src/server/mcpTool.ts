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

export interface McpCallContext {
  batchItemIds?: string[];
}
