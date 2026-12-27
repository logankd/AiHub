import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as diagnostics from './diagnostics.ts';

export interface HeadlessRunOptions {
  executable: string;
  executableArgs?: string[];
  args: string[];
  settings: object;
  prompt: string;
  timeoutMilliseconds: number;
  runFolder: string;
  extraEnv?: Record<string, string>;
  onStdinError?: (error: Error) => void;
}

export interface HeadlessRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  isTimedOut: boolean;
}

export interface ParsedStream {
  toolUses: { id: string; name: string }[];
  toolResults: Map<string, { isError: boolean; content: unknown }>;
  resultMessage?: Record<string, any>;
  invalidLineCount: number;
}

export const headlessBaseArgs = ['--model', 'haiku', '--tools', '', '--permission-mode', 'dontAsk', '--output-format', 'stream-json', '--verbose', '--disable-slash-commands'];

export const connectorStartDelayMilliseconds = 4000;

const keptEnvNames =['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN'];
const liveChildren = new Set<ChildProcess>();

export function toShellPath(path: string): string {
  return path.replaceAll('\\', '/');
}

export function buildSessionStartWaitHook(): object[] {
  return [{ hooks: [{ type: 'command', command: `node -e "setTimeout(()=>{},${connectorStartDelayMilliseconds})"` }] }];
}

export function killLiveHeadlessChildren(reason: string): number {
  const killedPids = [...liveChildren].map(child => child.pid);
  for (const child of liveChildren) {
    child.kill();
  }

  diagnostics.log('headless_children_killed', { reason, count: killedPids.length, pids: killedPids });
  return killedPids.length;
}

export function parseStream(stdout: string): ParsedStream {
  const parsedStream: ParsedStream = { toolUses: [], toolResults: new Map(), invalidLineCount: 0 };

  for (const line of stdout.split(/\r?\n/).filter(streamLine => streamLine.trim() !== '')) {
    let message: Record<string, any>;
    try {
      message = JSON.parse(line);
    } catch {
      parsedStream.invalidLineCount++;
      continue;
    }

    const content: Record<string, any>[] = message.message?.content ?? [];
    if (message.type === 'assistant') {
      for (const block of content.filter(contentBlock => contentBlock.type === 'tool_use')) {
        parsedStream.toolUses.push({ id: block.id, name: block.name });
      }
    }

    if (message.type === 'user') {
      for (const block of content.filter(contentBlock => contentBlock.type === 'tool_result')) {
        parsedStream.toolResults.set(block.tool_use_id, { isError: block.is_error === true, content: block.content });
      }
    }

    if (message.type === 'result') {
      parsedStream.resultMessage = message;
    }
  }

  return parsedStream;
}

export interface HeadlessAgyOptions {
  executable: string;
  executableArgs?: string[];
  prompt: string;
  model?: string;
  effort?: string;
  timeoutMilliseconds: number;
  runFolder: string;
  extraEnv?: Record<string, string>;
}

export interface ParsedAgyJsonOutput {
  response: string;
  status: string;
  conversationId?: string;
  durationSeconds?: number;
  numTurns?: number;
}

export function parseAgyJsonOutput(stdout: string): ParsedAgyJsonOutput | undefined {
  const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('{'));
  for (let index = lines.length - 1; index >= 0; index--) {
    try {
      const parsed = JSON.parse(lines[index]) as Record<string, unknown>;
      if (typeof parsed.response === 'string' || typeof parsed.status === 'string') {
        return {
          response: typeof parsed.response === 'string' ? parsed.response : '',
          status: typeof parsed.status === 'string' ? parsed.status : 'UNKNOWN',
          conversationId: typeof parsed.conversation_id === 'string' ? parsed.conversation_id : undefined,
          durationSeconds: typeof parsed.duration_seconds === 'number' ? parsed.duration_seconds : undefined,
          numTurns: typeof parsed.num_turns === 'number' ? parsed.num_turns : undefined,
        };
      }
    } catch {
      continue;
    }
  }

  return undefined;
}

export async function runHeadlessAgy(options: HeadlessAgyOptions): Promise<HeadlessRunResult> {
  const childEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      childEnv[name] = value;
    }
  }

  Object.assign(childEnv, options.extraEnv);
  const args = [
    ...(options.executableArgs ?? []),
    '--output-format',
    'json',
    '--disable-slash-commands',
    '--effort',
    options.effort ?? 'low',
    ...(options.model !== undefined ? ['--model', options.model] : []),
    '-p',
    options.prompt,
  ];
  let timer: NodeJS.Timeout | undefined;
  try {
    const child = spawn(options.executable, args, { cwd: options.runFolder, env: childEnv, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    liveChildren.add(child);
    child.once('close', () => {
      liveChildren.delete(child);
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => {
      stdout += chunk;
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });

    let isTimedOut = false;
    timer = setTimeout(() => {
      isTimedOut = true;
      child.kill();
    }, options.timeoutMilliseconds);
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve(code));
    });

    return { stdout, stderr, exitCode, isTimedOut };
  } finally {
    clearTimeout(timer);
  }
}

export async function runHeadlessClaude(options: HeadlessRunOptions): Promise<HeadlessRunResult> {
  const settingsPath = join(options.runFolder, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify(options.settings));
  const childEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && (keptEnvNames.includes(name) || (name !== 'CLAUDECODE' && !name.startsWith('CLAUDE_')))) {
      childEnv[name] = value;
    }
  }

  Object.assign(childEnv, options.extraEnv);
  const args = [...(options.executableArgs ?? []), ...options.args, '--settings', settingsPath, '--setting-sources', 'project'];
  let timer: NodeJS.Timeout | undefined;
  try {
    const child = spawn(options.executable, args, { cwd: options.runFolder, env: childEnv, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    liveChildren.add(child);
    child.once('close', () => {
      liveChildren.delete(child);
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => {
      stdout += chunk;
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    child.stdin.on('error', error => {
      if (options.onStdinError !== undefined) {
        options.onStdinError(error);
        return;
      }

      diagnostics.warn('headless_stdin_failed', { errorCode: (error as NodeJS.ErrnoException).code, action: 'the prompt may not have reached claude; its exit and stdout still decide the verdict' });
    });
    child.stdin.end(options.prompt);

    let isTimedOut = false;
    timer = setTimeout(() => {
      isTimedOut = true;
      child.kill();
    }, options.timeoutMilliseconds);
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve(code));
    });

    return { stdout, stderr, exitCode, isTimedOut };
  } finally {
    clearTimeout(timer);
  }
}
