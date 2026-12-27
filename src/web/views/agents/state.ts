import type { CommsData } from '../../comms.ts';
import type { HostedChatRow, RunCard, SessionSummary, SessionView, StoryState, TranscriptView } from '../../shared/types.ts';

export const hiddenSessionsKey = 'aihub.hiddenSessions';
export const dismissedAgentsKey = 'aihub.dismissedAgents';
export const lastFolderKey = 'aihub.lastFolder';
export const lastToolKey = 'aihub.lastTool';
export const recentFoldersKey = 'aihub.recentFolders';
export const selectedPidKey = 'aihub.selectedPid';
export const agentsWidthKey = 'aihub.agentsWidth';
export const shellWidthKey = 'aihub.shellWidth';
export const isShellOpenKey = 'aihub.isShellOpen';
export const waitingSuffix = ' (waiting for the original to close)';
export const closeSymbol = '✕';
export const placeholderClass = 'placeholder';
export const storyNameClass = 'story-name';
export const storyFieldClass = 'story-field';
export const emptyTranscript: TranscriptView = { version: 0, entries: [], isTailTooLarge: false };

interface AgentsState {
  isActive: boolean;
  selectedPid: number;
  pendingResumes: Map<number, SessionView>;
  isShowingDismissed: boolean;
  tabsSignature: string;
  agentsSignature: string;
  centreSignature: string;
  storyStripSignature: string;
  lostChatsSignature: string;
  stories: StoryState[];
  linkCounts: Map<string, number>;
  lostChats: HostedChatRow[];
  hostedChatRows: HostedChatRow[];
  runs: RunCard[];
  commsByStory: Map<string, CommsData>;
  headlessSessions: SessionSummary[];
  latestSessions: SessionSummary[];
  selectedCardId: string | undefined;
  cursorCardId: string | undefined;
  disposeTerminal: (() => void) | undefined;
  focusSequence: number | undefined;
}

export const agentsState: AgentsState = {
  isActive: false,
  selectedPid: Number(localStorage.getItem(selectedPidKey) ?? '0'),
  pendingResumes: new Map<number, SessionView>(),
  isShowingDismissed: false,
  tabsSignature: '',
  agentsSignature: '',
  centreSignature: '',
  storyStripSignature: '',
  lostChatsSignature: '',
  stories: [],
  linkCounts: new Map<string, number>(),
  lostChats: [],
  hostedChatRows: [],
  runs: [],
  commsByStory: new Map<string, CommsData>(),
  headlessSessions: [],
  latestSessions: [],
  selectedCardId: undefined,
  cursorCardId: undefined,
  disposeTerminal: undefined,
  focusSequence: undefined,
};
