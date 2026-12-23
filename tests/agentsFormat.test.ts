import assert from 'node:assert/strict';
import { test } from 'node:test';

async function loadFormat() {
  Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null, setItem: () => undefined }, configurable: true });
  return import('../src/web/views/agents/format.ts');
}

test('describeChatCost_PricedUnpricedMissing_ReturnsText', async () => {
  const { describeChatCost } = await loadFormat();

  const priced = describeChatCost({ tool: 'claude', costUsd: 0.4213, isEstimated: true, unpricedModels: [], outputTokens: 10 });
  const unpriced = describeChatCost({ tool: 'agy', costUsd: null, isEstimated: true, unpricedModels: ['gemini-x'], outputTokens: 10 });
  const missing = describeChatCost({ missing: true });

  assert.equal(priced, '$0.42');
  assert.equal(unpriced, 'unpriced');
  assert.equal(missing, undefined);
});

const quotaNow = new Date(2026, 11, 8, 10, 0, 0);

function outQuota(resetsAt: Date | null) {
  return { state: 'out' as const, resetsAt: resetsAt === null ? null : resetsAt.toISOString(), observedAt: quotaNow.toISOString(), source: 'agy log' as const, sourcePath: 'x.log' };
}

test('describeAgyQuota_ResetToday_ShowsHourMinute', async () => {
  const { describeAgyQuota } = await loadFormat();
  assert.equal(describeAgyQuota(outQuota(new Date(2026, 11, 8, 14, 5, 0)), quotaNow), 'out of quota until 14:05');
});

test('describeAgyQuota_ResetFiveDaysAway_ShowsWeekday', async () => {
  const { describeAgyQuota } = await loadFormat();
  assert.equal(describeAgyQuota(outQuota(new Date(2026, 11, 13, 11, 16, 0)), quotaNow), 'out of quota until Sun 11:16');
});

test('describeAgyQuota_ResetSixDaysAway_ShowsDate', async () => {
  const { describeAgyQuota } = await loadFormat();
  assert.equal(describeAgyQuota(outQuota(new Date(2026, 11, 14, 11, 16, 0)), quotaNow), 'out of quota until Mon 14 Dec 11:16');
});

test('describeAgyQuota_NoResetTime_ShowsOutOfQuota', async () => {
  const { describeAgyQuota } = await loadFormat();
  assert.equal(describeAgyQuota(outQuota(null), quotaNow), 'out of quota');
});

test('describeAgyQuota_Ok_ReturnsUndefined', async () => {
  const { describeAgyQuota } = await loadFormat();
  assert.equal(describeAgyQuota({ state: 'ok' }, quotaNow), undefined);
  assert.equal(describeAgyQuota(outQuota(new Date(2026, 11, 8, 9, 0, 0)), quotaNow), undefined);
});

test('describeToolOption_AgyOutOfQuota_LabelsAgy', async () => {
  const { describeToolOption } = await loadFormat();
  assert.equal(describeToolOption('agy', outQuota(new Date(2026, 11, 8, 14, 5, 0)), quotaNow), 'agy, out of quota until 14:05');
});

test('describeToolOption_Claude_PlainName', async () => {
  const { describeToolOption } = await loadFormat();
  assert.equal(describeToolOption('claude', outQuota(new Date(2026, 11, 8, 14, 5, 0)), quotaNow), 'claude');
});
