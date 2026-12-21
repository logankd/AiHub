import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CommsRefusedError, isWaitingForPanel } from './agentComms.ts';
import type { AgentCommsStore, DecisionOutcome, RequestKind, RequestView, StoryRef } from './agentComms.ts';
import * as diagnostics from './diagnostics.ts';
import { parseOptions, readWhatBlock, readWhatLine } from './requestText.ts';

export type RuleDecision = 'approve' | 'refuse';
export type RuleStep = 'intake' | 'sweep' | 'escalation';

export interface StoryRule {
  id: string;
  story: string;
  requestKind: RequestKind;
  target: string;
  decision: RuleDecision;
  option?: number;
  reason: string;
  createdAt: string;
  sourceRequestId: string;
}

export interface AutoDecision {
  ruleId: string;
  outcome: DecisionOutcome;
}

export interface RuleStore {
  find(story: string, requestKind: RequestKind, target: string): Promise<StoryRule | undefined>;
  save(rule: StoryRule): Promise<{ replacedRuleId?: string }>;
  list(story: string): Promise<StoryRule[]>;
}

export interface RuleStoreOptions {
  dataFolder: string;
  port: number;
  readDoneStoryIds?: () => Promise<Set<string>>;
}

export interface RuleDeps {
  store: AgentCommsStore;
  rules: RuleStore;
  logRunEvent: (storyRef: StoryRef, kind: string, fields: Record<string, unknown>) => Promise<void>;
}

export function createRuleId(): string {
  return `rule-${randomBytes(4).toString('hex')}`;
}

export function computeTarget(requestKind: RequestKind, what: string, storyFolder: string): string {
  if (requestKind === 'other') {
    return what.trim();
  }

  const resolved = resolve(storyFolder, what.trim());
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isTextBoundToTarget(request: RequestView, storyFolder: string): boolean {
  if (request.target === undefined) {
    return false;
  }

  return computeTarget(request.requestKind, readWhatBlock(request.text), storyFolder) === request.target;
}

export function createRuleStore({ dataFolder, port, readDoneStoryIds }: RuleStoreOptions): RuleStore {
  const path = join(dataFolder, `story-rules-${port}.json`);
  let rules: StoryRule[] = [];
  let writeChain: Promise<unknown> = Promise.resolve();

  function persist(reason: string): Promise<void> {
    const written = writeChain.then(async () => {
      await mkdir(dataFolder, { recursive: true });
      const temporaryPath = `${path}.${randomUUID()}.tmp`;
      const text = JSON.stringify({ rules }, null, 2);
      await writeFile(temporaryPath, text);
      await rename(temporaryPath, path);
      diagnostics.detail('story_rules_write', { path, temporaryPath, reason, bytes: text.length, ruleCount: rules.length });
    });
    const handled = written.catch(error => {
      diagnostics.warn('story_rules_write_failed', { path, reason, failure: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'the rule stays in memory and is written again by the next change' });
    });
    writeChain = handled;
    return handled;
  }

  async function load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        diagnostics.warn('story_rules_unreadable', { path, reason: String(error), action: 'the store starts empty' });
      }

      return;
    }

    try {
      const parsed = JSON.parse(text) as { rules?: StoryRule[] };
      if (!Array.isArray(parsed.rules)) {
        throw new Error('the file has no rules array');
      }

      rules = parsed.rules;
    } catch (error) {
      const badPath = `${path}.bad`;
      await rename(path, badPath);
      diagnostics.warn('story_rules_unreadable', { path, badPath, bytes: text.length, reason: String(error), action: 'the file was renamed; the store starts empty, so no story rule applies until the user sets one again' });
      return;
    }

    if (readDoneStoryIds !== undefined) {
      try {
        const doneStoryIds = await readDoneStoryIds();
        const droppedRules = rules.filter(rule => doneStoryIds.has(rule.story));
        if (droppedRules.length > 0) {
          rules = rules.filter(rule => !doneStoryIds.has(rule.story));
          diagnostics.log('story_rules_dropped', { path, droppedRuleIds: droppedRules.map(rule => rule.id), stories: [...new Set(droppedRules.map(rule => rule.story))], reason: 'the stories of these rules are done' });
          await persist('dropped done stories');
        }
      } catch (error) {
        diagnostics.warn('story_rules_done_check_failed', { path, reason: String(error), action: 'every stored rule is kept' });
      }
    }

    diagnostics.detail('story_rules_read', { path, bytes: text.length, ruleCount: rules.length });
  }

  const ready = load();

  function isSameKey(rule: StoryRule, story: string, requestKind: RequestKind, target: string): boolean {
    return rule.story === story && rule.requestKind === requestKind && rule.target === target;
  }

  return {
    async find(story, requestKind, target) {
      await ready;
      return rules.find(rule => isSameKey(rule, story, requestKind, target));
    },
    async save(rule) {
      await ready;
      const replaced = rules.find(existing => isSameKey(existing, rule.story, rule.requestKind, rule.target));
      rules = [...rules.filter(existing => existing !== replaced), rule];
      await persist('save');
      return { replacedRuleId: replaced?.id };
    },
    async list(story) {
      await ready;
      return rules.filter(rule => rule.story === story);
    },
  };
}

