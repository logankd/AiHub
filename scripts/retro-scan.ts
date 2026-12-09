import { createReadStream, existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { readConfig } from '../src/server/config.ts';
import { readCost } from '../src/server/cost.ts';
import type { CostSummary } from '../src/server/cost.ts';
import { readRunEvents } from '../src/server/runLog.ts';
import { isStoryId, parseState } from '../src/server/stories.ts';

interface Prompt {
  time: string;
  waitMinutes: number;
  text: string;
}

interface Gap {
  minutes: number;
  from: string;
  to: string;
}

interface TranscriptScan {
  first: string;
  last: string;
  prompts: Prompt[];
  gaps: Gap[];
  compactionCount: number;
  firstUserText: string;
}

const usage = 'Usage: node scripts/retro-scan.ts <story> [--loose] [--session <id>]...\n'
  + '  default: only the story\'s own sessions, named by run_started and handoff lines in .scratch/<story>/runs/*.jsonl or by the Session: line of state.md\n'
  + '  --loose: every transcript that mentions .scratch/<story> (may include sessions of other work)\n'
  + '  --session <id>: only the named sessions (repeatable; overrides the two rules above)';
const sessionFlag = '--session';
const looseFlag = '--loose';
const waitFlagMinutes = 15;
const gapMinutes = 30;
const promptCharacters = 160;
const briefCharacters = 110;
const millisecondsPerMinute = 60000;
const continuedPrefix = 'This session is being continued from a previous conversation';
const ignoredPromptPrefixes = ['<system-reminder>', '<task-notification>'];
const projectsFolder = join(homedir(), '.claude', 'projects');
const totalsByModel = new Map<string, number>();
const unpricedModels = new Set<string>();
const rulesBySessionId = new Map<string, string[]>();

function keepSession(sessionId: string, rule: string): void {
  const rules = rulesBySessionId.get(sessionId) ?? [];
  if (!rules.includes(rule)) {
    rules.push(rule);
  }

  rulesBySessionId.set(sessionId, rules);
}

function textOf(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return content;
  }

  const parts = content as { type: string; text?: string }[];
  if (parts.some(part => part.type === 'tool_result')) {
    return undefined;
  }

  return parts
    .filter(part => part.type === 'text')
    .map(part => part.text)
    .join(' ');
}

function oneLine(text: string, characters: number): string {
  return text.replace(/\s+/g, ' ').slice(0, characters);
}

async function scanTranscript(transcriptPath: string): Promise<TranscriptScan> {
  const scan: TranscriptScan = { first: '', last: '', prompts: [], gaps: [], compactionCount: 0, firstUserText: '' };
  let lastAssistantTime: string | undefined;
  let lineNumber = 0;
  for await (const line of createInterface({ input: createReadStream(transcriptPath, { encoding: 'utf8' }), crlfDelay: Infinity })) {
    lineNumber += 1;
    if (line === '') {
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new Error(`${transcriptPath} line ${lineNumber} is not JSON: ${String(error)}`);
    }

    if (parsed.timestamp !== undefined) {
      scan.first = scan.first === '' ? parsed.timestamp : scan.first;
      scan.last = parsed.timestamp;
    }

    if (parsed.type === 'assistant') {
      if (lastAssistantTime !== undefined) {
        const minutes = (Date.parse(parsed.timestamp) - Date.parse(lastAssistantTime)) / millisecondsPerMinute;
        if (minutes >= gapMinutes) {
          scan.gaps.push({ minutes: Math.round(minutes), from: lastAssistantTime, to: parsed.timestamp });
        }
      }

      lastAssistantTime = parsed.timestamp;
      continue;
    }

    if (parsed.type !== 'user') {
      continue;
    }

    const text = textOf(parsed.message.content);
    if (scan.firstUserText === '' && text !== undefined) {
      scan.firstUserText = text;
    }

    if (parsed.isCompactSummary === true || (text !== undefined && text.startsWith(continuedPrefix))) {
      scan.compactionCount += 1;
      continue;
    }

    if (parsed.isMeta === true || parsed.isSidechain === true || text === undefined || ignoredPromptPrefixes.some(prefix => text.startsWith(prefix))) {
      continue;
    }

    const waitMinutes = lastAssistantTime === undefined ? 0 : (Date.parse(parsed.timestamp) - Date.parse(lastAssistantTime)) / millisecondsPerMinute;
    scan.prompts.push({ time: parsed.timestamp, waitMinutes: Math.round(waitMinutes), text: oneLine(text, promptCharacters) });
  }

  return scan;
}

