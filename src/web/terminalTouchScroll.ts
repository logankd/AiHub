import type { Terminal } from '@xterm/xterm';

export interface UnifiedScrollMetrics {
  baseY: number;
  viewportY: number;
  rowHeightPx: number;
  viewportHeightPx: number;
  extraDomScrollPx: number;
  domScrollTopPx: number;
}

export interface UnifiedScrollState {
  scrollbackPx: number;
  extraDomScrollPx: number;
  totalScrollPx: number;
  currentScrollPx: number;
  isAtBottom: boolean;
}

export interface UnifiedScrollTarget {
  line: number;
  domScrollTopPx: number;
  clampedScrollPx: number;
}

export interface ThumbGeometry {
  isVisible: boolean;
  thumbHeightPx: number;
  thumbTopPx: number;
  maxThumbTopPx: number;
}

export interface DragStartResult {
  grabOffsetY: number;
  immediateThumbTopPx: number | undefined;
}

export interface TerminalTouchScrollOptions {
  terminal: Terminal;
  touchTarget: HTMLElement;
  scrollElement?: HTMLElement;
  screenElement?: HTMLElement;
  scrollbarElement?: HTMLElement;
  thumbElement?: HTMLElement;
  handleWheel?: boolean;
  minThumbHeightPx?: number;
}

export interface TerminalTouchScrollController {
  sync(): void;
  isAtBottom(): boolean;
  scrollToBottom(): void;
  dispose(): void;
}

const defaultMinThumbHeightPx = 44;
const bottomTolerancePx = 4;
const axisLockDistancePx = 6;
const horizontalBiasRatio = 1.2;
const minimumInertiaVelocityPxPerMs = 0.12;
const stopInertiaVelocityPxPerMs = 0.02;
const inertiaFrictionPerFrame = 0.94;
const standardFrameMilliseconds = 16;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function computeUnifiedScrollState(metrics: UnifiedScrollMetrics): UnifiedScrollState {
  const safeRowHeight = Math.max(1, metrics.rowHeightPx);
  const safeBaseY = Math.max(0, metrics.baseY);
  const safeViewportY = clamp(metrics.viewportY, 0, safeBaseY);
  const scrollbackPx = safeBaseY * safeRowHeight;
  const extraDomScrollPx = Math.max(0, metrics.extraDomScrollPx);
  const totalScrollPx = scrollbackPx + extraDomScrollPx;
  const clampedDomScrollTop = clamp(metrics.domScrollTopPx, 0, extraDomScrollPx);
  const currentScrollPx = safeViewportY < safeBaseY
    ? safeViewportY * safeRowHeight
    : scrollbackPx + clampedDomScrollTop;
  const isAtBottom = totalScrollPx <= 0 || currentScrollPx >= totalScrollPx - bottomTolerancePx;

  return {
    scrollbackPx,
    extraDomScrollPx,
    totalScrollPx,
    currentScrollPx,
    isAtBottom,
  };
}

export function resolveUnifiedScrollTarget(
  targetScrollPx: number,
  metrics: Pick<UnifiedScrollMetrics, 'baseY' | 'rowHeightPx' | 'extraDomScrollPx'>,
): UnifiedScrollTarget {
  const safeRowHeight = Math.max(1, metrics.rowHeightPx);
  const safeBaseY = Math.max(0, metrics.baseY);
  const scrollbackPx = safeBaseY * safeRowHeight;
  const extraDomScrollPx = Math.max(0, metrics.extraDomScrollPx);
  const totalScrollPx = scrollbackPx + extraDomScrollPx;
  const clampedScrollPx = clamp(targetScrollPx, 0, totalScrollPx);

  if (clampedScrollPx <= scrollbackPx) {
    const line = clamp(Math.round(clampedScrollPx / safeRowHeight), 0, safeBaseY);
    return { line, domScrollTopPx: 0, clampedScrollPx };
  }

  return {
    line: safeBaseY,
    domScrollTopPx: clamp(clampedScrollPx - scrollbackPx, 0, extraDomScrollPx),
    clampedScrollPx,
  };
}

