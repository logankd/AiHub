interface SwipeHandlers {
  onRight?(): void;
  onLeft?(): void;
}

const thresholdPixels = 64;

export function attachSwipe(element: HTMLElement, handlers: SwipeHandlers): void {
  let startX = 0;
  let startY = 0;
  let activePointerId: number | undefined;

  element.addEventListener('pointerdown', pointerEvent => {
    if (pointerEvent.pointerType !== 'touch') {
      return;
    }

    activePointerId = pointerEvent.pointerId;
    startX = pointerEvent.clientX;
    startY = pointerEvent.clientY;
  });
  element.addEventListener('pointercancel', () => {
    activePointerId = undefined;
  });
  element.addEventListener('pointerup', pointerEvent => {
    if (pointerEvent.pointerType !== 'touch' || pointerEvent.pointerId !== activePointerId) {
      return;
    }

    activePointerId = undefined;
    const deltaX = pointerEvent.clientX - startX;
    const deltaY = pointerEvent.clientY - startY;
    if (Math.abs(deltaX) < thresholdPixels || Math.abs(deltaX) <= Math.abs(deltaY)) {
      return;
    }

    if (deltaX > 0) {
      handlers.onRight?.();
    } else {
      handlers.onLeft?.();
    }
  });
}
