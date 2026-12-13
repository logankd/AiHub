import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildBriefText } from '../src/server/brief.ts';
import type { TodaySummary } from '../src/server/todaySummary.ts';

const now = new Date('2026-12-11T08:00:00Z');
const timeZone = 'Africa/Johannesburg';

const emptySummary: TodaySummary = {
  now: now.toISOString(),
  timeZone,
  nextMeeting: { isHubEnabled: true, meeting: null },
  openGates: [],
  runningStories: [],
  yesterdaySpend: { dayText: '2026-12-10', label: 'agent spend', costUsd: 0, agentCount: 0 },
  newAsks: [],
};

test('buildBriefText_AllSlotsFilled_ListsSlotsInOrder', () => {
  const summary: TodaySummary = {
    ...emptySummary,
    nextMeeting: { isHubEnabled: true, meeting: { title: 'Sample standup', start: '2026-12-11T09:00:00Z', end: null, url: null } },
    openGates: [{ kind: 'gate', story: 'sample-story', sessionId: 'sample-session', text: '3 plan approval' }],
    runningStories: [{ id: 'sample-story', phase: 'implement', slice: '2', sessionId: 'sample-session', costUsd: 1.5 }],
    yesterdaySpend: { dayText: '2026-12-10', label: 'agent spend', costUsd: 4.25, agentCount: 3 },
  };

  const lines = buildBriefText(summary, now, timeZone).split('\n');

  assert.equal(lines.length, 5);
  assert.match(lines[1], /^Next meeting: .*11:00 Sample standup$/);
  assert.match(lines[2], /^Open gates \(1\): sample-story: 3 plan approval$/);
  assert.match(lines[3], /^Running stories \(1\): sample-story implement 2 \$1\.50$/);
  assert.match(lines[4], /^Yesterday agent spend: \$4\.25 across 3 agents$/);
});

test('buildBriefText_EmptySlots_OmitsThem', () => {
  const summary: TodaySummary = { ...emptySummary, openGates: [{ kind: 'gate', story: 'sample-story', sessionId: 'sample-session', text: '3 plan approval' }] };

  const lines = buildBriefText(summary, now, timeZone).split('\n');

  assert.equal(lines.length, 2);
  assert.match(lines[1], /^Open gates \(1\)/);
});

test('buildBriefText_EverySlotEmpty_SaysNothingIsWaiting', () => {
  const lines = buildBriefText(emptySummary, now, timeZone).split('\n');

  assert.match(lines[0], /^AiHub brief, .*2026$/);
  assert.equal(lines[1], 'Nothing is waiting.');
  assert.equal(lines.length, 2);
});

test('buildBriefText_TwoAsksWaiting_AddsLineWithNames', () => {
  const summary: TodaySummary = {
    ...emptySummary,
    openGates: [{ kind: 'gate', story: 'sample-story', sessionId: 'sample-session', text: '3 plan approval' }],
    newAsks: [
      {
        source: 'slack:sample',
        count: 2,
        items: [
          { title: 'Sample older', sender: 'Sample <Person>', time: '2026-12-11T06:00:00Z', url: null },
          { title: 'Sample newer', sender: 'Sample Other', time: '2026-12-11T07:00:00Z', url: null },
        ],
      },
    ],
  };

  const lines = buildBriefText(summary, now, timeZone).split('\n');

  assert.match(lines[1], /^Open gates/);
  assert.equal(lines[2], '2 asks waiting: Sample Other, Sample &lt;Person&gt;');
});

test('buildBriefText_NoAsks_HasNoAsksLine', () => {
  const brief = buildBriefText(emptySummary, now, timeZone);

  assert.doesNotMatch(brief, /waiting:/);
});