export function computeThumbGeometry(
  trackHeightPx: number,
  viewportHeightPx: number,
  totalScrollPx: number,
  currentScrollPx: number,
  minThumbHeightPx = defaultMinThumbHeightPx,
): ThumbGeometry {
  if (totalScrollPx <= 0 || trackHeightPx <= 0 || viewportHeightPx <= 0) {
    return { isVisible: false, thumbHeightPx: 0, thumbTopPx: 0, maxThumbTopPx: 0 };
  }

  const contentHeightPx = viewportHeightPx + totalScrollPx;
  const rawThumbHeight = (viewportHeightPx / contentHeightPx) * trackHeightPx;
  const minHeight = Math.min(minThumbHeightPx, trackHeightPx);
  const thumbHeightPx = clamp(rawThumbHeight, minHeight, trackHeightPx);
  const maxThumbTopPx = Math.max(0, trackHeightPx - thumbHeightPx);
  const ratio = clamp(currentScrollPx / totalScrollPx, 0, 1);
  const thumbTopPx = ratio * maxThumbTopPx;

  return { isVisible: true, thumbHeightPx, thumbTopPx, maxThumbTopPx };
}

export function thumbTopToScrollPx(thumbTopPx: number, maxThumbTopPx: number, totalScrollPx: number): number {
  if (maxThumbTopPx <= 0 || totalScrollPx <= 0) {
    return 0;
  }

  return (clamp(thumbTopPx, 0, maxThumbTopPx) / maxThumbTopPx) * totalScrollPx;
}

export function computeDragStart(localY: number, thumbTopPx: number, thumbHeightPx: number): DragStartResult {
  if (localY >= thumbTopPx && localY <= thumbTopPx + thumbHeightPx) {
    return { grabOffsetY: localY - thumbTopPx, immediateThumbTopPx: undefined };
  }

  const grabOffsetY = thumbHeightPx / 2;
  return { grabOffsetY, immediateThumbTopPx: localY - grabOffsetY };
}

