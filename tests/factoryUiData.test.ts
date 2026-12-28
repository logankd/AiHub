import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeFactorySignature } from '../src/web/shared/factoryState.ts';
import type { FactoryOverview, FactoryQualityGateDetail, FactoryQualityGateSummary } from '../src/web/shared/types.ts';
import {
  describeAlertBanner,
  describeWaitEdgeBadge,
  filterDisplayCommsItems,
  groupSessionsByForeman,
  summarizePhoneFactoryStatus,
} from '../src/web/views/agents/factoryBadges.ts';
import {
  buildScorecardDetailPath,
  createQualityScorecardElement,
  describeScorecardSignature,
  formatScorecardMetrics,
  listScorecardFindings,
} from '../src/web/views/qualityScorecard.ts';

function buildNineGateSummary(overrides: Partial<FactoryQualityGateSummary> = {}): FactoryQualityGateSummary {
  return {
    story: 'demo-story',
    scope: 'review',
    generatedAt: '2026-12-28T01:00:00.000Z',
    gates: [
      { gate: 'lint-format', status: 'pass', summary: 'clean', durationMs: 120, metrics: {}, findingCount: 0, errorCount: 0, warningCount: 0 },
      { gate: 'architecture', status: 'pass', summary: 'clean', durationMs: 250, metrics: {}, findingCount: 0, errorCount: 0, warningCount: 0 },
      { gate: 'unit', status: 'pass', summary: '10 passed', durationMs: 900, metrics: {}, findingCount: 0, errorCount: 0, warningCount: 0 },
      { gate: 'crap', status: 'fail', summary: 'max 36', durationMs: 410, metrics: { maxCrap: 36 }, findingCount: 1, errorCount: 1, warningCount: 0 },
      { gate: 'sonar', status: 'skipped', summary: 'not configured', durationMs: 0, metrics: {}, findingCount: 0, errorCount: 0, warningCount: 0 },
      { gate: 'stryker', status: 'warn', summary: '78%', durationMs: 1200, metrics: { score: 78 }, findingCount: 1, errorCount: 0, warningCount: 1 },
      { gate: 'ac-trace', status: 'pass', summary: '4/4', durationMs: 30, metrics: { ratio: '4/4' }, findingCount: 0, errorCount: 0, warningCount: 0 },
      { gate: 'property-test', status: 'skipped', summary: 'untagged', durationMs: 0, metrics: {}, findingCount: 0, errorCount: 0, warningCount: 0 },
      { gate: 'perf-bench', status: 'skipped', summary: 'untagged', durationMs: 0, metrics: {}, findingCount: 0, errorCount: 0, warningCount: 0, solo: true },
    ],
    crapMax: 36,
    strykerPercent: 78,
    acTraceRatio: '4/4',
    findingCount: 2,
    errorCount: 1,
    warningCount: 1,
    ...overrides,
  };
}

function buildOverview(overrides: Partial<FactoryOverview> = {}): FactoryOverview {
  return {
    activeForeman: {
      sessionId: 'foreman-session-1',
      pid: 100,
      claimedAt: '2026-12-28T01:00:00.000Z',
      leaseEpoch: 1,
    },
    leaseEpoch: 1,
    childLinks: [
      {
        childSessionId: 'child-session-1',
        parentSessionId: 'foreman-session-1',
        pid: 101,
        tool: 'claude',
        cwd: 'C:/fake/repo',
        story: 'demo-story',
        linkedAt: '2026-12-28T01:01:00.000Z',
      },
    ],
    isReadFileDelegated: false,
    escalationCount: 0,
    waitEdgesByStory: {},
    alertsByStory: {},
    qualityGatesByStory: {},
    ...overrides,
  };
}

test('factorySignature_WaitEdgeOrGateChange_InvalidatesSignature', () => {
  const baseOverview = buildOverview({
    qualityGatesByStory: { 'demo-story': buildNineGateSummary() },
  });
  const baseSignature = computeFactorySignature(baseOverview);
  const withWaitEdge = buildOverview({
    waitEdgesByStory: {
      'demo-story': [
        {
          waitId: 'wait-1',
          from: 'agent-a',
          to: 'agent-b',
          topic: 'schema-contract',
          timeoutMs: 60000,
          registeredAt: '2026-12-28T01:02:00.000Z',
          itemId: 'item-1',
        },
      ],
    },
    qualityGatesByStory: { 'demo-story': buildNineGateSummary() },
  });
  const withGateChange = buildOverview({
    qualityGatesByStory: {
      'demo-story': buildNineGateSummary({ crapMax: 12, errorCount: 0, warningCount: 0, findingCount: 0 }),
    },
  });

  assert.notEqual(computeFactorySignature(withWaitEdge), baseSignature);
  assert.notEqual(computeFactorySignature(withGateChange), baseSignature);
  assert.equal(computeFactorySignature(baseOverview), baseSignature);
  assert.notEqual(
    describeScorecardSignature(buildNineGateSummary()),
    describeScorecardSignature(buildNineGateSummary({ generatedAt: '2026-12-28T01:05:00.000Z' })),
  );
});

