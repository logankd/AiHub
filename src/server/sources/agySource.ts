import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as diagnostics from '../diagnostics.ts';
import type { SessionSource, TranscriptEntry, TranscriptView } from './sessionSource.ts';

const emptyTranscript: TranscriptView = { version: 0, entries: [], isTailTooLarge: false };

const agyFolder = join(homedir(), '.gemini', 'antigravity-cli');
const conversationIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const missingFileCode = 'ENOENT';
const maxEntryTextLength = 2000;
const maxEntryCount = 500;
const toolName = 'agy';
const execFileAsync = promisify(execFile);
const transcriptViews = new Map<string, { mtimeMs: number; size: number; view: TranscriptView }>();
let agyExecutable: string | undefined;

export function isConversationId(value: unknown): value is string {
  return typeof value === 'string' && conversationIdPattern.test(value);
}

export function agyTranscriptPath(conversationId: string): string {
  if (!conversationIdPattern.test(conversationId)) {
    throw new Error(`agy conversation id "${conversationId}" must be a UUID.`);
  }

  return join(agyFolder, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

export async function findLastConversationId(cwd: string, notBeforeMilliseconds: number): Promise<string | undefined> {
  const conversationIdsByCwd = JSON.parse(await readFile(join(agyFolder, 'cache', 'last_conversations.json'), 'utf8')) as Record<string, string>;
  const matchingCwd = Object.keys(conversationIdsByCwd).find(candidateCwd => candidateCwd.toLowerCase() === cwd.toLowerCase());
  if (matchingCwd === undefined) {
    diagnostics.detail('agy_conversation_lookup', { cwd, knownCwds: Object.keys(conversationIdsByCwd), result: 'no entry for this cwd, compared without case' });
    return undefined;
  }

  const conversationId = conversationIdsByCwd[matchingCwd];
  const transcriptPath = agyTranscriptPath(conversationId);
  const lastWriteMilliseconds = existsSync(transcriptPath) ? (await stat(transcriptPath)).mtimeMs : 0;
  const isNewEnough = lastWriteMilliseconds >= notBeforeMilliseconds;
  diagnostics.detail('agy_conversation_lookup', { cwd, matchingCwd, conversationId, transcriptPath, lastWriteMilliseconds, notBeforeMilliseconds, isNewEnough, result: isNewEnough ? 'conversation belongs to this run' : 'conversation was last written before this run started, so it is another run' });
  return isNewEnough ? conversationId : undefined;
}

export async function readFinalResponse(conversationId: string): Promise<string> {
  const text = await readFile(agyTranscriptPath(conversationId), 'utf8');
  let finalResponse = '';
  for (const line of text.split('\n').filter(candidateLine => candidateLine.includes('"PLANNER_RESPONSE"'))) {
    const step = JSON.parse(line);
    if (step.type === 'PLANNER_RESPONSE' && typeof step.content === 'string' && step.content !== '' && (step.tool_calls ?? []).length === 0) {
      finalResponse = step.content;
    }
  }

  return finalResponse;
}

export async function readConversationTranscript(conversationId: string): Promise<TranscriptView> {
  const transcriptPath = agyTranscriptPath(conversationId);
  let mtimeMs: number;
  let size: number;
  try {
    ({ mtimeMs, size } = await stat(transcriptPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== missingFileCode) {
      throw error;
    }

    diagnostics.warn('agy_transcript_missing', { conversationId, transcriptPath, reason: String(error), consequence: 'the transcript is shown empty instead of failing the whole web poll' });
    return emptyTranscript;
  }

  const cachedView = transcriptViews.get(conversationId);
  if (cachedView !== undefined && cachedView.mtimeMs === mtimeMs && cachedView.size === size) {
    return cachedView.view;
  }

  const entries: TranscriptEntry[] = [];
  for (const line of (await readFile(transcriptPath, 'utf8')).split('\n').filter(candidateLine => candidateLine !== '')) {
    const step = JSON.parse(line);
    if (step.type === 'USER_INPUT') {
      entries.push({ role: 'user', kind: 'text', text: String(step.content).slice(0, maxEntryTextLength) });
    } else if (step.type === 'PLANNER_RESPONSE') {
      if (typeof step.content === 'string' && step.content !== '') {
        entries.push({ role: 'assistant', kind: 'text', text: step.content.slice(0, maxEntryTextLength) });
      }

      for (const toolCall of step.tool_calls ?? []) {
        entries.push({ role: 'assistant', kind: 'tool_use', text: `${toolCall.name} ${JSON.stringify(toolCall.args)}`.slice(0, maxEntryTextLength) });
      }
    } else if (step.type === 'GENERIC' && typeof step.content === 'string') {
      entries.push({ role: 'user', kind: 'tool_result', text: step.content.slice(0, maxEntryTextLength) });
    }
  }

  const view: TranscriptView = { version: Math.round(mtimeMs), entries: entries.slice(-maxEntryCount), isTailTooLarge: entries.length > maxEntryCount };
  transcriptViews.set(conversationId, { mtimeMs, size, view });
  return view;
}

export async function lookUpAgyExecutable(reason: string): Promise<void> {
  const startedAt = performance.now();
  try {
    const { stdout } = await execFileAsync('where.exe', [toolName], { encoding: 'utf8' });
    const previousPath = agyExecutable;
    agyExecutable = stdout.split(/\r?\n/)[0];
    diagnostics.log('executable_resolved', { tool: toolName, path: agyExecutable, previousPath: previousPath ?? null, reason, lookupMilliseconds: Math.round(performance.now() - startedAt) });
  } catch (error) {
    diagnostics.warn('executable_lookup_failed', { tool: toolName, cachedPath: agyExecutable ?? null, reason, failure: String(error), lookupMilliseconds: Math.round(performance.now() - startedAt), action: 'agy launches are refused until a later launch finds agy on PATH' });
  }
}

function findAgyExecutable(): string {
  if (agyExecutable === undefined || !existsSync(agyExecutable)) {
    const missingPath = agyExecutable;
    void lookUpAgyExecutable(missingPath === undefined ? 'a launch found no cached agy path' : `the cached path ${missingPath} no longer exists`);
    throw new Error(`The agy executable ${missingPath ?? '(not found at startup)'} is not available. It is being looked up on PATH again; retry the launch.`);
  }

  return agyExecutable;
}

export const agySource: SessionSource = {
  tool: toolName,

  async listSessions() {
    return [];
  },

  async readTranscript() {
    return emptyTranscript;
  },

  async readAgentTranscript() {
    return emptyTranscript;
  },

  newChatCommand(args: string[]) {
    return { file: findAgyExecutable(), args };
  },

  resumeCommand(sessionId: string) {
    return { file: findAgyExecutable(), args: ['--conversation', sessionId] };
  },
};