export function attachTerminalTouchScroll(options: TerminalTouchScrollOptions): TerminalTouchScrollController {
  const {
    terminal,
    touchTarget,
    scrollElement,
    screenElement,
    scrollbarElement,
    thumbElement,
    handleWheel = false,
    minThumbHeightPx = defaultMinThumbHeightPx,
  } = options;

  let isDisposed = false;
  let activePointerId: number | undefined;
  let dragGrabOffsetY = 0;
  let dragTrackTop = 0;
  let dragTrackHeight = 0;

  let touchAxis: 'none' | 'undecided' | 'vertical' | 'horizontal' = 'none';
  let touchStartX = 0;
  let touchStartY = 0;
  let touchLastY = 0;
  let touchLastTime = 0;
  let touchVelocityY = 0;
  let virtualScrollPx = 0;
  let wheelScrollPx: number | undefined;
  let wheelResetTimer: ReturnType<typeof setTimeout> | undefined;
  let inertiaFrameId: number | undefined;

  function readRowHeightPx(): number {
    const measuredElement = screenElement?.querySelector<HTMLElement>('.xterm-screen') ?? screenElement;
    if (measuredElement !== undefined && terminal.rows > 0 && measuredElement.offsetHeight > 0) {
      return measuredElement.offsetHeight / terminal.rows;
    }

    const fontSize = terminal.options.fontSize ?? 13;
    const lineHeight = terminal.options.lineHeight ?? 1.2;
    return Math.max(1, fontSize * lineHeight);
  }

  function readMetrics(): UnifiedScrollMetrics {
    const buffer = terminal.buffer.active;
    const rowHeightPx = readRowHeightPx();
    const viewportHeightPx = scrollElement?.clientHeight || touchTarget.clientHeight || terminal.rows * rowHeightPx;
    const extraDomScrollPx = scrollElement === undefined
      ? 0
      : Math.max(0, scrollElement.scrollHeight - scrollElement.clientHeight);
    const domScrollTopPx = scrollElement?.scrollTop ?? 0;

    return {
      baseY: buffer.baseY,
      viewportY: buffer.viewportY,
      rowHeightPx,
      viewportHeightPx,
      extraDomScrollPx,
      domScrollTopPx,
    };
  }

  function renderThumb(metrics: UnifiedScrollMetrics, overrideScrollPx?: number): ThumbGeometry {
    if (scrollbarElement === undefined || thumbElement === undefined) {
      return { isVisible: false, thumbHeightPx: 0, thumbTopPx: 0, maxThumbTopPx: 0 };
    }

    const state = computeUnifiedScrollState(metrics);
    const trackHeightPx = scrollbarElement.clientHeight;
    const currentScrollPx = overrideScrollPx ?? state.currentScrollPx;
    const geometry = computeThumbGeometry(
      trackHeightPx,
      metrics.viewportHeightPx,
      state.totalScrollPx,
      currentScrollPx,
      minThumbHeightPx,
    );

    scrollbarElement.classList.toggle('is-hidden', !geometry.isVisible);
    scrollbarElement.setAttribute('aria-hidden', geometry.isVisible ? 'false' : 'true');
    if (geometry.isVisible) {
      thumbElement.style.height = `${geometry.thumbHeightPx}px`;
      thumbElement.style.transform = `translateY(${geometry.thumbTopPx}px)`;
      const percent = state.totalScrollPx > 0 ? Math.round((clamp(currentScrollPx, 0, state.totalScrollPx) / state.totalScrollPx) * 100) : 100;
      scrollbarElement.setAttribute('aria-valuenow', String(percent));
    }

    return geometry;
  }

  function applyUnifiedScroll(targetScrollPx: number, metrics: UnifiedScrollMetrics): number {
    const resolved = resolveUnifiedScrollTarget(targetScrollPx, metrics);
    if (terminal.buffer.active.viewportY !== resolved.line) {
      terminal.scrollToLine(resolved.line);
    }

    if (scrollElement !== undefined && Math.abs(scrollElement.scrollTop - resolved.domScrollTopPx) > 0.5) {
      scrollElement.scrollTop = resolved.domScrollTopPx;
    }

    return resolved.clampedScrollPx;
  }

  function stopInertia(): void {
    if (inertiaFrameId !== undefined) {
      cancelAnimationFrame(inertiaFrameId);
      inertiaFrameId = undefined;
    }
  }

  function sync(): void {
    if (isDisposed || activePointerId !== undefined) {
      return;
    }

    renderThumb(readMetrics());
  }

  function isAtBottom(): boolean {
    return computeUnifiedScrollState(readMetrics()).isAtBottom;
  }

  function scrollToBottom(): void {
    stopInertia();
    const metrics = readMetrics();
    const state = computeUnifiedScrollState(metrics);
    applyUnifiedScroll(state.totalScrollPx, metrics);
    renderThumb(readMetrics());
  }

  function onScrollbarPointerDown(event: PointerEvent): void {
    if (scrollbarElement === undefined || thumbElement === undefined) {
      return;
    }

    if (event.pointerType === 'mouse' && event.button !== 0) {
      return;
    }

    const metrics = readMetrics();
    const state = computeUnifiedScrollState(metrics);
    if (state.totalScrollPx <= 0) {
      return;
    }

    stopInertia();
    event.preventDefault();
    event.stopPropagation();

    const rect = scrollbarElement.getBoundingClientRect();
    dragTrackTop = rect.top;
    dragTrackHeight = rect.height;
    const geometry = computeThumbGeometry(
      dragTrackHeight,
      metrics.viewportHeightPx,
      state.totalScrollPx,
      state.currentScrollPx,
      minThumbHeightPx,
    );
    if (!geometry.isVisible) {
      return;
    }

    const localY = event.clientY - dragTrackTop;
    const dragStart = computeDragStart(localY, geometry.thumbTopPx, geometry.thumbHeightPx);
    activePointerId = event.pointerId;
    dragGrabOffsetY = dragStart.grabOffsetY;
    scrollbarElement.classList.add('is-dragging');
    try {
      scrollbarElement.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events where pointer capture is unavailable.
    }

    if (dragStart.immediateThumbTopPx !== undefined) {
      const targetScroll = thumbTopToScrollPx(dragStart.immediateThumbTopPx, geometry.maxThumbTopPx, state.totalScrollPx);
      const clamped = applyUnifiedScroll(targetScroll, metrics);
      renderThumb(metrics, clamped);
    }
  }

  function onScrollbarPointerMove(event: PointerEvent): void {
    if (activePointerId === undefined || event.pointerId !== activePointerId || scrollbarElement === undefined) {
      return;
    }

    event.preventDefault();
    const metrics = readMetrics();
    const state = computeUnifiedScrollState(metrics);
    const geometry = computeThumbGeometry(
      dragTrackHeight || scrollbarElement.clientHeight,
      metrics.viewportHeightPx,
      state.totalScrollPx,
      state.currentScrollPx,
      minThumbHeightPx,
    );
    if (!geometry.isVisible) {
      return;
    }

    const desiredThumbTop = (event.clientY - dragTrackTop) - dragGrabOffsetY;
    const targetScroll = thumbTopToScrollPx(desiredThumbTop, geometry.maxThumbTopPx, state.totalScrollPx);
    const clamped = applyUnifiedScroll(targetScroll, metrics);
    renderThumb(metrics, clamped);
  }

  function endScrollbarDrag(event: PointerEvent): void {
    if (activePointerId === undefined || event.pointerId !== activePointerId || scrollbarElement === undefined) {
      return;
    }

    activePointerId = undefined;
    scrollbarElement.classList.remove('is-dragging');
    try {
      if (scrollbarElement.hasPointerCapture(event.pointerId)) {
        scrollbarElement.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore if capture was already released.
    }

    sync();
  }

  function onTouchStart(event: TouchEvent): void {
    stopInertia();
    if (event.touches.length !== 1) {
      touchAxis = 'none';
      return;
    }

    if (scrollbarElement !== undefined && event.target instanceof Node && scrollbarElement.contains(event.target)) {
      touchAxis = 'none';
      return;
    }

    const touch = event.touches[0];
    touchAxis = 'undecided';
    touchStartX = touch.clientX;
    touchStartY = touch.clientY;
    touchLastY = touch.clientY;
    touchLastTime = performance.now();
    touchVelocityY = 0;
    virtualScrollPx = computeUnifiedScrollState(readMetrics()).currentScrollPx;
  }

  function onTouchMove(event: TouchEvent): void {
    if (touchAxis === 'none' || event.touches.length !== 1) {
      touchAxis = 'none';
      return;
    }

    const touch = event.touches[0];
    const now = performance.now();

    if (touchAxis === 'undecided') {
      const totalDx = touch.clientX - touchStartX;
      const totalDy = touch.clientY - touchStartY;
      if (Math.hypot(totalDx, totalDy) < axisLockDistancePx) {
        return;
      }

      const canScrollHorizontally = scrollElement !== undefined && scrollElement.scrollWidth > scrollElement.clientWidth + 1;
      if (canScrollHorizontally && Math.abs(totalDx) > Math.abs(totalDy) * horizontalBiasRatio) {
        touchAxis = 'horizontal';
        return;
      }

      touchAxis = 'vertical';
      touchLastY = touch.clientY;
      touchLastTime = now;
      virtualScrollPx = computeUnifiedScrollState(readMetrics()).currentScrollPx;
    }

    if (touchAxis !== 'vertical') {
      return;
    }

    const metrics = readMetrics();
    const state = computeUnifiedScrollState(metrics);
    if (state.totalScrollPx <= 0) {
      return;
    }

    event.preventDefault();
    const dy = touch.clientY - touchLastY;
    const dt = Math.max(1, now - touchLastTime);
    touchLastY = touch.clientY;
    touchLastTime = now;

    const instantVelocity = dy / dt;
    touchVelocityY = touchVelocityY * 0.4 + instantVelocity * 0.6;
    virtualScrollPx = applyUnifiedScroll(virtualScrollPx - dy, metrics);
    renderThumb(metrics, virtualScrollPx);
  }

  function startInertia(initialVelocityY: number): void {
    let velocityY = initialVelocityY;
    let lastFrameTime = performance.now();

    const step = (now: number) => {
      if (isDisposed) {
        inertiaFrameId = undefined;
        return;
      }

      const dt = Math.max(1, Math.min(48, now - lastFrameTime));
      lastFrameTime = now;
      velocityY *= Math.pow(inertiaFrictionPerFrame, dt / standardFrameMilliseconds);
      if (Math.abs(velocityY) < stopInertiaVelocityPxPerMs) {
        inertiaFrameId = undefined;
        sync();
        return;
      }

      const metrics = readMetrics();
      const state = computeUnifiedScrollState(metrics);
      const nextScroll = virtualScrollPx - velocityY * dt;
      const clamped = applyUnifiedScroll(nextScroll, metrics);
      virtualScrollPx = clamped;
      renderThumb(metrics, clamped);

      if (clamped <= 0 || clamped >= state.totalScrollPx) {
        inertiaFrameId = undefined;
        return;
      }

      inertiaFrameId = requestAnimationFrame(step);
    };

    inertiaFrameId = requestAnimationFrame(step);
  }

  function onTouchEnd(): void {
    const wasVertical = touchAxis === 'vertical';
    const velocity = touchVelocityY;
    touchAxis = 'none';
    touchVelocityY = 0;

    if (wasVertical && Math.abs(velocity) >= minimumInertiaVelocityPxPerMs) {
      startInertia(velocity);
    }
  }

  function onWheel(event: WheelEvent): void {
    if (!handleWheel || Math.abs(event.deltaY) < Math.abs(event.deltaX)) {
      return;
    }

    const metrics = readMetrics();
    const state = computeUnifiedScrollState(metrics);
    if (state.totalScrollPx <= 0) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    stopInertia();

    let deltaPx = event.deltaY;
    if (event.deltaMode === 1) {
      deltaPx *= metrics.rowHeightPx;
    } else if (event.deltaMode === 2) {
      deltaPx *= metrics.viewportHeightPx;
    }

    const baseScroll = wheelScrollPx ?? state.currentScrollPx;
    const clamped = applyUnifiedScroll(baseScroll + deltaPx, metrics);
    wheelScrollPx = clamped;
    renderThumb(metrics, clamped);

    clearTimeout(wheelResetTimer);
    wheelResetTimer = setTimeout(() => {
      wheelScrollPx = undefined;
    }, 150);
  }

  const scrollDisposable = terminal.onScroll(() => sync());
  const writeParsedDisposable = terminal.onWriteParsed(() => sync());

  touchTarget.addEventListener('touchstart', onTouchStart, { passive: true });
  touchTarget.addEventListener('touchmove', onTouchMove, { passive: false });
  touchTarget.addEventListener('touchend', onTouchEnd, { passive: true });
  touchTarget.addEventListener('touchcancel', onTouchEnd, { passive: true });
  if (handleWheel) {
    touchTarget.addEventListener('wheel', onWheel, { capture: true, passive: false });
  }

  if (scrollElement !== undefined) {
    scrollElement.addEventListener('scroll', sync, { passive: true });
  }

  if (scrollbarElement !== undefined) {
    scrollbarElement.addEventListener('pointerdown', onScrollbarPointerDown);
    scrollbarElement.addEventListener('pointermove', onScrollbarPointerMove);
    scrollbarElement.addEventListener('pointerup', endScrollbarDrag);
    scrollbarElement.addEventListener('pointercancel', endScrollbarDrag);
    scrollbarElement.addEventListener('lostpointercapture', endScrollbarDrag);
  }

  const resizeObserver = new ResizeObserver(() => sync());
  resizeObserver.observe(touchTarget);
  if (screenElement !== undefined) {
    resizeObserver.observe(screenElement);
  }
  if (scrollbarElement !== undefined) {
    resizeObserver.observe(scrollbarElement);
  }

  sync();

  return {
    sync,
    isAtBottom,
    scrollToBottom,
    dispose() {
      isDisposed = true;
      stopInertia();
      clearTimeout(wheelResetTimer);
      resizeObserver.disconnect();
      scrollDisposable.dispose();
      writeParsedDisposable.dispose();
      touchTarget.removeEventListener('touchstart', onTouchStart);
      touchTarget.removeEventListener('touchmove', onTouchMove);
      touchTarget.removeEventListener('touchend', onTouchEnd);
      touchTarget.removeEventListener('touchcancel', onTouchEnd);
      if (handleWheel) {
        touchTarget.removeEventListener('wheel', onWheel, { capture: true });
      }
      if (scrollElement !== undefined) {
        scrollElement.removeEventListener('scroll', sync);
      }
      if (scrollbarElement !== undefined) {
        scrollbarElement.removeEventListener('pointerdown', onScrollbarPointerDown);
        scrollbarElement.removeEventListener('pointermove', onScrollbarPointerMove);
        scrollbarElement.removeEventListener('pointerup', endScrollbarDrag);
        scrollbarElement.removeEventListener('pointercancel', endScrollbarDrag);
        scrollbarElement.removeEventListener('lostpointercapture', endScrollbarDrag);
      }
    },
  };
}