function readStepFailure(request: RequestView, step: RuleStep): string | undefined {
  if (step === 'intake') {
    return request.requestKind === 'other' && request.status === 'pending' ? undefined : 'at intake only a pending kind other request is decided by a rule';
  }

  if (step === 'escalation') {
    return request.status === 'escalated' ? undefined : 'the request is not escalated';
  }

  return isWaitingForPanel(request) ? undefined : 'the request no longer waits on the panel';
}

export async function applyStoryRules(deps: RuleDeps, storyRef: StoryRef, requestId: string, step: RuleStep): Promise<AutoDecision | undefined> {
  const request = (await deps.store.listRequests(storyRef)).find(candidate => candidate.requestId === requestId);
  if (request === undefined || request.target === undefined) {
    return undefined;
  }

  const rule = await deps.rules.find(storyRef.story, request.requestKind, request.target);
  if (rule === undefined) {
    return undefined;
  }

  const fields = { ruleId: rule.id, requestId, story: storyRef.story, requestKind: request.requestKind, target: request.target };
  const stepFailure = readStepFailure(request, step);
  if (stepFailure !== undefined) {
    diagnostics.detail('story_rule_not_applicable', { ...fields, step, status: request.status, reason: stepFailure });
    return undefined;
  }

  if (step !== 'intake' && !isTextBoundToTarget(request, storyRef.folder)) {
    diagnostics.warn('story_rule_target_mismatch', { ...fields, step, whatLine: readWhatLine(request.text), action: 'not auto-decided; the request waits for the user' });
    return undefined;
  }

  const optionLine = rule.option === undefined ? undefined : parseOptions(request.text, 'request')[rule.option - 1];
  const optionSuffix = optionLine === undefined ? '' : `; option ${rule.option}: ${optionLine}`;
  const approvedText = request.requestKind === 'read-file'
    ? `approved by story rule ${rule.id}; grant and stage it as usual${optionSuffix}`
    : `approved by story rule ${rule.id}; AiHub already granted it, do not answer${optionSuffix}`;
  const refusedText = `refused by story rule ${rule.id} (set by the user for this story)`;
  let outcome: DecisionOutcome = rule.decision === 'approve' ? 'approved' : 'refused';
  try {
    await deps.store.decideRequest(storyRef, {
      requestId,
      decider: 'panel',
      outcome,
      text: rule.decision === 'approve' ? approvedText : refusedText,
      ruleId: rule.id,
      option: rule.decision === 'approve' ? rule.option : undefined,
    });
  } catch (error) {
    if (error instanceof CommsRefusedError) {
      diagnostics.log('story_rule_skipped', { ...fields, step, reason: error.message });
      return undefined;
    }

    throw error;
  }

  if (rule.decision === 'approve' && request.requestKind === 'other') {
    try {
      await deps.store.decideRequest(storyRef, { requestId, decider: 'orchestrator', outcome: 'granted', text: `granted by story rule ${rule.id} (set by the user for this story)`, ruleId: rule.id });
      outcome = 'granted';
    } catch (error) {
      if (error instanceof CommsRefusedError) {
        diagnostics.log('story_rule_skipped', { ...fields, step, reason: error.message });
      } else {
        diagnostics.warn('story_rule_grant_failed', { ...fields, step, reason: String(error), action: 'the request stays approved; the orchestrator can still grant it' });
      }
    }
  }

  diagnostics.log('story_rule_matched', { ...fields, decision: rule.decision, step, outcome, meaning: 'a story rule the user set for this story decided the request without asking again; the journal items carry the ruleId' });
  try {
    await deps.logRunEvent(storyRef, 'access_answer', { requestId, ruleId: rule.id, from: 'aihub', outcome, step, text: rule.decision === 'approve' ? approvedText : refusedText });
  } catch (error) {
    diagnostics.warn('story_rule_log_failed', { ...fields, step, reason: String(error), action: 'the decision is stored; the run log has no access_answer event for it' });
  }

  return { ruleId: rule.id, outcome };
}

export async function sweepStoryRule(deps: RuleDeps, storyRef: StoryRef, rule: StoryRule): Promise<string[]> {
  const autoDecidedIds: string[] = [];
  const waitingRequests = (await deps.store.listRequests(storyRef)).filter(request => request.requestId !== rule.sourceRequestId && request.requestKind === rule.requestKind && request.target === rule.target && isWaitingForPanel(request));
  for (const request of waitingRequests) {
    const decision = await applyStoryRules(deps, storyRef, request.requestId, 'sweep');
    if (decision !== undefined) {
      autoDecidedIds.push(request.requestId);
    }
  }

  diagnostics.log('story_rule_swept', { ruleId: rule.id, story: storyRef.story, candidateRequestIds: waitingRequests.map(request => request.requestId), autoDecidedIds, meaning: 'after a rule was saved, the other requests of the story waiting on the panel with the same kind and target were checked against it' });
  return autoDecidedIds;
}
