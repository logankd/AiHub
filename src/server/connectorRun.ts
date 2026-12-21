import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOnlyToolNames } from './connectorHook.ts';
import type { ConnectorPlan, ConnectorPlanCall, HookLogLine } from './connectorHook.ts';
import * as diagnostics from './diagnostics.ts';
import { buildSessionStartWaitHook, headlessBaseArgs, parseStream, runHeadlessClaude, toShellPath } from './headlessRun.ts';
import { redactSecrets } from './redact.ts';
import { describeToolResultShape, readToolResultText } from './toolResultText.ts';

export interface ConnectorRunOptions {
  calls: ConnectorPlanCall[];
  runId: string;
  executable: string;
  executableArgs?: string[];
  timeoutMilliseconds?: number;
  maximumAttempts?: number;
  stage?: number;
  cuts?: { oneTurn?: boolean };
}

export interface ConnectorCallFailure {
  callId: string;
  failure: 'tool_error' | 'hook_missing';
}

export interface ConnectorRunResult {
  results: Map<string, string>;
  missingCallIds: string[];
  failures: ConnectorCallFailure[];
  attempts: number;
  costUsd: number;
  durationMs: number;
  terminalReason: string;
  deniedTools: string[];
}

export const connectorTimeoutMilliseconds = 90000;
export const connectorMaximumAttempts = 2;

const connectorFolderPrefix = 'aihub-connector-';
const hookScriptPath = join(import.meta.dirname, '..', '..', 'scripts', 'connector-hook.ts');

function pickUsageNumbers(usage: Record<string, any> | undefined): Record<string, number> | null {
  if (usage === undefined || usage === null) {
    return null;
  }

  return {
    input_tokens: Number(usage.input_tokens ?? 0),
    output_tokens: Number(usage.output_tokens ?? 0),
    cache_creation_input_tokens: Number(usage.cache_creation_input_tokens ?? 0),
    cache_read_input_tokens: Number(usage.cache_read_input_tokens ?? 0),
  };
}

function pickModelUsageNumbers(modelUsage: Record<string, Record<string, any>> | undefined): Record<string, Record<string, number>> | null {
  if (modelUsage === undefined || modelUsage === null) {
    return null;
  }

  return Object.fromEntries(Object.entries(modelUsage).map(([modelName, usage]) => [modelName, Object.fromEntries(Object.entries(usage).filter(([, value]) => typeof value === 'number')) as Record<string, number>]));
}

function projectStreamLine(line: string): Record<string, unknown> {
  let message: Record<string, any>;
  try {
    message = JSON.parse(line);
  } catch {
    return { type: 'invalid_line' };
  }

  const content: Record<string, any>[] = message.message?.content ?? [];
  if (message.type === 'assistant') {
    return {
      type: 'assistant',
      toolUses: content.filter(block => block.type === 'tool_use').map(block => ({ id: block.id, name: block.name })),
      textBlockCount: content.filter(block => block.type === 'text').length,
      usage: pickUsageNumbers(message.message?.usage),
    };
  }

  if (message.type === 'user') {
    return {
      type: 'user',
      toolResults: content.filter(block => block.type === 'tool_result').map(block => ({ tool_use_id: block.tool_use_id, is_error: block.is_error === true, characters: (describeToolResultShape(block.content) === 'object' ? JSON.stringify(block.content) : readToolResultText(block.content)).length })),
    };
  }

  if (message.type === 'result') {
    return {
      type: 'result',
      subtype: message.subtype,
      is_error: message.is_error,
      terminal_reason: message.terminal_reason,
      num_turns: message.num_turns,
      total_cost_usd: message.total_cost_usd,
      duration_ms: message.duration_ms,
      usage: pickUsageNumbers(message.usage),
      modelUsage: pickModelUsageNumbers(message.modelUsage),
      permission_denials: (message.permission_denials ?? []).map((denial: Record<string, any>) => ({ tool_name: denial.tool_name })),
    };
  }

  return { type: message.type, subtype: message.subtype };
}

let connectorRunSequence = 0;

