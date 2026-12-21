import { join } from 'node:path';
import type { Request, Response } from 'express';
import { CommsRefusedError } from './agentComms.ts';
import type { AgentCommsStore, DecisionScope } from './agentComms.ts';
import { readCallerKind } from './callerKind.ts';
import * as diagnostics from './diagnostics.ts';
import { invalidateNeedsBuild } from './needsRoutes.ts';
import { parseOptions } from './requestText.ts';
import { isStoryId } from './stories.ts';
import type { StoryState } from './stories.ts';
import { createRuleId, sweepStoryRule } from './storyRules.ts';
import type { RuleDecision, RuleDeps, RuleStore, StoryRule } from './storyRules.ts';

export interface ParsedAnswer {
  decision: RuleDecision;
  scope: DecisionScope;
  option?: number;
  reason?: string;
}

export interface RequestAnswerDeps {
  listStories: () => Promise<StoryState[]>;
  store: AgentCommsStore;
  rules: RuleStore;
  logRunEvent: RuleDeps['logRunEvent'];
}

const maximumReasonCharacters = 2000;
export const storyIdError = 'Story id must match ^[a-z0-9][a-z0-9-]{0,63}$';
export const missingStoryError = 'No story with a Session: line under a configured root';
const bodyShapeError = "Body must be { decision: 'approve' | 'refuse', scope?: 'once' | 'story', option?: number, reason?: string }";

export function parseAnswerBody(body: unknown, options: string[]): ParsedAnswer | string {
  const { decision, scope = 'once', option, reason } = (body ?? {}) as Record<string, unknown>;
  if (decision !== 'approve' && decision !== 'refuse') {
    return bodyShapeError;
  }

  if (scope !== 'once' && scope !== 'story') {
    return `scope must be "once" or "story", not ${JSON.stringify(scope)}`;
  }

  if (reason !== undefined && typeof reason !== 'string') {
    return 'reason must be a string';
  }

  if (reason !== undefined && reason.length > maximumReasonCharacters) {
    return `reason is ${reason.length} characters; the limit is ${maximumReasonCharacters}`;
  }

  if (option !== undefined) {
    if (options.length === 0) {
      return 'option is only valid for a request with numbered options';
    }

    if (typeof option !== 'number' || !Number.isInteger(option) || option < 1 || option > options.length) {
      return `option must be an integer from 1 to ${options.length}`;
    }
  }

  return { decision, scope, option: option as number | undefined, reason };
}

export function createRequestAnswerHandler(deps: RequestAnswerDeps) {
  const ruleDeps: RuleDeps = { store: deps.store, rules: deps.rules, logRunEvent: deps.logRunEvent };
  return async function handleAnswer(request: Request, response: Response): Promise<void> {
    const storyId = String(request.params.story);
    const requestId = String(request.params.id);
    if (!isStoryId(storyId)) {
      response.status(400).json({ error: storyIdError });
      return;
    }

    const story = (await deps.listStories()).find(candidate => candidate.id === storyId);
    if (story === undefined) {
      response.status(404).json({ error: missingStoryError });
      return;
    }

    const callerKind = readCallerKind(response);
    diagnostics.log('request_answer_received', { story: story.id, requestId, callerKind, body: request.body });
    const storyRef = { story: story.id, folder: join(story.root, story.id) };
    const view = (await deps.store.listRequests(storyRef)).find(candidate => candidate.requestId === requestId);
    const options = view === undefined ? [] : parseOptions(view.text, 'request');
    const parsed = parseAnswerBody(request.body, options);
    if (typeof parsed === 'string') {
      diagnostics.log('request_answer_refused', { story: story.id, requestId, callerKind, reason: parsed });
      response.status(400).json({ error: parsed });
      return;
    }

    if (view === undefined) {
      response.status(404).json({ error: `Story "${story.id}" has no access request "${requestId}"` });
      return;
    }

    if (parsed.scope === 'story' && callerKind === 'phone') {
      diagnostics.warn('request_answer_scope_refused', { story: story.id, requestId, callerKind, scope: parsed.scope, action: 'nothing was stored; scope story can only be set from the desk' });
      response.status(400).json({ error: 'Scope "story" can only be set from the desk' });
      return;
    }

    if (parsed.scope === 'story' && view.target === undefined) {
      const reason = 'this request has no target, so a story rule cannot be keyed to it';
      diagnostics.warn('request_answer_scope_refused', { story: story.id, requestId, callerKind, scope: parsed.scope, action: `nothing was stored; ${reason}` });
      response.status(400).json({ error: `Scope "story" is not possible: ${reason}` });
      return;
    }

    const outcome = parsed.decision === 'approve' ? 'approved' : 'refused';
    const optionLine = parsed.option === undefined ? undefined : options[parsed.option - 1];
    const answerText = optionLine === undefined ? (parsed.reason ?? '') : `option ${parsed.option}: ${optionLine}${parsed.reason === undefined || parsed.reason === '' ? '' : `\n${parsed.reason}`}`;
    const ruleId = parsed.scope === 'story' ? createRuleId() : undefined;
    try {
      const answer = await deps.store.decideRequest(storyRef, { requestId, decider: 'panel', outcome, text: answerText, scope: parsed.scope === 'story' ? 'story' : undefined, option: parsed.option, ruleId });
      invalidateNeedsBuild();
      let logError: string | undefined;
      try {
        await deps.logRunEvent(storyRef, 'access_answer', { itemId: answer.id, requestId, from: 'panel', to: answer.to, outcome, text: answerText, scope: parsed.scope, option: parsed.option, ruleId });
      } catch (error) {
        logError = String(error);
        diagnostics.warn('access_answer_log_failed', { story: story.id, requestId, itemId: answer.id, reason: logError, action: 'the answer is stored; the run log has no access_answer event, and the log error is in the response' });
      }

      const result: { id: string; ruleId?: string; autoDecided?: string[]; logError?: string } = { id: answer.id };
      if (ruleId !== undefined) {
        const rule: StoryRule = { id: ruleId, story: story.id, requestKind: view.requestKind, target: view.target as string, decision: parsed.decision, option: parsed.option, reason: parsed.reason ?? '', createdAt: new Date().toISOString(), sourceRequestId: requestId };
        const { replacedRuleId } = await deps.rules.save(rule);
        diagnostics.log('story_rule_saved', { ruleId, story: story.id, requestKind: rule.requestKind, target: rule.target, decision: rule.decision, option: rule.option, sourceRequestId: requestId, replacedRuleId, meaning: 'the user chose this story for the answer, so later requests with the same kind and target are decided the same way without asking' });
        try {
          await deps.logRunEvent(storyRef, 'access_rule_saved', { ruleId, requestId, requestKind: rule.requestKind, target: rule.target, decision: rule.decision, option: rule.option, replacedRuleId });
        } catch (error) {
          diagnostics.warn('access_rule_log_failed', { ruleId, story: story.id, reason: String(error), action: 'the rule is saved; the run log has no access_rule_saved event' });
        }

        result.ruleId = ruleId;
        result.autoDecided = await sweepStoryRule(ruleDeps, storyRef, rule);
      }

      if (logError !== undefined) {
        result.logError = logError;
      }

      response.json(result);
    } catch (error) {
      if (error instanceof CommsRefusedError) {
        diagnostics.log('request_answer_refused', { story: story.id, requestId, callerKind, reason: error.message });
        response.status(409).json({ error: error.message });
        return;
      }

      throw error;
    }
  };
}
