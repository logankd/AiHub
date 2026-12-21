import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildBriefBullets } from '../src/server/brief.ts';
import type { TodaySummary } from '../src/server/todaySummary.ts';

const emptySummary: TodaySummary = {
  now: '2026-12-21T08:00:00.000Z',
  timeZone: 'UTC',
  nextMeeting: { isHubEnabled: true, meeting: null },
  openGates: [],
  runningStories: [],
  yesterdaySpend: { dayText: '2026-12-20', label: 'agent spend', costUsd: 0, agentCount: 0 },
  newAsks: [],
};

test('buildBriefBullets_GateAndStory_LinkToTheirViews', () => {
  const summary: TodaySummary = {
    ...emptySummary,
    openGates: [{ kind: 'gate', story: 'sample-story', sessionId: 'sample-session', text: '3 plan approval' }],
    runningStories: [{ id: 'sample-story', phase: 'implement', slice: '2', sessionId: 'sample-session', costUsd: null }],
  };

  const bullets = buildBriefBullets(summary);

  assert.deepEqual(bullets.map(bullet => bullet.link), [
    { kind: 'route', href: '#/agents?session=sample-session' },
    { kind: 'route', href: '#/stories?story=sample-story' },
  ]);
});

test('buildBriefBullets_AsksWithAndWithoutHttpsUrl_LinkOnlyTheHttpsOne', () => {
  const summary: TodaySummary = {
    ...emptySummary,
    newAsks: [
      {
        source: 'gmail:sample',
        count: 3,
        items: [
          { title: 'With link', sender: 'Sam', time: '2026-12-21T07:00:00.000Z', url: 'https://mail.example/thread/1' },
          { title: 'No link', sender: 'Sam', time: '2026-12-21T07:00:00.000Z', url: null },
          { title: 'Unsafe link', sender: 'Sam', time: '2026-12-21T07:00:00.000Z', url: 'javascript:alert(1)' },
        ],
      },
    ],
  };

  const bullets = buildBriefBullets(summary);

  assert.deepEqual(bullets.map(bullet => bullet.link), [{ kind: 'external', href: 'https://mail.example/thread/1' }, null, null]);
});
