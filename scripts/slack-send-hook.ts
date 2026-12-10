import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { decideSlackHook } from '../src/server/slackSendHook.ts';
import type { SlackSendPlan } from '../src/server/slackSendHook.ts';

const [planPath, logPath] = process.argv.slice(2);
const plan = JSON.parse(readFileSync(planPath, 'utf8')) as SlackSendPlan;
const hookInput = JSON.parse(readFileSync(0, 'utf8')) as { tool_name: string };
const sendCountSoFar = existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n').filter(line => line.trim() !== '').length : 0;

const decision = decideSlackHook(hookInput.tool_name, plan, sendCountSoFar);
if (decision.forcedSend !== undefined) {
  appendFileSync(logPath, `${JSON.stringify(decision.forcedSend)}\n`);
}

process.stdout.write(JSON.stringify(decision.output));
