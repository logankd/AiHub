import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactSecrets } from '../src/server/redact.ts';

test('redactSecrets_TokenLikeText_ReplacesWithRedacted', () => {
  const redacted = redactSecrets('use ghp_sampleSampleSample123 and password=sample-pass to sign in');

  assert.equal(redacted, 'use [redacted] and [redacted] to sign in');
});

test('redactSecrets_EnvStyleSecretNames_ReplacesWithRedacted', () => {
  const redacted = redactSecrets('set API_KEY=sample1 and AIHUB_TOKEN=sample2 and DB_PASSWORD: sample3 now');

  assert.equal(redacted, 'set [redacted] and [redacted] and [redacted] now');
});

test('redactSecrets_QuotedJsonKeys_ReplacesWithRedacted', () => {
  const redacted = redactSecrets(`{"token": "sample1", "password":"sample2", 'secret': 'sample3'}`);

  assert.equal(redacted, '{[redacted], [redacted], [redacted]}');
});

test('redactSecrets_AdoPatShapedRun_ReplacesWithRedacted', () => {
  const adoPat = 'abcd1234'.repeat(7).slice(0, 52);

  assert.equal(redactSecrets(`pat ${adoPat} end`), 'pat [redacted] end');
});

test('redactSecrets_Base62Run84_ReplacesWithRedacted', () => {
  const run = 'abcdefghij'.repeat(9).slice(0, 84);

  assert.equal(redactSecrets(`value ${run} end`), 'value [redacted] end');
});

test('redactSecrets_RunIdUuidAndPath_KeepsText', () => {
  const text = 'run 20261210-abcdef12 id 123e4567-e89b-12d3-a456-426614174000 at C:/Users/sample/repo/file.ts';

  assert.equal(redactSecrets(text), text);
});