test('commsSummary_WaitBookkeepingItems_ExcludedFromMessageCount', () => {
  const items = [
    { id: 'item-1', kind: 'message', text: 'hello' },
    { id: 'item-2', kind: 'wait_registered', text: 'waiting' },
    { id: 'item-3', kind: 'wait_cleared', text: 'cleared' },
    { id: 'item-4', kind: 'contract_ready', text: 'contract ready' },
    { id: 'item-5', kind: 'wait_deadlock', text: 'deadlock' },
    { id: 'item-6', kind: 'wait_target_ended', text: 'target ended' },
    { id: 'item-7', kind: 'access_request', text: 'read file' },
  ];

  const displayed = filterDisplayCommsItems(items);

  assert.deepEqual(
    displayed.map(item => item.id),
    ['item-1', 'item-4', 'item-7'],
  );
});

test('scorecardRows_NineGatesAndMetrics_FormatsCompactSummaryAndPhonePill', () => {
  const summary = buildNineGateSummary();
  const formatted = formatScorecardMetrics(summary);
  const cleanSummary = buildNineGateSummary({
    crapMax: 9.5,
    errorCount: 0,
    warningCount: 0,
    findingCount: 0,
    gates: summary.gates.map(gate => (gate.status === 'skipped' ? gate : { ...gate, status: 'pass', findingCount: 0, errorCount: 0, warningCount: 0 })),
  });
  const cleanFormatted = formatScorecardMetrics(cleanSummary);

  assert.equal(summary.gates.length, 9);
  assert.equal(formatted.crapText, 'CRAP max: 36');
  assert.equal(formatted.strykerText, 'Stryker: 78%');
  assert.equal(formatted.acTraceText, 'AC: 4/4');
  assert.equal(formatted.countsText, '2 findings (1 err, 1 warn)');
  assert.equal(formatted.pillClass, 'is-fail');
  assert.equal(formatted.phoneSummaryText, 'Gates: 4/9 pass · 1 fail · CRAP 36 · AC 4/4');
  assert.equal(cleanFormatted.crapText, 'CRAP max: 9.5');
  assert.equal(cleanFormatted.pillClass, 'is-ok');
});

test('foremanHierarchy_ParentChildLinks_GroupsChildrenUnderForemanOrder', () => {
  const sessions = [
    { sessionId: 'child-session-1', label: 'Child 1' },
    { sessionId: 'solo-session', label: 'Solo' },
    { sessionId: 'foreman-session-1', label: 'Foreman' },
    { sessionId: 'child-session-2', label: 'Child 2' },
    { sessionId: 'orphan-child', label: 'Orphan' },
  ];
  const overview = buildOverview({
    childLinks: [
      {
        childSessionId: 'child-session-1',
        parentSessionId: 'foreman-session-1',
        tool: 'claude',
        cwd: 'C:/fake/repo',
        linkedAt: '2026-12-28T01:01:00.000Z',
      },
      {
        childSessionId: 'child-session-2',
        parentSessionId: 'foreman-session-1',
        tool: 'agy',
        cwd: 'C:/fake/repo',
        linkedAt: '2026-12-28T01:02:00.000Z',
      },
      {
        childSessionId: 'orphan-child',
        parentSessionId: 'missing-parent',
        tool: 'claude',
        cwd: 'C:/fake/repo',
        linkedAt: '2026-12-28T01:03:00.000Z',
      },
    ],
  });

  const grouped = groupSessionsByForeman(sessions, overview);

  assert.deepEqual(
    grouped.map(entry => ({
      sessionId: entry.session.sessionId,
      isForeman: entry.isForeman,
      isChild: entry.isChild,
      parentSessionId: entry.parentSessionId,
    })),
    [
      { sessionId: 'solo-session', isForeman: false, isChild: false, parentSessionId: undefined },
      { sessionId: 'foreman-session-1', isForeman: true, isChild: false, parentSessionId: undefined },
      { sessionId: 'child-session-1', isForeman: false, isChild: true, parentSessionId: 'foreman-session-1' },
      { sessionId: 'child-session-2', isForeman: false, isChild: true, parentSessionId: 'foreman-session-1' },
      { sessionId: 'orphan-child', isForeman: false, isChild: true, parentSessionId: 'missing-parent' },
    ],
  );
});

