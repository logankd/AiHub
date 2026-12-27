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
