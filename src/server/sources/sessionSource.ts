export type ToolName = 'claude' | 'agy';

export interface AgentSummary {
  agentId: string;
  agentType: string;
  description: string;
  isFinished: boolean;
  startedAt: number;
  toolUseId?: string;
  // The run-story role whose file the first prompt names (implementer, clerk ...), when there is one.
  roleName?: string;
  // The model family from the agent's metadata, such as sonnet.
  model?: string;
}

export interface SessionSummary {
  tool: ToolName;
  pid: number;
  sessionId: string;
  name: string;
  // The Claude Code peer name (`mcg-ai-xx`) other sessions use to message this one.
  peerName?: string;
  cwd: string;
  startedAt: number;
  status: 'busy' | 'idle';
  entrypoint?: string;
  agents: AgentSummary[];
}

export interface TranscriptEntry {
  role: 'user' | 'assistant';
  kind: 'text' | 'tool_use' | 'tool_result';
  text: string;
}

export interface TranscriptView {
  version: number;
  entries: TranscriptEntry[];
  isTailTooLarge: boolean;
}

export interface LaunchCommand {
  file: string;
  args: string[];
  agyLogPath?: string;
}

export interface SessionSource {
  tool: ToolName;
  listSessions(): Promise<SessionSummary[]>;
  readTranscript(sessionId: string): Promise<TranscriptView>;
  readAgentTranscript(sessionId: string, agentId: string): Promise<TranscriptView>;
  newChatCommand(args: string[]): LaunchCommand;
  resumeCommand(sessionId: string): LaunchCommand;
}
