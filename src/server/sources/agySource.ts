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
const shellToolName = 'pwsh';
let agyExecutable: string | undefined;
let shellExecutable: string | undefined;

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

  const shellStartedAt = performance.now();
  try {
    const { stdout } = await execFileAsync('where.exe', [shellToolName], { encoding: 'utf8' });
    const previousPath = shellExecutable;
    shellExecutable = stdout.split(/\r?\n/)[0];
    diagnostics.log('executable_resolved', { tool: shellToolName, path: shellExecutable, previousPath: previousPath ?? null, reason: `${reason} (agy chats start inside ${shellToolName})`, lookupMilliseconds: Math.round(performance.now() - shellStartedAt) });
  } catch (error) {
    diagnostics.warn('executable_lookup_failed', { tool: shellToolName, cachedPath: shellExecutable ?? null, reason, failure: String(error), lookupMilliseconds: Math.round(performance.now() - shellStartedAt), action: 'agy launches are refused until a later launch finds pwsh on PATH' });
  }
}

// The cached path of `name`, or a thrown error that starts a fresh PATH lookup so the next launch can succeed.
function findExecutable(name: string, cachedPath: string | undefined): string {
  if (cachedPath === undefined || !existsSync(cachedPath)) {
    void lookUpAgyExecutable(cachedPath === undefined ? `a launch found no cached ${name} path` : `the cached path ${cachedPath} no longer exists`);
    throw new Error(`The ${name} executable ${cachedPath ?? '(not found at startup)'} is not available. It is being looked up on PATH again; retry the launch.`);
  }

  return cachedPath;
}

function quoteForPowerShell(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

// agy run straight from its exe, so the terminal ends when agy exits. Visible run-story agents need this:
// their onExit hook collects the output, which a shell left open by agyInShellCommand would never trigger.
export function agyDirectCommand(agyArgs: string[]) {
  return { file: findExecutable(toolName, agyExecutable), args: agyArgs };
}

// agy starts inside a PowerShell, as if `agy` was typed at a prompt: the user's profile and PATH are loaded,
// and when agy exits the tab stays open at a prompt in the same folder instead of closing.
function agyInShellCommand(agyArgs: string[]) {
  const shellPath = findExecutable(shellToolName, shellExecutable);
  const agyPath = findExecutable(toolName, agyExecutable);
  const typedLine = ['&', quoteForPowerShell(agyPath), ...agyArgs.map(quoteForPowerShell)].join(' ');
  diagnostics.detail('agy_shell_command_built', { shellPath, agyPath, agyArgs, typedLine, meaning: 'the line pwsh runs as if typed at its prompt; -NoExit keeps the shell open after agy exits' });
  return { file: shellPath, args: ['-NoLogo', '-NoExit', '-Command', typedLine] };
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
    return agyInShellCommand(args);
  },

  resumeCommand(sessionId: string) {
    return agyInShellCommand(['--conversation', sessionId]);
  },
};
