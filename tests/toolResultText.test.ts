import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeToolResultShape, readToolResultText } from '../src/server/toolResultText.ts';

test('readToolResultText_String_ReturnsString', () => {
  assert.equal(readToolResultText('{"sample":1}'), '{"sample":1}');
});

test('readToolResultText_BlockArray_ReturnsJoinedText', () => {
  assert.equal(readToolResultText([{ type: 'text', text: 'first ' }, { type: 'text', text: 'second' }]), 'first second');
});

test('readToolResultText_OtherObject_ReturnsEmpty', () => {
  assert.equal(readToolResultText({ sample: 1 }), '');
});

test('describeToolResultShape_EachShape_ReturnsShapeName', () => {
  assert.equal(describeToolResultShape('sample'), 'string');
  assert.equal(describeToolResultShape([{ type: 'text', text: 'sample' }]), 'blocks');
  assert.equal(describeToolResultShape({ sample: 1 }), 'object');
});