function addCost(cost: CostSummary): void {
  for (const modelCost of cost.models) {
    totalsByModel.set(modelCost.model, (totalsByModel.get(modelCost.model) ?? 0) + (modelCost.costUsd ?? 0));
  }

  for (const model of cost.unpricedModels) {
    unpricedModels.add(model);
  }
}

function costByModelText(cost: CostSummary): string {
  return cost.models.map(modelCost => `${modelCost.model} $${(modelCost.costUsd ?? 0).toFixed(2)}${modelCost.costUsd === undefined ? ' (unpriced)' : ''}`).join(', ');
}

try {
  const argumentList = process.argv.slice(2);
  const isLoose = argumentList.includes(looseFlag);
  if (isLoose) {
    argumentList.splice(argumentList.indexOf(looseFlag), 1);
  }

  const sessionIds: string[] = [];
  let flagIndex = argumentList.indexOf(sessionFlag);
  while (flagIndex !== -1) {
    const sessionId = argumentList[flagIndex + 1];
    if (sessionId === undefined) {
      throw new Error(`${sessionFlag} needs a session id. ${usage}`);
    }

    sessionIds.push(sessionId);
    argumentList.splice(flagIndex, 2);
    flagIndex = argumentList.indexOf(sessionFlag);
  }

  const [storyId] = argumentList;
  if (storyId === undefined || argumentList.length > 1) {
    throw new Error(usage);
  }

  if (!isStoryId(storyId)) {
    throw new Error(`Story id "${storyId}" must match ^[a-z0-9][a-z0-9-]{0,63}$`);
  }

  const { prices, storyRoots } = (await readConfig()).config;
  const isMentionRule = isLoose && sessionIds.length === 0;
  let ruleName = 'own sessions (runs/*.jsonl run_started and handoff lines, state.md Session:)';
  if (sessionIds.length > 0) {
    ruleName = `${sessionFlag} ids`;
    for (const sessionId of sessionIds) {
      keepSession(sessionId, sessionFlag);
    }
  } else if (isMentionRule) {
    ruleName = `${looseFlag} (any transcript mentioning .scratch/${storyId})`;
  } else {
    const storyFolder = storyRoots.map(storyRoot => join(storyRoot, storyId)).find(folder => existsSync(folder));
    if (storyFolder === undefined) {
      throw new Error(`No folder ${storyId} under the story roots ${storyRoots.join(', ')}. Use ${looseFlag} to match transcripts by mention. ${usage}`);
    }

    for (const run of await readRunEvents(storyFolder)) {
      for (const event of run.events) {
        if (event.kind === 'run_started') {
          keepSession(event.sessionId, `run_started in runs/${run.runId}.jsonl`);
        }

        if (event.kind === 'handoff') {
          keepSession(event.sessionId, `handoff (old session) in runs/${run.runId}.jsonl`);
          keepSession(event.newSessionId as string, `handoff (new session) in runs/${run.runId}.jsonl`);
        }
      }
    }

    const statePath = join(storyFolder, 'state.md');
    if (existsSync(statePath)) {
      const { session } = parseState(readFileSync(statePath, 'utf8'));
      if (session !== '') {
        keepSession(session, 'Session: in state.md');
      }
    }

    console.log(`Story folder ${storyFolder}: ${rulesBySessionId.size} session id(s) named`);
  }

  const projectNames = readdirSync(projectsFolder, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  const sessionPaths: string[] = [];
  const storyPattern = new RegExp(`\\.scratch(\\\\\\\\|\\\\|/)${storyId}(?![a-z0-9-])`);
  for (const projectName of projectNames) {
    const projectFolder = join(projectsFolder, projectName);
    for (const entry of readdirSync(projectFolder, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) {
        continue;
      }

      const sessionPath = join(projectFolder, entry.name);
      const sessionId = basename(entry.name, '.jsonl');
      if (isMentionRule && storyPattern.test(readFileSync(sessionPath, 'utf8'))) {
        keepSession(sessionId, `mentions .scratch/${storyId} (${looseFlag})`);
      }

      if (rulesBySessionId.has(sessionId)) {
        sessionPaths.push(sessionPath);
      }
    }
  }

  const missingSessionIds = [...rulesBySessionId.keys()].filter(sessionId => !sessionPaths.some(sessionPath => basename(sessionPath, '.jsonl') === sessionId));
  if (missingSessionIds.length > 0 && sessionIds.length > 0) {
    throw new Error(`No transcript named ${missingSessionIds.join(', ')}.jsonl under ${projectsFolder}/*/`);
  }

  console.log(`Story ${storyId}: ${sessionPaths.length} session(s) found under ${projectsFolder} | rule: ${ruleName}`);
  for (const missingSessionId of missingSessionIds) {
    console.log(`  NO TRANSCRIPT for named session ${missingSessionId} (kept by ${rulesBySessionId.get(missingSessionId)!.join('; ')})`);
  }

  let mainTotal = 0;
  let subagentTotal = 0;
  for (const sessionPath of sessionPaths) {
    const sessionId = basename(sessionPath, '.jsonl');
    const scan = await scanTranscript(sessionPath);
    const cost = await readCost(sessionPath, 'claude', prices);
    addCost(cost);
    mainTotal += cost.costUsd ?? 0;
    console.log(`\n=== session ${sessionId} project ${basename(dirname(sessionPath))}`);
    console.log(`  kept by: ${rulesBySessionId.get(sessionId)!.join('; ')}`);
    console.log(`  ${scan.first} -> ${scan.last} | compactions ${scan.compactionCount} | main cost $${(cost.costUsd ?? 0).toFixed(2)} | ${costByModelText(cost)}`);
    for (const gap of scan.gaps) {
      console.log(`  GAP ${gap.minutes}m ${gap.from} -> ${gap.to}`);
    }

    for (const prompt of scan.prompts) {
      console.log(`  U ${prompt.time} wait=${prompt.waitMinutes}m${prompt.waitMinutes >= waitFlagMinutes ? ' WAIT' : ''} ${prompt.text}`);
    }

    const subagentFolder = join(dirname(sessionPath), sessionId, 'subagents');
    if (!existsSync(subagentFolder)) {
      continue;
    }

    let sessionSubagentTotal = 0;
    for (const fileName of readdirSync(subagentFolder).filter(name => name.endsWith('.jsonl'))) {
      const subagentPath = join(subagentFolder, fileName);
      const subagentScan = await scanTranscript(subagentPath);
      const subagentCost = await readCost(subagentPath, 'claude', prices);
      addCost(subagentCost);
      sessionSubagentTotal += subagentCost.costUsd ?? 0;
      const metaPath = join(subagentFolder, `${basename(fileName, '.jsonl')}.meta.json`);
      const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')) : {};
      const minutes = Math.round((Date.parse(subagentScan.last) - Date.parse(subagentScan.first)) / millisecondsPerMinute);
      console.log(`  A ${subagentScan.first} ${minutes}m $${(subagentCost.costUsd ?? 0).toFixed(2)} ${subagentCost.models.map(modelCost => modelCost.model).join(',')} | ${meta.description ?? ''} | ${oneLine(subagentScan.firstUserText, briefCharacters)}`);
      for (const gap of subagentScan.gaps) {
        console.log(`    GAP ${gap.minutes}m ${gap.from} -> ${gap.to}`);
      }
    }

    subagentTotal += sessionSubagentTotal;
    console.log(`  subagent total $${sessionSubagentTotal.toFixed(2)}`);
  }

  console.log(`\nTOTALS main $${mainTotal.toFixed(2)} | subagents $${subagentTotal.toFixed(2)} | overall $${(mainTotal + subagentTotal).toFixed(2)}`);
  console.log(`Per model: ${[...totalsByModel].map(([model, costUsd]) => `${model} $${costUsd.toFixed(2)}`).join(', ')}`);
  if (unpricedModels.size > 0) {
    console.log(`Unpriced models (cost counted as 0): ${[...unpricedModels].join(', ')}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