function saveConnectorStream(stdout: string, runId: string, stage: number, attempt: number, runSequence: number): void {
  const path = join(diagnostics.logFolder(), `connector-run-${new Date().toISOString().slice(0, 10)}-${runId}-stage-${stage}-attempt-${attempt}-run-${runSequence}.jsonl`);
  const projection = stdout
    .split(/\r?\n/)
    .filter(streamLine => streamLine.trim() !== '')
    .map(streamLine => JSON.stringify(projectStreamLine(streamLine)))
    .join('\n');
  const redactedProjection = redactSecrets(projection);
  mkdirSync(diagnostics.logFolder(), { recursive: true });
  writeFileSync(path, redactedProjection);
  diagnostics.log('connector_run_stream_saved', { path, bytes: Buffer.byteLength(redactedProjection), stdoutBytes: Buffer.byteLength(stdout), attempt, runId, stage, runSequence, meaning: 'runSequence is unique per connector run in this server process, so two runs of one stage (drive reads, gmail threads) keep separate files' });
}

function buildConnectorSettings(planPath: string): object {
  const hookCommand = `node "${toShellPath(hookScriptPath)}" "${toShellPath(planPath)}"`;
  return {
    hooks: {
      SessionStart: buildSessionStartWaitHook(),
      PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: hookCommand }] }],
      PostToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: hookCommand }] }],
      PostToolUseFailure: [{ matcher: '.*', hooks: [{ type: 'command', command: hookCommand }] }],
    },
  };
}

function buildConnectorArgs(calls: ConnectorPlanCall[]): string[] {
  const plannedTools = [...new Set(calls.map(call => call.tool))];
  return ['-p', '--allowedTools', ...plannedTools, ...headlessBaseArgs, '--no-session-persistence'];
}

function buildConnectorPrompt(calls: ConnectorPlanCall[], isOneTurn: boolean): string {
  const callLines = calls.map((call, index) => `${index + 1}. ${call.tool} with arguments ${JSON.stringify(call.pinnedInput)}`);
  if (isOneTurn) {
    return `Call all of these tools in one message, in parallel, each once, with exactly these arguments:\n${callLines.join('\n')}\nCall no other tool.`;
  }

  return `Call these tools once each, in this order, with exactly these arguments:\n${callLines.join('\n')}\nMake one tool call per message and wait for its result.\nCall no other tool.`;
}

export function sweepStaleConnectorFolders(now: Date, leaseMilliseconds: number): number {
  const staleNames = readdirSync(tmpdir()).filter(name => name.startsWith(connectorFolderPrefix) && now.getTime() - statSync(join(tmpdir(), name)).mtimeMs > leaseMilliseconds);
  for (const name of staleNames) {
    rmSync(join(tmpdir(), name), { recursive: true, force: true });
  }

  if (staleNames.length > 0) {
    diagnostics.log('connector_folders_swept', { count: staleNames.length, leaseMilliseconds });
  }

  return staleNames.length;
}

