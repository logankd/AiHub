import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startBriefScheduler } from '../src/server/briefScheduler.ts';
import { defaultHubSettings } from '../src/server/config.ts';
import type { SlackSendRequest } from '../src/server/slackSender.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const fridayBriefTime = new Date('2026-12-11T08:00:10Z');
const fridayAfterBriefTime = new Date('2026-12-11T11:30:00Z');
const saturdayBriefTime = new Date('2026-12-12T08:00:10Z');

let tempLogFolder: TempLogFolder;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-brief-scheduler-test-');
});

after(async () => {
  await tempLogFolder.restore();
});

interface HarnessOptions {
  now: Date;
  port?: number;
  isSlackStubbed?: boolean;
  isBriefEnabled?: boolean;
  isSlackEnabled?: boolean;
  dataFolder?: string;
}

async function buildHarness(options: HarnessOptions) {
  const dataFolder = options.dataFolder ?? (await mkdtemp(join(tmpdir(), 'aihub-brief-data-')));
  const clock = { now: options.now };
  const sends: SlackSendRequest[] = [];
  const intervals: number[] = [];
  const scheduler = startBriefScheduler({
    port: options.port ?? 4317,
    dataFolder,
    isSlackStubbed: options.isSlackStubbed ?? false,
    readHubSettings: async () => ({ ...defaultHubSettings, brief: { isEnabled: options.isBriefEnabled ?? true, time: '10:00', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'] } }),
    readSlackSettings: async () => ({ isEnabled: options.isSlackEnabled ?? true, target: 'U0SAMPLE01', delaySeconds: 120 }),
    buildText: async () => 'sample brief text',
    send: async request => {
      sends.push(request);
      return { isSuccess: true, reasons: [] };
    },
    setIntervalFunction: (_callback, milliseconds) => {
      intervals.push(milliseconds);
      return { unref: () => undefined };
    },
    now: () => clock.now,
  });
  return { dataFolder, clock, sends, intervals, scheduler };
}

test('startBriefScheduler_AtBriefTimeOnWeekday_SendsOnce', async () => {
  const { dataFolder, clock, sends, intervals, scheduler } = await buildHarness({ now: fridayBriefTime });

  await scheduler.tick();
  await scheduler.tick();
  clock.now = new Date('2026-12-11T08:01:10Z');
  await scheduler.tick();

  const state = JSON.parse(readFileSync(join(dataFolder, 'brief-4317.json'), 'utf8'));
  assert.deepEqual(intervals, [60000]);
  assert.equal(sends.length, 1);
  assert.deepEqual({ target: sends[0].target, text: sends[0].text, caller: sends[0].caller }, { target: 'U0SAMPLE01', text: 'sample brief text', caller: 'brief' });
  assert.equal(state.lastSentDay, '2026-12-11');
  assert.equal(state.status, 'sent');
});

test('startBriefScheduler_StartedAfterBriefTimeSameDay_SendsCatchUpOnce', async () => {
  const { sends, scheduler } = await buildHarness({ now: fridayAfterBriefTime });

  await scheduler.tick();
  await scheduler.tick();

  assert.equal(sends.length, 1);
});

test('startBriefScheduler_RestartAfterSend_DoesNotSendAgain', async () => {
  const first = await buildHarness({ now: fridayBriefTime });
  await first.scheduler.tick();

  const second = await buildHarness({ now: fridayAfterBriefTime, dataFolder: first.dataFolder });
  await second.scheduler.tick();

  assert.equal(first.sends.length, 1);
  assert.equal(second.sends.length, 0);
});

test('startBriefScheduler_Saturday_DoesNotSend', async () => {
  const { sends, scheduler } = await buildHarness({ now: saturdayBriefTime });

  await scheduler.tick();

  assert.equal(sends.length, 0);
});

test('startBriefScheduler_BriefDisabled_DoesNotSend', async () => {
  const { sends, scheduler } = await buildHarness({ now: fridayBriefTime, isBriefEnabled: false });

  await scheduler.tick();

  assert.equal(sends.length, 0);
});

test('startBriefScheduler_SlackDisabled_DoesNotSend', async () => {
  const { sends, scheduler } = await buildHarness({ now: fridayBriefTime, isSlackEnabled: false });

  await scheduler.tick();

  assert.equal(sends.length, 0);
});

test('startBriefScheduler_NotTimerPortAndNoFakeSend_DoesNotSend', async () => {
  const { sends, intervals, scheduler } = await buildHarness({ now: fridayBriefTime, port: 4999 });

  await scheduler.tick();

  assert.equal(sends.length, 0);
  assert.deepEqual(intervals, []);
});

test('startBriefScheduler_CorruptStateFile_StartsWithNoState', async () => {
  const dataFolder = await mkdtemp(join(tmpdir(), 'aihub-brief-data-'));
  writeFileSync(join(dataFolder, 'brief-4317.json'), '{"lastSentDay":"2026-12-11","sta');

  const { sends, intervals, scheduler } = await buildHarness({ now: fridayBriefTime, dataFolder });
  await scheduler.tick();

  assert.deepEqual(intervals, [60000]);
  assert.equal(sends.length, 1);
});
