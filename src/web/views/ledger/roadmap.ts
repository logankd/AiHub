import type { LedgerData, LedgerDiagram } from '../../../server/ledger.ts';
import { createElement } from '../../shared/dom.ts';
import { buildLedgerHash, groupReadyLane, sizeWords } from './filter.ts';

interface MermaidApi {
  initialize(config: Record<string, unknown>): void;
  render(id: string, code: string): Promise<{ svg: string }>;
}

interface RenderedDiagram {
  signature: string;
  content: Node[];
}

const statusKey: { className: string; label: string; meaning: string }[] = [
  { className: 'is-ready', label: 'ready', meaning: 'nothing it needs is still outstanding' },
  { className: 'is-blocked', label: 'blocked', meaning: 'waits on an outstanding item' },
  { className: 'is-owed', label: 'live check owed', meaning: 'built, but not yet checked live' },
  { className: 'is-plain', label: 'done', meaning: 'finished' },
];

const renderedDiagrams = new Map<string, RenderedDiagram>();
let mermaidPromise: Promise<MermaidApi> | undefined;
let configuredTheme = '';
let renderCount = 0;

function currentTheme(): 'dark' | 'default' {
  const themeName = document.documentElement.dataset.theme;
  if (themeName === 'dark') {
    return 'dark';
  }

  if (themeName === 'light') {
    return 'default';
  }

  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'default';
}

function loadMermaid(): Promise<MermaidApi> {
  mermaidPromise ??= import('mermaid').then(module => module.default as unknown as MermaidApi);
  return mermaidPromise;
}

function createStatusKey(): HTMLElement {
  const keyElement = createElement('section', 'ledger-roadmap-key');
  keyElement.append(createElement('h3', 'ledger-roadmap-heading', 'Status key'));
  for (const entry of statusKey) {
    const entryElement = createElement('span', 'ledger-roadmap-key-entry');
    entryElement.append(createElement('span', `ledger-pill ${entry.className}`, entry.label), ` ${entry.meaning}`);
    keyElement.append(entryElement);
  }

  return keyElement;
}

function createReadyLane(data: LedgerData): HTMLElement {
  const laneElement = createElement('section', 'ledger-roadmap-lane');
  laneElement.append(createElement('h3', 'ledger-roadmap-heading', 'Ready to start, smallest first'));
  const groups = groupReadyLane(data.items);
  if (groups.length === 0) {
    laneElement.append(createElement('p', 'ledger-roadmap-empty', 'Nothing is ready to start.'));
    return laneElement;
  }

  for (const group of groups) {
    const groupElement = createElement('div', 'ledger-roadmap-group');
    const groupLabel = group.size === '' ? 'no size' : `${group.size} · ${sizeWords[group.size]}`;
    groupElement.append(createElement('span', 'ledger-roadmap-group-label', groupLabel));
    for (const item of group.items) {
      const chipElement = createElement('a', 'ledger-roadmap-chip', item.id) as HTMLAnchorElement;
      chipElement.href = buildLedgerHash({ view: 'outstanding', item: item.id });
      chipElement.title = item.title;
      groupElement.append(chipElement);
    }

    laneElement.append(groupElement);
  }

  return laneElement;
}

function createFailure(diagram: LedgerDiagram, reason: string): HTMLElement {
  const failureElement = createElement('div', 'ledger-roadmap-failure');
  failureElement.append(
    createElement('p', 'ledger-roadmap-failure-reason', `The diagram could not be drawn: ${reason}`),
    createElement('pre', 'ledger-roadmap-source', diagram.code),
  );
  return failureElement;
}

function parseSvg(svgText: string): Element {
  const svgDocument = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  if (svgDocument.querySelector('parsererror') === null) {
    return svgDocument.documentElement;
  }

  const htmlDocument = new DOMParser().parseFromString(svgText, 'text/html');
  const svgElement = htmlDocument.querySelector('svg');
  if (svgElement === null) {
    throw new Error('Mermaid returned no SVG');
  }

  return svgElement;
}

async function drawDiagram(diagramKey: string, diagram: LedgerDiagram, scrollElement: HTMLElement, theme: string): Promise<void> {
  const signature = `${theme}\n${diagram.code}`;
  const cached = renderedDiagrams.get(diagramKey);
  if (cached?.signature === signature) {
    scrollElement.replaceChildren(...cached.content);
    return;
  }

  try {
    const mermaid = await loadMermaid();
    if (configuredTheme !== theme) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme,
        flowchart: { useMaxWidth: false },
        themeVariables: { fontSize: '16px' },
      });
      configuredTheme = theme;
    }

    renderCount += 1;
    const { svg } = await mermaid.render(`ledger-diagram-${diagramKey}-${renderCount}`, diagram.code);
    const svgNode = document.importNode(parseSvg(svg), true);
    renderedDiagrams.set(diagramKey, { signature, content: [svgNode] });
    scrollElement.replaceChildren(svgNode);
  } catch (error) {
    scrollElement.replaceChildren(createFailure(diagram, error instanceof Error ? error.message : String(error)));
  }
}

function createFigure(diagram: LedgerDiagram, diagramKey: string, theme: string): HTMLElement {
  const figureElement = createElement('figure', 'ledger-roadmap-figure');
  const scrollElement = createElement('div', 'ledger-roadmap-scroll', 'Drawing the diagram...');
  const captionElement = createElement('figcaption', 'ledger-roadmap-caption');
  captionElement.append(createElement('strong', 'ledger-roadmap-caption-title', diagram.title));
  if (diagram.note !== '') {
    captionElement.append(createElement('span', 'ledger-roadmap-caption-note', diagram.note));
  }

  figureElement.append(captionElement, scrollElement);
  void drawDiagram(diagramKey, diagram, scrollElement, theme);
  return figureElement;
}

export function renderRoadmap(roadmapElement: HTMLElement, data: LedgerData): void {
  const theme = currentTheme();
  const figureElements = data.diagrams.map((diagram, index) => createFigure(diagram, String(index), theme));
  roadmapElement.replaceChildren(createStatusKey(), createReadyLane(data), ...figureElements);
}
