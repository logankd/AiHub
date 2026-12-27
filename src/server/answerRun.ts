import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as diagnostics from './diagnostics.ts';
import { headlessBaseArgs, parseAgyJsonOutput, parseStream, runHeadlessAgy, runHeadlessClaude } from './headlessRun.ts';

interface AnswerRunOptions {
  prompt: string;
  runId: string;
  executable: string;
  executableArgs?: string[];
  timeoutMilliseconds?: number;
  extraEnv?: Record<string, string>;
}

export interface AnswerRunResult {
  text: string;
  costUsd: number;
  durationMs: number;
  terminalReason: string;
  toolAttemptCount: number;
  mcpServerCount: number;
}

const answerTimeoutMilliseconds = 60000;

const answerFolderPrefix = 'aihub-answer-';
const answerArgs = ['-p', ...headlessBaseArgs, '--strict-mcp-config', '--no-session-persistence'];
const answerSettings = { hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'node -e "process.exit(2)"' }] }] } };

export async function answerRun(options: AnswerRunOptions): Promise<AnswerRunResult> {
  const timeoutMilliseconds = options.timeoutMilliseconds ?? answerTimeoutMilliseconds;
  const runFolder = mkdtempSync(join(tmpdir(), answerFolderPrefix));
  try {
    diagnostics.log('answer_run_spawn', {
      runId: options.runId,
      file: options.executable,
      args: answerArgs,
      promptCharacters: options.prompt.length,
      extraEnvNames: Object.keys(options.extraEnv ?? {}),
      timeoutMilliseconds,
    });
    const startedAt = Date.now();
    const runResult = await runHeadlessClaude({
      executable: options.executable,
      executableArgs: options.executableArgs,
      args: answerArgs,
      settings: answerSettings,
      prompt: options.prompt,
      timeoutMilliseconds,
      runFolder,
      extraEnv: options.extraEnv,
    });
    const durationMs = Date.now() - startedAt;

    const parsedStream = parseStream(runResult.stdout);
    let mcpServerCount = 0;
    for (const line of runResult.stdout.split(/\r?\n/).filter(streamLine => streamLine.trim() !== '')) {
      let message: Record<string, any>;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }

      if (message.type === 'system' && message.subtype === 'init') {
        mcpServerCount = Array.isArray(message.mcp_servers) ? message.mcp_servers.length : 0;
      }
    }

    const resultText = parsedStream.resultMessage?.result;
    const text = typeof resultText === 'string' ? resultText : '';
    const permissionDenialCount: number = (parsedStream.resultMessage?.permission_denials ?? []).length;
    const toolAttemptCount = parsedStream.toolUses.length + permissionDenialCount;
    const costUsd: number = parsedStream.resultMessage?.total_cost_usd ?? 0;
    const terminalReason = runResult.isTimedOut ? 'timed_out' : String(parsedStream.resultMessage?.terminal_reason ?? 'no_result');
    diagnostics.log('answer_run_exit', {
      runId: options.runId,
      exitCode: runResult.exitCode,
      isTimedOut: runResult.isTimedOut,
      terminalReason,
      costUsd,
      durationMs,
      textCharacters: text.length,
      toolUseCount: parsedStream.toolUses.length,
      toolUseNames: parsedStream.toolUses.map(toolUse => toolUse.name),
      permissionDenialCount,
      toolAttemptCount,
      mcpServerCount,
      stderrLength: runResult.stderr.length,
      stdoutBytes: runResult.stdout.length,
      invalidLineCount: parsedStream.invalidLineCount,
    });
    return { text, costUsd, durationMs, terminalReason, toolAttemptCount, mcpServerCount };
  } finally {
    rmSync(runFolder, { recursive: true, force: true });
  }
}

export async function answerRunWithAgy(options: AnswerRunOptions & { model?: string; effort?: string }): Promise<AnswerRunResult> {
  const timeoutMilliseconds = options.timeoutMilliseconds ?? answerTimeoutMilliseconds;
  const runFolder = mkdtempSync(join(tmpdir(), answerFolderPrefix));
  try {
    diagnostics.log('answer_run_agy_spawn', {
      runId: options.runId,
      file: options.executable,
      model: options.model ?? null,
      effort: options.effort ?? 'low',
      promptCharacters: options.prompt.length,
      timeoutMilliseconds,
    });
    const startedAt = Date.now();
    const runResult = await runHeadlessAgy({
      executable: options.executable,
      executableArgs: options.executableArgs,
      prompt: options.prompt,
      model: options.model,
      effort: options.effort ?? 'low',
      timeoutMilliseconds,
      runFolder,
      extraEnv: options.extraEnv,
    });
    const durationMs = Date.now() - startedAt;
    const parsed = parseAgyJsonOutput(runResult.stdout);
    const text = parsed?.response ?? '';
    const terminalReason = runResult.isTimedOut ? 'timed_out' : (parsed?.status ?? (runResult.exitCode === 0 ? 'SUCCESS' : `exit_${runResult.exitCode}`));
    diagnostics.log('answer_run_agy_exit', {
      runId: options.runId,
      exitCode: runResult.exitCode,
      isTimedOut: runResult.isTimedOut,
      terminalReason,
      durationMs,
      textCharacters: text.length,
      stderrLength: runResult.stderr.length,
      stdoutBytes: runResult.stdout.length,
    });
    return { text, costUsd: 0, durationMs, terminalReason, toolAttemptCount: 0, mcpServerCount: 0 };
  } finally {
    rmSync(runFolder, { recursive: true, force: true });
  }
}
