import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HubSettings, SlackSettings } from './config.ts';
import * as diagnostics from './diagnostics.ts';
import { timerPort } from './hubScheduler.ts';
import type { SlackSendRequest, SlackSendResult } from './slackSender.ts';
import { parseMinutes, readZonedParts } from './workHours.ts';

const tickMilliseconds = 60 * 1000;

interface BriefState {
  lastSentDay: string;
  status: 'sending' | 'sent' | 'failed';
  attemptedAt: string;
  reasons: string[];
}

interface BriefDueInput {
  now: Date;
  hub: HubSettings;
  slack: SlackSettings;
  lastSentDay: string | undefined;
}

interface BriefSchedulerOptions {
  port: number;
  dataFolder: string;
  isSlackStubbed: boolean;
  readHubSettings: () => Promise<HubSettings>;
  readSlackSettings: () => Promise<SlackSettings>;
  buildText: (now: Date, timeZone: string) => Promise<string>;
  send: (request: SlackSendRequest) => Promise<SlackSendResult>;
  setIntervalFunction?: (callback: () => void, milliseconds: number) => { unref(): unknown };
  now?: () => Date;
}

interface BriefScheduler {
  tick(): Promise<void>;
}

function isBriefDue(input: BriefDueInput): boolean {
  const brief = input.hub.brief;
  if (brief === undefined || !brief.isEnabled || !input.slack.isEnabled) {
    return false;
  }

  const zonedParts = readZonedParts(input.now, input.hub.workHours.timeZone);
  return brief.days.includes(zonedParts.weekday) && zonedParts.minutesOfDay >= parseMinutes(brief.time) && input.lastSentDay !== zonedParts.dayText;
}

export function startBriefScheduler(options: BriefSchedulerOptions): BriefScheduler {
  const setIntervalFunction = options.setIntervalFunction ?? ((callback, milliseconds) => setInterval(callback, milliseconds));
  const now = options.now ?? (() => new Date());
  const isTimerEnabled = options.port === timerPort || options.isSlackStubbed;
  const statePath = join(options.dataFolder, `brief-${options.port}.json`);
  let isSending = false;
  let lastSentDay: string | undefined;

  async function writeState(state: BriefState): Promise<void> {
    await mkdir(options.dataFolder, { recursive: true });
    const temporaryPath = `${statePath}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(state));
    await rename(temporaryPath, statePath);
  }

  async function tick(): Promise<void> {
    if (!isTimerEnabled || isSending) {
      return;
    }

    const tickAt = now();
    const hub = await options.readHubSettings();
    const slack = await options.readSlackSettings();
    if (!isBriefDue({ now: tickAt, hub, slack, lastSentDay })) {
      return;
    }

    isSending = true;
    const timeZone = hub.workHours.timeZone;
    const dayText = readZonedParts(tickAt, timeZone).dayText;
    const time = hub.brief!.time;
    try {
      await writeState({ lastSentDay: dayText, status: 'sending', attemptedAt: tickAt.toISOString(), reasons: [] });
      lastSentDay = dayText;
      let text = '';
      let result: SlackSendResult;
      try {
        text = await options.buildText(tickAt, timeZone);
        diagnostics.log('brief_due', { port: options.port, day: dayText, briefTime: time, target: slack.target, textCharacters: text.length, reason: 'the brief is enabled, the weekday and time have come, and no brief was claimed today' });
        result = await options.send({ target: slack.target, text, caller: 'brief' });
      } catch (error) {
        result = { isSuccess: false, reasons: [`the brief could not be built or sent: ${String(error)}`] };
      }

      await writeState({ lastSentDay: dayText, status: result.isSuccess ? 'sent' : 'failed', attemptedAt: tickAt.toISOString(), reasons: result.reasons });
      const details = { port: options.port, day: dayText, briefTime: time, target: slack.target, textCharacters: text.length, costUsd: result.costUsd, durationMs: result.durationMs };
      if (result.isSuccess) {
        diagnostics.log('brief_sent', details);
      } else {
        diagnostics.warn('brief_failed', { ...details, reasons: result.reasons, action: 'no retry today; the day was claimed before the send' });
      }
    } finally {
      isSending = false;
    }
  }

  if (!isTimerEnabled) {
    diagnostics.log('brief_timer_not_started', { port: options.port, day: null, briefTime: null, target: null, textCharacters: 0, reason: `only port ${timerPort} runs the brief timer, or any port when the Slack send is stubbed` });
    return { tick };
  }

  let state: BriefState | undefined;
  if (existsSync(statePath)) {
    try {
      state = JSON.parse(readFileSync(statePath, 'utf8')) as BriefState;
    } catch (error) {
      diagnostics.warn('brief_state_unreadable', { port: options.port, statePath, errorName: error instanceof Error ? error.name : 'unknown', reason: String(error), action: 'treated as no state: no day is claimed, so a brief already sent today can be sent again; the file is overwritten at the next send' });
    }
  }

  if (state !== undefined) {
    lastSentDay = state.lastSentDay;
    if (state.status === 'sending') {
      diagnostics.warn('brief_interrupted', { port: options.port, day: state.lastSentDay, attemptedAt: state.attemptedAt, action: 'the earlier run was claimed but never finished; that day is not retried' });
    }
  }

  const logTickFailure = (error: unknown) => {
    diagnostics.warn('brief_tick_failed', { errorName: error instanceof Error ? error.name : 'unknown', reason: String(error), action: 'this tick is skipped; the next tick runs in one minute' });
  };
  setIntervalFunction(() => void tick().catch(logTickFailure), tickMilliseconds).unref();
  return { tick };
}
