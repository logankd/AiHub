import { postJson, readErrorMessage } from '../../shared/api.ts';
import { showAlert } from '../../shared/dialog.ts';
import { createElement } from '../../shared/dom.ts';
import { openTerminal } from '../../terminal.ts';
import { agentsElement, agentsResizerElement, shellElement, shellResizerElement, shellToggleElement } from './elements.ts';
import { setUpNarrowLayout } from './layout.ts';
import { agentsWidthKey, isShellOpenKey, shellWidthKey } from './state.ts';

const minimumSideWidth = 200;
const minimumCentreWidth = 320;
const keyboardResizeStep = 20;

let disposeShell: (() => void) | undefined;

function makeResizable(resizerElement: HTMLElement, panelElement: HTMLElement, otherPanelElement: HTMLElement, widthKey: string, isOnRight: boolean): () => void {
  function setWidth(width: number): void {
    const workspaceElement = panelElement.parentElement ?? document.body;
    const workspaceStyle = getComputedStyle(workspaceElement);
    const workspaceContentWidth = workspaceElement.clientWidth - parseFloat(workspaceStyle.paddingLeft) - parseFloat(workspaceStyle.paddingRight);
    const resizersWidth = [...workspaceElement.querySelectorAll<HTMLElement>(':scope > .resizer')].reduce((totalWidth, resizer) => totalWidth + resizer.offsetWidth, 0);
    const maximumWidth = workspaceContentWidth - resizersWidth - minimumCentreWidth - otherPanelElement.offsetWidth;
    const clampedWidth = Math.round(Math.max(minimumSideWidth, Math.min(width, maximumWidth)));
    panelElement.style.width = `${clampedWidth}px`;
    localStorage.setItem(widthKey, String(clampedWidth));
    window.dispatchEvent(new Event('resize'));
  }

  resizerElement.addEventListener('pointerdown', pointerDownEvent => {
    pointerDownEvent.preventDefault();
    resizerElement.setPointerCapture(pointerDownEvent.pointerId);
    document.body.classList.add('is-resizing');
  });

  resizerElement.addEventListener('pointermove', pointerMoveEvent => {
    if (!resizerElement.hasPointerCapture(pointerMoveEvent.pointerId)) {
      return;
    }

    const panelBounds = panelElement.getBoundingClientRect();
    setWidth(isOnRight ? panelBounds.right - pointerMoveEvent.clientX : pointerMoveEvent.clientX - panelBounds.left);
  });

  resizerElement.addEventListener('pointerup', pointerUpEvent => {
    resizerElement.releasePointerCapture(pointerUpEvent.pointerId);
    document.body.classList.remove('is-resizing');
  });

  resizerElement.addEventListener('keydown', keyboardEvent => {
    const growKey = isOnRight ? 'ArrowLeft' : 'ArrowRight';
    const shrinkKey = isOnRight ? 'ArrowRight' : 'ArrowLeft';
    if (keyboardEvent.key === growKey) {
      setWidth(panelElement.offsetWidth + keyboardResizeStep);
    } else if (keyboardEvent.key === shrinkKey) {
      setWidth(panelElement.offsetWidth - keyboardResizeStep);
    }
  });

  return () => {
    const savedWidth = localStorage.getItem(widthKey);
    if (savedWidth !== null) {
      setWidth(Number(savedWidth));
    }
  };
}

async function setShellOpen(isOpen: boolean): Promise<void> {
  shellElement.hidden = !isOpen;
  shellResizerElement.hidden = !isOpen;
  shellToggleElement.setAttribute('aria-pressed', String(isOpen));
  localStorage.setItem(isShellOpenKey, String(isOpen));
  disposeShell?.();
  disposeShell = undefined;
  shellElement.replaceChildren();

  if (isOpen) {
    const selectedCwd = document.querySelector<HTMLElement>('.tab.is-selected')?.title;
    const response = await postJson('/api/shell', { cwd: selectedCwd });
    if (!response.ok) {
      await showAlert(await readErrorMessage(response));
      return;
    }

    const terminalElement = createElement('div', 'terminal-host');
    shellElement.append(terminalElement);
    disposeShell = openTerminal(terminalElement, (await response.json()).pid, undefined);
  }

  window.dispatchEvent(new Event('resize'));
}

export function setUpShell(): () => void {
  setUpNarrowLayout();
  shellToggleElement.addEventListener('click', () => void setShellOpen(shellToggleElement.getAttribute('aria-pressed') !== 'true'));
  const applyAgentsWidth = makeResizable(agentsResizerElement, agentsElement, shellElement, agentsWidthKey, false);
  const applyShellWidth = makeResizable(shellResizerElement, shellElement, agentsElement, shellWidthKey, true);
  return () => {
    applyAgentsWidth();
    applyShellWidth();
    if (localStorage.getItem(isShellOpenKey) === 'true') {
      void setShellOpen(true);
    }
  };
}