test('factoryBadges_WaitEdgeAndDeadlockAlerts_FormatsReadableText', () => {
  const waitText = describeWaitEdgeBadge({
    waitId: 'wait-9',
    from: 'implementer-1',
    to: 'implementer-2',
    topic: 'api-shape',
    timeoutMs: 30000,
    registeredAt: '2026-12-28T01:00:00.000Z',
    itemId: 'item-9',
  });
  const deadlockText = describeAlertBanner({
    story: 'demo-story',
    waitId: 'wait-9',
    from: 'agent-a',
    to: 'agent-b',
    topic: 'contract',
    outcome: 'deadlock',
    resolvedAt: '2026-12-28T01:01:00.000Z',
    cycle: ['agent-a', 'agent-b', 'agent-c', 'agent-a'],
  });
  const targetEndedText = describeAlertBanner({
    story: 'demo-story',
    waitId: 'wait-10',
    from: 'agent-a',
    to: 'agent-b',
    topic: 'contract',
    outcome: 'target_ended',
    resolvedAt: '2026-12-28T01:02:00.000Z',
    reason: 'process exited',
  });

  assert.equal(waitText, 'waiting on implementer-2: api-shape');
  assert.equal(deadlockText, 'Deadlock detected (agent-a -> agent-b -> agent-c -> agent-a) on contract');
  assert.equal(targetEndedText, 'Target ended (agent-b) while agent-a waited on contract: process exited');
});

test('phoneFactoryStatus_ForemanChildWaitsAndAlerts_SummarizesCompactBadges', () => {
  const overview = buildOverview({
    waitEdgesByStory: {
      'demo-story': [
        {
          waitId: 'wait-1',
          from: 'agent-a',
          to: 'agent-b',
          topic: 'types',
          timeoutMs: 60000,
          registeredAt: '2026-12-28T01:00:00.000Z',
          itemId: 'item-1',
        },
      ],
    },
    alertsByStory: {
      'demo-story': [
        {
          story: 'demo-story',
          waitId: 'wait-2',
          from: 'agent-a',
          to: 'agent-b',
          topic: 'types',
          outcome: 'deadlock',
          resolvedAt: '2026-12-28T01:01:00.000Z',
          cycle: ['agent-a', 'agent-b', 'agent-a'],
        },
      ],
    },
  });

  const foremanStatus = summarizePhoneFactoryStatus(overview, 'foreman-session-1', 'demo-story');
  const childStatus = summarizePhoneFactoryStatus(overview, 'child-session-1', 'demo-story');

  assert.equal(foremanStatus.roleBadge, 'Foreman');
  assert.equal(foremanStatus.waitCount, 1);
  assert.equal(foremanStatus.deadlockCount, 1);
  assert.equal(foremanStatus.summaryText, 'waiting: 1, deadlock: 1');
  assert.equal(childStatus.roleBadge, 'Child');
  assert.equal(childStatus.parentSessionId, 'foreman-session-1');
});

test('scorecardDetail_PathAndFindings_EncodesStoryIdAndFlattensRows', () => {
  const baseSummary = buildNineGateSummary();
  const detail: FactoryQualityGateDetail = {
    ...baseSummary,
    gates: baseSummary.gates.map(gate => {
      if (gate.gate === 'crap') {
        return {
          ...gate,
          findings: [
            {
              gate: 'crap',
              severity: 'error',
              file: 'src/sample.ts',
              line: 42,
              rule: 'crap-threshold',
              metric: '36',
              message: 'CRAP score exceeds 30',
            },
          ],
        };
      }

      return { ...gate, findings: [] };
    }),
  };

  assert.equal(buildScorecardDetailPath('demo story/1'), '/api/factory/stories/demo%20story%2F1/quality-gates');
  assert.deepEqual(
    listScorecardFindings(detail).map(finding => `${finding.gate}:${finding.file}:${finding.line}`),
    ['crap:src/sample.ts:42'],
  );
  assert.deepEqual(listScorecardFindings(null), []);
});

