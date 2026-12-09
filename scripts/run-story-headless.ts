import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Starts a headless `claude -p "/run-story <args>"` with the tools a headless run cannot ask approval for.
//
// Usage, from the repo the story runs in:
//   node <AiHub>/scripts/run-story-headless.ts [--model <model>] <story-id> [run-story args...]
//
// Without --allowedTools a headless run stops at step 0 and logs nothing (F3). Every other tool still
// follows the user's settings, so a step that needs one more permission stops there instead of running unchecked.
const usage = 'Usage: node scripts/run-story-headless.ts [--model <model>] <story-id> [run-story args...]';
const aihubToolNames = ['aihub_status', 'log_event', 'launch_agent', 'agent_status', 'handoff', 'register_agent', 'link_agent', 'read_inbox', 'message_agent', 'answer_request'];
const checkScriptPath = resolve(dirname(fileURLToPath(import.meta.url)), 'check-aihub.ts').replaceAll('\\', '/');

const argumentList = process.argv.slice(2);
let model: string | undefined;
if (argumentList[0] === '--model') {
  model = argumentList[1];
  argumentList.splice(0, 2);
}

if (argumentList.length === 0 || model === '' || argumentList.some((argument) => argument.includes('"'))) {
  console.error(usage);
  process.exit(2);
}

const allowedTools = [
  ...aihubToolNames.map((name) => `mcp__aihub__${name}`),
  'Write',
  'Edit',
  `Bash(node ${checkScriptPath} *)`,
];
const claudeArgs = ['-p', `/run-story ${argumentList.join(' ')}`, '--allowedTools', allowedTools.join(',')];
if (model !== undefined) {
  claudeArgs.push('--model', model);
}

console.error(`run-story-headless: claude ${claudeArgs.map((argument) => JSON.stringify(argument)).join(' ')}`);
console.error(`run-story-headless: cwd ${process.cwd()}`);
const child = spawn('claude', claudeArgs, { stdio: 'inherit', shell: false });
child.on('error', (error) => {
  console.error(`run-story-headless: could not start claude: ${error.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  console.error(`run-story-headless: claude exited with code ${code} signal ${signal}`);
  process.exit(code ?? 1);
});
