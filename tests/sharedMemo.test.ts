import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSharedMemo } from '../src/server/sharedMemo.ts';

test('createSharedMemo_CallWhileReadInFlight_SharesThePromise', async () => {
  let readCount = 0;
  let finishRead: (value: number) => void = () => undefined;
  const shared = createSharedMemo('test', () => {
    readCount += 1;
    return new Promise<number>(resolve => {
      finishRead = resolve;
    });
  }, 0);

  const first = shared();
  await new Promise(resolve => setTimeout(resolve, 5));
  const second = shared();
  finishRead(7);

  assert.equal(second, first);
  assert.equal(await second, 7);
  assert.equal(readCount, 1);
});

test('createSharedMemo_CallAfterSettledWindow_StartsFreshRead', async () => {
  let readCount = 0;
  const shared = createSharedMemo('test', async () => {
    readCount += 1;
    return readCount;
  }, 0);

  await shared();
  const second = await shared();

  assert.equal(second, 2);
  assert.equal(readCount, 2);
});
