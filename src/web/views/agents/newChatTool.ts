export interface NewChatToolPick {
  tool: 'claude' | 'agy';
  source: 'last tool picked' | 'defaultChatTool' | 'built-in default';
}

function isChatTool(value: unknown): value is 'claude' | 'agy' {
  return value === 'claude' || value === 'agy';
}

export function pickNewChatTool(lastTool: string | null, configTool: unknown): NewChatToolPick {
  if (isChatTool(lastTool)) {
    return { tool: lastTool, source: 'last tool picked' };
  }

  if (isChatTool(configTool)) {
    return { tool: configTool, source: 'defaultChatTool' };
  }

  return { tool: 'claude', source: 'built-in default' };
}
