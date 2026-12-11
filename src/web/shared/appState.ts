import type { NotificationItem } from '../notifications.ts';
import type { HostedChatRow, SessionsResponse, StoryState } from './types.ts';

interface AppState {
  stories: StoryState[];
  notifications: NotificationItem[];
  hostedChats: HostedChatRow[];
  sessionsSummary: SessionsResponse | undefined;
}

export const appState: AppState = {
  stories: [],
  notifications: [],
  hostedChats: [],
  sessionsSummary: undefined,
};

const listeners = new Set<() => void>();

export function onChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function updateAppState(changes: Partial<AppState>): void {
  Object.assign(appState, changes);
  for (const listener of listeners) {
    listener();
  }
}
