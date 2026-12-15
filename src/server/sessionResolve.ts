import type { ChatState, HostedChat } from './hostedChats.ts';
import type { SessionSummary } from './sources/sessionSource.ts';
import type { StoryState } from './stories.ts';

// A48: lets one session learn another session's id (by story or name) so a hand-off or notice names the exact
// session to reply to or resume. Pure lookup over what AiHub already knows; delivery is A44's job.

export type ResolveKind = 'story' | 'name' | 'id';

export interface ResolveQuery {
  kind: ResolveKind;
  value: string;
}

export type MatchSource = 'story_state' | 'hosted_chat' | 'name_exact' | 'name_contains' | 'session_id';

export interface ResolvedSession {
  sessionId: string;
  matchedBy: MatchSource;
  story?: string;
  name?: string;
  // The Claude Code peer name; a live session can SendMessage this name with its own id.
  peerName?: string;
  pid?: number;
  cwd?: string;
  status?: 'busy' | 'idle';
  isLive: boolean;
  hostedState?: ChatState;
}

type LiveSession = Pick<SessionSummary, 'sessionId' | 'name' | 'peerName' | 'pid' | 'cwd' | 'status'>;
type KnownStory = Pick<StoryState, 'id' | 'session'>;
type KnownChat = Pick<HostedChat, 'sessionId' | 'story' | 'state'>;

export const maxNameQueryLength = 200;

function describeSession(sessionId: string, matchedBy: MatchSource, liveSessions: LiveSession[], stories: KnownStory[], chats: KnownChat[]): ResolvedSession {
  const live = liveSessions.find(session => session.sessionId === sessionId);
  const chat = chats.find(entry => entry.sessionId === sessionId);
  const story = stories.find(candidate => candidate.session === sessionId)?.id ?? chat?.story;
  return {
    sessionId,
    matchedBy,
    story,
    name: live?.name,
    peerName: live?.peerName,
    pid: live?.pid,
    cwd: live?.cwd,
    status: live?.status,
    isLive: live !== undefined,
    hostedState: chat?.state,
  };
}

function findStorySessionIds(storyId: string, stories: KnownStory[], chats: KnownChat[]): { sessionId: string; matchedBy: MatchSource }[] {
  const found: { sessionId: string; matchedBy: MatchSource }[] = [];
  const stateSession = stories.find(candidate => candidate.id === storyId)?.session ?? '';
  if (stateSession !== '') {
    found.push({ sessionId: stateSession, matchedBy: 'story_state' });
  }

  for (const chat of chats) {
    if (chat.story === storyId && chat.sessionId !== undefined && !found.some(entry => entry.sessionId === chat.sessionId)) {
      found.push({ sessionId: chat.sessionId, matchedBy: 'hosted_chat' });
    }
  }

  return found;
}

function findNamedSessionIds(name: string, liveSessions: LiveSession[]): { sessionId: string; matchedBy: MatchSource }[] {
  const wanted = name.trim().toLowerCase();
  if (wanted === '') {
    // A blank needle is contained in every name, so it would match every live session; it matches none instead.
    return [];
  }

  const namesOf = (session: LiveSession) => [session.name, session.peerName ?? ''].map(text => text.toLowerCase());
  const exact = liveSessions.filter(session => namesOf(session).includes(wanted));
  if (exact.length > 0) {
    return exact.map(session => ({ sessionId: session.sessionId, matchedBy: 'name_exact' }));
  }

  return liveSessions
    .filter(session => namesOf(session).some(text => text.includes(wanted)))
    .map(session => ({ sessionId: session.sessionId, matchedBy: 'name_contains' }));
}

export function resolveSessions(query: ResolveQuery, liveSessions: LiveSession[], stories: KnownStory[], chats: KnownChat[]): ResolvedSession[] {
  const usableSessions = liveSessions.filter(session => session.sessionId !== '');
  let found: { sessionId: string; matchedBy: MatchSource }[];
  if (query.kind === 'story') {
    found = findStorySessionIds(query.value, stories, chats);
  } else if (query.kind === 'name') {
    found = findNamedSessionIds(query.value, usableSessions);
  } else {
    const isKnown = usableSessions.some(session => session.sessionId === query.value)
      || stories.some(story => story.session === query.value)
      || chats.some(chat => chat.sessionId === query.value);
    found = isKnown ? [{ sessionId: query.value, matchedBy: 'session_id' }] : [];
  }

  return found.map(entry => describeSession(entry.sessionId, entry.matchedBy, usableSessions, stories, chats));
}