export async function connectorRun(options: ConnectorRunOptions): Promise<ConnectorRunResult> {
  const refusedTools = options.calls.filter(call => !readOnlyToolNames.includes(call.tool)).map(call => call.tool);
  if (refusedTools.length > 0) {
    throw new Error(`connectorRun refuses tools outside readOnlyToolNames: ${refusedTools.join(', ')}. Plan only read-only connector tools.`);
  }

  const timeoutMilliseconds = options.timeoutMilliseconds ?? connectorTimeoutMilliseconds;
  const maximumAttempts = options.maximumAttempts ?? connectorMaximumAttempts;
  const runFolder = mkdtempSync(join(tmpdir(), connectorFolderPrefix));
  const resultFolder = join(runFolder, 'results');
  mkdirSync(resultFolder);
  const planPath = join(runFolder, 'plan.json');
  connectorRunSequence += 1;
  const runSequence = connectorRunSequence;
  const results = new Map<string, string>();
  const failureByCallId = new Map<string, 'tool_error' | 'hook_missing'>();
  const deniedTools = new Set<string>();
  let attempts = 0;
  let costUsd = 0;
  let durationMs = 0;
  let terminalReason = 'no_result';
  try {
    for (let attempt = 1; attempt <= maximumAttempts; attempt++) {
      const pendingCalls = options.calls.filter(call => !results.has(call.callId));
      if (pendingCalls.length === 0) {
        break;
      }

      attempts = attempt;
      const logPath = join(runFolder, `hook-log-attempt-${attempt}.jsonl`);
      const plan: ConnectorPlan = { runId: options.runId, attempt, resultFolder, logPath, calls: pendingCalls };
      writeFileSync(planPath, JSON.stringify(plan));
      const args = buildConnectorArgs(pendingCalls);
      diagnostics.log('connector_run_spawn', {
        runId: options.runId,
        attempt,
        file: options.executable,
        args,
        callCount: pendingCalls.length,
        tools: pendingCalls.map(call => call.tool),
        timeoutMilliseconds,
        cuts: options.cuts ?? null,
      });
      const startedAt = Date.now();
      const runResult = await runHeadlessClaude({
        executable: options.executable,
        executableArgs: options.executableArgs,
        args,
        settings: buildConnectorSettings(planPath),
        prompt: buildConnectorPrompt(pendingCalls, options.cuts?.oneTurn === true),
        timeoutMilliseconds,
        runFolder,
        extraEnv: { MAX_MCP_OUTPUT_TOKENS: '200000' },
      });
      const attemptMilliseconds = Date.now() - startedAt;

      const stage = options.stage ?? 1;
      saveConnectorStream(runResult.stdout, options.runId, stage, attempt, runSequence);
      const parsedStream = parseStream(runResult.stdout);
      const hookLogLines: HookLogLine[] = existsSync(logPath)
        ? readFileSync(logPath, 'utf8')
            .split('\n')
            .filter(hookLine => hookLine.trim() !== '')
            .map(hookLine => JSON.parse(hookLine))
        : [];
      const streamToolUseIdsByTool = new Map<string, string[]>();
      for (const toolUse of parsedStream.toolUses) {
        streamToolUseIdsByTool.set(toolUse.name, [...(streamToolUseIdsByTool.get(toolUse.name) ?? []), toolUse.id]);
      }

      const hookFailedCallIds = new Set(hookLogLines.filter(hookLine => hookLine.failure === 'tool_error').map(hookLine => hookLine.callId));
      for (const call of pendingCalls) {
        const resultPath = join(resultFolder, `${call.callId}.txt`);
        const streamToolUseId = streamToolUseIdsByTool.get(call.tool)?.shift();
        if (existsSync(resultPath)) {
          results.set(call.callId, readFileSync(resultPath, 'utf8'));
          failureByCallId.delete(call.callId);
        } else if (hookFailedCallIds.has(call.callId) || (streamToolUseId !== undefined && parsedStream.toolResults.get(streamToolUseId)?.isError === true)) {
          failureByCallId.set(call.callId, 'tool_error');
        } else {
          failureByCallId.set(call.callId, 'hook_missing');
        }
      }

      for (const hookLine of hookLogLines.filter(hookLine => hookLine.event === 'pre' && hookLine.decision === 'deny')) {
        deniedTools.add(String(hookLine.tool));
      }

      for (const denial of parsedStream.resultMessage?.permission_denials ?? []) {
        deniedTools.add(String(denial.tool_name));
      }

      const attemptCostUsd: number = parsedStream.resultMessage?.total_cost_usd ?? 0;
      costUsd += attemptCostUsd;
      durationMs += attemptMilliseconds;
      terminalReason = runResult.isTimedOut ? 'timed_out' : String(parsedStream.resultMessage?.terminal_reason ?? 'no_result');
      diagnostics.log('connector_run_exit', {
        runId: options.runId,
        stage,
        attempt,
        runSequence,
        numTurns: parsedStream.resultMessage?.num_turns ?? null,
        usage: pickUsageNumbers(parsedStream.resultMessage?.usage),
        exitCode: runResult.exitCode,
        isTimedOut: runResult.isTimedOut,
        callCount: pendingCalls.length,
        resultCount: results.size,
        missingCount: options.calls.filter(call => !results.has(call.callId)).length,
        costUsd: attemptCostUsd,
        durationMs: attemptMilliseconds,
        terminalReason,
        hookLogLines,
        stderrLength: runResult.stderr.length,
        stdoutBytes: runResult.stdout.length,
        invalidLineCount: parsedStream.invalidLineCount,
      });
    }

    const missingCallIds = options.calls.filter(call => !results.has(call.callId)).map(call => call.callId);
    return {
      results,
      missingCallIds,
      failures: missingCallIds.map(callId => ({ callId, failure: failureByCallId.get(callId)! })),
      attempts,
      costUsd,
      durationMs,
      terminalReason,
      deniedTools: [...deniedTools],
    };
  } finally {
    rmSync(runFolder, { recursive: true, force: true });
  }
}