test('foremanHierarchy_ParentSessionIdAndPidFallback_GroupsUnreconciledAgyChild', () => {
  const overview = buildOverview({
    childLinks: [
      {
        childSessionId: 'pending-pid-9001',
        parentSessionId: 'foreman-session-1',
        pid: 9001,
        tool: 'agy',
        cwd: 'C:/fake/repo',
        linkedAt: '2026-12-28T01:01:00.000Z',
      },
    ],
  });
  const sessions = [
    { sessionId: '', pid: 9001 },
    { sessionId: 'foreman-session-1', pid: 9000 },
    { sessionId: 'direct-child', pid: 9002, parentSessionId: 'foreman-session-1' },
  ];

  const grouped = groupSessionsByForeman(sessions, overview);
  assert.deepEqual(
    grouped.map(entry => ({ pid: entry.session.pid, isForeman: entry.isForeman, isChild: entry.isChild, parentSessionId: entry.parentSessionId })),
    [
      { pid: 9000, isForeman: true, isChild: false, parentSessionId: undefined },
      { pid: 9001, isForeman: false, isChild: true, parentSessionId: 'foreman-session-1' },
      { pid: 9002, isForeman: false, isChild: true, parentSessionId: 'foreman-session-1' },
    ],
  );

  const groupedWithoutOverview = groupSessionsByForeman(sessions, undefined);
  assert.equal(groupedWithoutOverview.find(entry => entry.session.pid === 9002)?.isChild, true);
  assert.equal(groupedWithoutOverview.find(entry => entry.session.pid === 9002)?.parentSessionId, 'foreman-session-1');

  const phoneByPid = summarizePhoneFactoryStatus(overview, undefined, 'demo-story', undefined, 9001);
  assert.equal(phoneByPid.roleBadge, 'Child');
  assert.equal(phoneByPid.parentSessionId, 'foreman-session-1');

  const phoneWithoutOverview = summarizePhoneFactoryStatus(undefined, 'direct-child', 'demo-story', 'foreman-session-1', 9002);
  assert.equal(phoneWithoutOverview.roleBadge, 'Child');
  assert.equal(phoneWithoutOverview.parentSessionId, 'foreman-session-1');
});

test('qualityScorecard_ReopenCachedDetails_InvokesOnDetailLoadedImmediately', async () => {
  interface StubElement {
    tagName: string;
    className: string;
    textContent: string;
    title: string;
    dataset: Record<string, string>;
    open: boolean;
    isConnected: boolean;
    children: StubElement[];
    listeners: Record<string, (() => void)[]>;
    append: (...items: StubElement[]) => void;
    addEventListener: (eventName: string, listener: () => void) => void;
    dispatchToggle: () => void;
  }

  function createStubElement(tagName: string): StubElement {
    const element: StubElement = {
      tagName,
      className: '',
      textContent: '',
      title: '',
      dataset: {},
      open: false,
      isConnected: true,
      children: [],
      listeners: {},
      append(...items: StubElement[]) {
        element.children.push(...items);
      },
      addEventListener(eventName: string, listener: () => void) {
        element.listeners[eventName] = [...(element.listeners[eventName] ?? []), listener];
      },
      dispatchToggle() {
        for (const listener of element.listeners.toggle ?? []) {
          listener();
        }
      },
    };
    return element;
  }

  const previousDocument = globalThis.document;
  const previousFetch = globalThis.fetch;
  const summary = buildNineGateSummary({ story: 'cache-reopen-story' });
  const detail: FactoryQualityGateDetail = {
    ...summary,
    gates: summary.gates.map(gate => (
      gate.gate === 'crap'
        ? {
          ...gate,
          findings: [{ gate: 'crap', severity: 'error', file: 'src/demo.ts', line: 9, rule: 'crap-threshold', metric: '36', message: 'too complex' }],
        }
        : { ...gate, findings: [] }
    )),
  };
  let fetchCount = 0;
  let loadedCount = 0;

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: (tagName: string) => createStubElement(tagName) },
  });
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async () => {
      fetchCount += 1;
      return new Response(JSON.stringify(detail), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  try {
    const firstCard = createQualityScorecardElement(summary, { onDetailLoaded: () => { loadedCount += 1; } }) as unknown as StubElement;
    const firstDetails = firstCard.children[1];
    firstDetails.open = true;
    firstDetails.dispatchToggle();
    await new Promise<void>(resolveTick => setTimeout(resolveTick, 20));
    assert.equal(fetchCount, 1);
    assert.equal(loadedCount, 1);

    firstDetails.open = false;
    firstDetails.dispatchToggle();
    firstDetails.open = true;
    firstDetails.dispatchToggle();
    assert.equal(fetchCount, 1);
    assert.equal(loadedCount, 2);

    const rerenderedCard = createQualityScorecardElement(summary, { onDetailLoaded: () => { loadedCount += 1; } }) as unknown as StubElement;
    const rerenderedDetails = rerenderedCard.children[1];
    assert.equal(rerenderedDetails.open, true);
    assert.ok(rerenderedDetails.children.some(child => child.className === 'quality-finding-row is-error'));
  } finally {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: previousDocument });
    Object.defineProperty(globalThis, 'fetch', { configurable: true, value: previousFetch });
  }
});
