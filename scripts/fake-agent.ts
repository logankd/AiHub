export const fakeAgentModes = ['sleep', 'throw', 'die'] as const;

export type FakeAgentMode = typeof fakeAgentModes[number];

export interface FakeAgentPlan {
  mode: FakeAgentMode;
  seconds: number;
  source: typeof promptDirectiveSource | 'default';
}

export interface FakeCommand {
  executable: string;
  args: string[];
  loggedArgs: string[];
  stdin: string | undefined;
}

const livePort = '4317';
const promptDirectiveSource = 'prompt directive';
export const defaultFakeSeconds: Record<FakeAgentMode, number> = { sleep: 600, throw: 0, die: 5 };
export const maximumSleepSeconds = 3600;
const directivePattern = /^fake-agent:\s*(\S+)(?:\s+(\S+))?\s*$/i;

const childScript = [
  'const seconds = Number(process.argv[1]);',
  'setTimeout(() => {',
  '  const result = `fake agent finished after ${seconds} s; no model was called`;',
  '  console.log(JSON.stringify({ is_error: false, result, permission_denials: [], usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, modelUsage: {}, total_cost_usd: 0 }));',
  '  process.exit(0);',
  '}, seconds * 1000);',
].join('\n');

export function readFakeAgentPlan(env: NodeJS.ProcessEnv, prompt: string): FakeAgentPlan | undefined {
  const flag = env.AIHUB_FAKE_AGENT;
  if (flag === undefined || flag === '') {
    return undefined;
  }

  if (env.AIHUB_PORT === undefined || env.AIHUB_PORT === livePort) {
    throw new Error(`fake agent refused on the live port: AIHUB_FAKE_AGENT is set and AIHUB_PORT is ${env.AIHUB_PORT ?? 'unset'}; only a snapshot server may run a fake agent`);
  }

  if (flag !== '1') {
    throw new Error(`fake agent refused: AIHUB_FAKE_AGENT must be 1, not "${flag}"`);
  }

  const firstLine = prompt.split(/\r?\n/).map(line => line.trim()).find(line => line !== '');
  if (firstLine === undefined || !/^fake-agent:/i.test(firstLine)) {
    return { mode: 'sleep', seconds: defaultFakeSeconds.sleep, source: 'default' };
  }

  const match = directivePattern.exec(firstLine);
  if (match === null) {
    throw new Error(`fake agent refused: the directive "${firstLine}" is malformed; use "fake-agent: sleep [seconds]", "fake-agent: throw" or "fake-agent: die [seconds]"`);
  }

  const mode = match[1].toLowerCase();
  if (!(fakeAgentModes as readonly string[]).includes(mode)) {
    throw new Error(`fake agent refused: mode "${match[1]}" is not one of ${fakeAgentModes.join(', ')}`);
  }

  const secondsText = match[2];
  if (secondsText !== undefined && !/^\d+$/.test(secondsText)) {
    throw new Error(`fake agent refused: seconds "${secondsText}" is not a whole number`);
  }

  if (mode === 'throw') {
    if (secondsText !== undefined) {
      throw new Error('fake agent refused: mode throw takes no seconds');
    }

    return { mode: 'throw', seconds: defaultFakeSeconds.throw, source: promptDirectiveSource };
  }

  const seconds = secondsText === undefined ? defaultFakeSeconds[mode as FakeAgentMode] : Number(secondsText);
  if (seconds < 1 || seconds > maximumSleepSeconds) {
    throw new Error(`fake agent refused: ${mode} seconds ${seconds} is not from 1 to ${maximumSleepSeconds}`);
  }

  return { mode: mode as FakeAgentMode, seconds, source: promptDirectiveSource };
}

export function buildFakeCommand(plan: FakeAgentPlan): FakeCommand {
  const childSeconds = plan.mode === 'die' ? maximumSleepSeconds : plan.seconds;
  const args = ['-e', childScript, String(childSeconds)];
  return { executable: process.execPath, args, loggedArgs: ['-e', '<fake agent script>', String(childSeconds)], stdin: undefined };
}
