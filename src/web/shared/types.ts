type SessionStatus = 'busy' | 'idle';

export interface AgentSummary {
  agentId: string;
  agentType: string;
  description: string;
  isFinished: boolean;
  startedAt: number;
  roleName?: string;
  model?: string;
}

export interface SessionSummary {
  tool: 'claude' | 'agy';
  pid: number;
  sessionId: string;
  name: string;
  peerName?: string;
  cwd: string;
  startedAt: number;
  status: SessionStatus;
  agents: AgentSummary[];
}

export type SessionView = SessionSummary & { isHosted: boolean; parentSessionId?: string };

export interface RunCard {
  agentId: string;
  kind: 'subagent' | 'headless' | 'visible';
  story: string;
  sessionId: string;
  role: string;
  state: string;
  summary: string;
  tool?: 'claude' | 'agy';
  model?: string;
  terminalPid?: number;
  tokens?: TokenTotals;
  costUsd?: number;
}

export interface SessionsResponse {
  sessions: SessionView[];
  runs: RunCard[];
  headless: SessionSummary[];
}

export interface UnreadCounts {
  today: number;
  meetings: number;
  agents: number;
  stories: number;
  inbox: number;
  slack: number;
  tasks: number;
  ledger: number;
}

export interface RunDetail {
  transcript: TranscriptView;
  tokens?: TokenTotals;
  costUsd?: number;
}

interface TranscriptEntry {
  role: 'user' | 'assistant';
  kind: 'text' | 'tool_use' | 'tool_result';
  text: string;
}

export interface TranscriptView {
  version: number;
  entries: TranscriptEntry[];
  isTailTooLarge: boolean;
}

export interface StoryState {
  id: string;
  root: string;
  session: string;
  phase: string;
  slice: string;
  gate: string;
  done: string;
  skipped: string;
  next: string;
  openQuestions: string[];
  unparsedLines: string[];
  isDone: boolean;
  hasFindings: boolean;
}

export interface PriceView {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
}

export interface ConfigView {
  storyRoots: string[];
  prices: Record<string, PriceView>;
  slack: { isEnabled: boolean; target: string; delaySeconds: number };
  hub: {
    isEnabled: boolean;
    intervalMinutes: number;
    retentionDays: number;
    workHours: { days: string[]; start: string; end: string; timeZone: string };
    inbox?: object;
    slack?: { workspaceAlias: string; userId: string; channels: string[] };
    brief: { isEnabled: boolean; time: string; days: string[] };
    ledgerFolder?: string;
  };
  isInvalid: boolean;
}

export interface RunEvent {
  ts: string;
  runId: string;
  source: string;
  kind: string;
  text?: string;
  details?: unknown;
}

interface RunView {
  runId: string;
  events: RunEvent[];
}

export interface TokenTotals {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
}

interface StoryCostPart {
  kind: 'session' | 'agent';
  id: string;
  label: string;
  tokens: TokenTotals;
  costUsd?: number;
}

export interface CostSummary {
  tokens: TokenTotals;
  costUsd?: number;
  isEstimated: boolean;
  unpricedModels: string[];
  parts: StoryCostPart[];
  missingSessionIds: string[];
}

export interface StoryRuns {
  runs: RunView[];
  cost?: CostSummary;
}

export interface StoryStatus {
  text: string;
  isAttention: boolean;
  badge?: 'done' | 'waiting';
}

export interface HostedChatRow {
  sessionId?: string;
  pid: number;
  cwd: string;
  state: string;
  parentSessionId?: string;
  lostReason?: string;
  lastLine?: 'done' | 'waiting';
  story?: { id: string; phase: string; gate: string };
}

export interface FocusRequest {
  sequence: number;
  pid: number;
  creator?: { sessionId: string; pids: number[] };
}

interface ListKeys {
  move(delta: number): void;
  open(): void;
  archive?(): void;
  snooze?(): void;
  done?(): void;
  approve?(): void;
  refuse?(): void;
  peek?(): void;
}

export interface SpendGroup {
  key: string;
  agentUsd: number;
  orchestratorUsd: number;
  hubFetchUsd: number;
  totalUsd: number;
  rowCount: number;
}

export interface StoryPhaseTime {
  story: string;
  phases: { phase: string; milliseconds: number; segmentCount: number }[];
  countedMilliseconds: number;
  runMilliseconds: number;
}

export interface SpendReport {
  days: number;
  timeZone: string;
  fromDay: string;
  toDay: string;
  generatedAt: string;
  totalUsd: number;
  byDay: SpendGroup[];
  byProfile: SpendGroup[];
  byStory: SpendGroup[];
  byRole: SpendGroup[];
  byModel: SpendGroup[];
  phases: StoryPhaseTime[];
  notes: {
    unparsedPhaseEvents: number;
    unpricedAgents: number;
    skippedAgents: number;
    missingSessions: number;
    unpricedSessionModels: number;
    sharedSessions: number;
    isFetchRunListCut: boolean;
  };
}

export interface View {
  route: string;
  mount(sectionElement: HTMLElement): void;
  show(params: Record<string, string>): void;
  hide(): void;
  listKeys?: ListKeys;
}

export type SessionCostEntry =
  | { missing: true }
  | { tool: 'claude' | 'agy'; costUsd: number | null; isEstimated: boolean; unpricedModels: string[]; outputTokens: number };

export interface SessionCostsResponse {
  costs: Record<string, SessionCostEntry>;
  generatedAt: string;
}

export type {
  FactoryActiveForeman,
  FactoryAlert,
  FactoryChildLink,
  FactoryGateFinding,
  FactoryGateStatus,
  FactoryGateSummary,
  FactoryOverview,
  FactoryQualityGateDetail,
  FactoryQualityGateDetailGate,
  FactoryQualityGateSummary,
} from '../../server/factoryRoutes.ts';
