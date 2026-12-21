import { appendFileSync, closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolResultShape } from '../src/server/toolResultText.ts';

const lockRetryMilliseconds = 20;
const lockTimeoutMilliseconds = 5000;

function acquireLock(lockPath: string): boolean {
  const deadline = Date.now() + lockTimeoutMilliseconds;
  while (true) {
    try {
      closeSync(openSync(lockPath, 'wx'));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || Date.now() >= deadline) {
        return false;
      }

      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, lockRetryMilliseconds);
    }
  }
}

const [planPath] = process.argv.slice(2);
const stdinText = readFileSync(0, 'utf8');
let eventName = 'PreToolUse';
let logPath: string | undefined;
let lockPath: string | undefined;
let isLockHeld = false;
try {
  const hookInput = JSON.parse(stdinText);
  eventName = hookInput.hook_event_name;
  const plan = JSON.parse(readFileSync(planPath, 'utf8'));
  logPath = plan.logPath;
  const { decidePreToolUse, decidePostToolUse } = await import('../src/server/connectorHook.ts');
  const { describeToolResultShape, readToolResultText } = await import('../src/server/toolResultText.ts');
  lockPath = `${plan.logPath}.lock`;
  isLockHeld = acquireLock(lockPath);
  if (!isLockHeld) {
    appendFileSync(plan.logPath, `${JSON.stringify({ event: 'error', decision: 'lock_timeout' })}\n`);
  }

  const hookLogLines = existsSync(plan.logPath)
    ? readFileSync(plan.logPath, 'utf8')
        .split('\n')
        .filter(hookLine => hookLine.trim() !== '')
        .map(hookLine => JSON.parse(hookLine))
    : [];

  if (eventName === 'PreToolUse') {
    const decision = decidePreToolUse(hookInput.tool_name, plan, hookLogLines, hookInput.tool_input);
    appendFileSync(plan.logPath, `${JSON.stringify({ event: 'pre', callId: decision.callId, toolUseId: hookInput.tool_use_id, tool: hookInput.tool_name, decision: decision.decision })}\n`);
    process.stdout.write(JSON.stringify(decision.output));
  } else {
    const decision = decidePostToolUse(hookInput, plan, hookLogLines);
    const isFailure = eventName === 'PostToolUseFailure';
    let characters = 0;
    let shape: ToolResultShape | undefined;
    if (decision.callId !== undefined && !isFailure) {
      shape = describeToolResultShape(hookInput.tool_response);
      const resultText = shape === 'object' ? JSON.stringify(hookInput.tool_response) : readToolResultText(hookInput.tool_response);
      characters = resultText.length;
      writeFileSync(join(plan.resultFolder, `${decision.callId}.txt`), resultText);
    }

    appendFileSync(
      plan.logPath,
      `${JSON.stringify({ event: 'post', callId: decision.callId, tool: hookInput.tool_name, decision: isFailure ? 'failed' : 'recorded', isError: isFailure, characters, failure: isFailure ? 'tool_error' : undefined, shape })}\n`,
    );
    process.stdout.write(JSON.stringify(decision.output));
  }
} catch {
  if (eventName === 'PreToolUse') {
    process.stderr.write('hook_failed');
    process.exitCode = 2;
  } else {
    if (logPath !== undefined) {
      appendFileSync(logPath, `${JSON.stringify({ event: 'error', decision: 'hook_error' })}\n`);
    }

    process.stderr.write('hook_error');
  }
} finally {
  if (isLockHeld && lockPath !== undefined) {
    try {
      unlinkSync(lockPath);
    } catch {
      process.stderr.write('lock_release_failed');
    }
  }
}
