import { pathExists } from './asyncFs.ts';
import type { ModelPrice } from './config.ts';
import { readCost } from './cost.ts';
import type { CostSummary, TranscriptFormat } from './cost.ts';
import * as diagnostics from './diagnostics.ts';
import { dropIdleEntries, idleCacheMilliseconds, registerIdleCachePruner } from './idleCaches.ts';
import { agyTranscriptPath, isConversationId } from './sources/agySource.ts';
import { findTranscriptPath } from './sources/claudeSource.ts';

export type SessionTool ='claude' | 'agy';

interface SessionTranscript {
  transcriptPath: string;
  format: TranscriptFormat;
  tool: SessionTool;
}

interface SessionTranscriptDeps {
  agyTranscriptPath: (conversationId: string) => string;
  findClaudeTranscriptPath: (sessionId: string) => Promise<string | undefined>;
}

const defaultDeps: SessionTranscriptDeps = { agyTranscriptPath, findClaudeTranscriptPath: findTranscriptPath };
const loggedResultByKey = new Map<string, number>();

registerIdleCachePruner('sessionTranscript.loggedResultByKey', nowMilliseconds => dropIdleEntries(
  loggedResultByKey,
  lastLoggedAt => nowMilliseconds - lastLoggedAt > idleCacheMilliseconds,
  'session transcript result not logged in the last hour',
));

function logResultOnce(key: string, event: string, details: Record<string, unknown>): void {
  if (loggedResultByKey.has(key)) {
    return;
  }

  loggedResultByKey.set(key, Date.now());
  diagnostics.detail(event, details);
}

export async function findSessionTranscript(sessionId: string, deps: SessionTranscriptDeps = defaultDeps): Promise<SessionTranscript | undefined> {
  if (!isConversationId(sessionId)) {
    return undefined;
  }

  const triedAgyPath = deps.agyTranscriptPath(sessionId);
  if (await pathExists(triedAgyPath)) {
    logResultOnce(`${sessionId}:agy`, 'session_transcript_resolved', { sessionId, tool: 'agy', transcriptPath: triedAgyPath, triedAgyPath, meaning: 'an agy conversation transcript exists for this id, so it is read in the agy format' });
    return { transcriptPath: triedAgyPath, format: 'agy', tool: 'agy' };
  }

  const claudePath = await deps.findClaudeTranscriptPath(sessionId);
  if (claudePath !== undefined) {
    logResultOnce(`${sessionId}:claude`, 'session_transcript_resolved', { sessionId, tool: 'claude', transcriptPath: claudePath, triedAgyPath, meaning: 'no agy transcript for this id, a Claude project transcript was found, so it is read in the claude format' });
    return { transcriptPath: claudePath, format: 'claude', tool: 'claude' };
  }

  logResultOnce(`${sessionId}:missing`, 'session_transcript_missing', { sessionId, triedAgyPath, triedClaudeLookup: 'findTranscriptPath over every Claude project folder', meaning: 'neither an agy nor a Claude transcript exists for this id, so its cost is counted as missing' });
  return undefined;
}

export async function readSessionCost(sessionId: string, prices: Record<string, ModelPrice>, deps: SessionTranscriptDeps = defaultDeps): Promise<(CostSummary & { tool: SessionTool }) | undefined> {
  const transcript = await findSessionTranscript(sessionId, deps);
  if (transcript === undefined) {
    return undefined;
  }

  return { ...(await readCost(transcript.transcriptPath, transcript.format, prices)), tool: transcript.tool };
}
