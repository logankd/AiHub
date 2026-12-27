import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeDragStart,
  computeThumbGeometry,
  computeUnifiedScrollState,
  resolveUnifiedScrollTarget,
  thumbTopToScrollPx,
} from '../src/web/terminalTouchScroll.ts';

test('computeUnifiedScrollState_CombinesScrollbackAndExtraDomScroll', () => {
  const atBottom = computeUnifiedScrollState({
    baseY: 100,
    viewportY: 100,
    rowHeightPx: 16,
    viewportHeightPx: 400,
    extraDomScrollPx: 120,
    domScrollTopPx: 120,
  });
  assert.equal(atBottom.scrollbackPx, 1600);
  assert.equal(atBottom.totalScrollPx, 1720);
  assert.equal(atBottom.currentScrollPx, 1720);
  assert.equal(atBottom.isAtBottom, true);

  const inScrollback = computeUnifiedScrollState({
    baseY: 100,
    viewportY: 50,
    rowHeightPx: 16,
    viewportHeightPx: 400,
    extraDomScrollPx: 120,
    domScrollTopPx: 120,
  });
  assert.equal(inScrollback.currentScrollPx, 800);
  assert.equal(inScrollback.isAtBottom, false);
});

test('resolveUnifiedScrollTarget_TransitionsContinuouslyAcrossScrollbackAndDomScroll', () => {
  const metrics = { baseY: 100, rowHeightPx: 16, extraDomScrollPx: 120 };

  assert.deepEqual(resolveUnifiedScrollTarget(0, metrics), {
    line: 0,
    domScrollTopPx: 0,
    clampedScrollPx: 0,
  });

  assert.deepEqual(resolveUnifiedScrollTarget(800, metrics), {
    line: 50,
    domScrollTopPx: 0,
    clampedScrollPx: 800,
  });

  assert.deepEqual(resolveUnifiedScrollTarget(1600, metrics), {
    line: 100,
    domScrollTopPx: 0,
    clampedScrollPx: 1600,
  });

  assert.deepEqual(resolveUnifiedScrollTarget(1650, metrics), {
    line: 100,
    domScrollTopPx: 50,
    clampedScrollPx: 1650,
  });

  assert.deepEqual(resolveUnifiedScrollTarget(9999, metrics), {
    line: 100,
    domScrollTopPx: 120,
    clampedScrollPx: 1720,
  });
});

test('computeThumbGeometry_EnforcesMinimumTouchThumbHeightAndHidesWhenUnneeded', () => {
  const hidden = computeThumbGeometry(400, 400, 0, 0);
  assert.equal(hidden.isVisible, false);

  const deepScrollback = computeThumbGeometry(400, 400, 80000, 40000, 44);
  assert.equal(deepScrollback.isVisible, true);
  assert.equal(deepScrollback.thumbHeightPx, 44);
  assert.equal(deepScrollback.maxThumbTopPx, 356);
  assert.equal(deepScrollback.thumbTopPx, 178);

  const atTop = computeThumbGeometry(400, 400, 400, 0, 44);
  assert.equal(atTop.thumbHeightPx, 200);
  assert.equal(atTop.thumbTopPx, 0);
});

test('thumbTopToScrollPx_ClampsToTrackBounds', () => {
  assert.equal(thumbTopToScrollPx(-20, 356, 1000), 0);
  assert.equal(thumbTopToScrollPx(178, 356, 1000), 500);
  assert.equal(thumbTopToScrollPx(500, 356, 1000), 1000);
  assert.equal(thumbTopToScrollPx(50, 0, 1000), 0);
});

test('computeDragStart_PreservesGrabOffsetOnThumbAndJumpsOnTrackTap', () => {
  assert.deepEqual(computeDragStart(120, 100, 44), {
    grabOffsetY: 20,
    immediateThumbTopPx: undefined,
  });

  assert.deepEqual(computeDragStart(30, 100, 44), {
    grabOffsetY: 22,
    immediateThumbTopPx: 8,
  });
});
