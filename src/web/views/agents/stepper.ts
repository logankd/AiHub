import { createElement } from '../../shared/dom.ts';
import type { StoryState } from '../../shared/types.ts';

const phaseNames = ['sync', 'intake', 'grill', 'plan', 'implement', 'review', 'verify', 'commit'];

type SegmentState = 'done' | 'skipped' | 'current' | 'pending';

interface StoryProgress {
  segments: SegmentState[];
  currentIndex: number;
  isFinished: boolean;
  hasGate: boolean;
}

function parseItemIndexes(text: string): Set<number> {
  const indexes = new Set<number>();
  for (const item of text.split(/[;,]/)) {
    const match = /^\s*(\d)\s+([a-z]+)/i.exec(item);
    if (match !== null && phaseNames[Number(match[1])] === match[2].toLowerCase()) {
      indexes.add(Number(match[1]));
    }
  }

  return indexes;
}

function parseStoryProgress(story: StoryState): StoryProgress | undefined {
  const phaseText = story.phase.trim();
  const phaseMatch = /^(\d)\s+([a-z]+)$/i.exec(phaseText);
  const isFinished = /^done$/i.test(phaseText);
  const currentIndex = phaseMatch !== null && phaseNames[Number(phaseMatch[1])] === phaseMatch[2].toLowerCase() ? Number(phaseMatch[1]) : -1;
  if (!isFinished && currentIndex === -1) {
    console.warn('AiHub stepper: phase not recognised', { story: story.id, phase: story.phase, done: story.done, skipped: story.skipped });
    return undefined;
  }

  const doneIndexes = parseItemIndexes(story.done);
  const skippedIndexes = parseItemIndexes(story.skipped);
  const segments = Array.from(phaseNames.keys(), (index): SegmentState => {
    if (isFinished || doneIndexes.has(index)) {
      return 'done';
    }

    if (skippedIndexes.has(index)) {
      return 'skipped';
    }

    return index === currentIndex ? 'current' : 'pending';
  });
  const gate = story.gate.trim();
  return { segments, currentIndex, isFinished, hasGate: gate !== '' && gate !== '-' };
}

function describeSegment(name: string, index: number, state: SegmentState, isGate: boolean, gate: string): string {
  const position = `Phase ${index + 1} of ${phaseNames.length}`;
  if (state === 'current') {
    return isGate ? `${position}: ${name}, waiting at gate ${gate}` : `${position}: ${name}, in progress`;
  }

  return `${position}: ${name}, ${state}`;
}

export function createStepper(story: StoryState, costUsd: number | undefined): HTMLElement | undefined {
  const progress = parseStoryProgress(story);
  if (progress === undefined) {
    return undefined;
  }

  const gate = story.gate.trim();
  const stepperElement = createElement('span', 'story-stepper');
  const barElement = createElement('span', 'story-stepper-bar');
  barElement.setAttribute('role', 'img');
  const summary = progress.isFinished
    ? `All ${phaseNames.length} phases done`
    : `Phase ${progress.currentIndex + 1} of ${phaseNames.length}: ${phaseNames[progress.currentIndex]}${progress.hasGate ? `, waiting at gate ${gate}` : ''}`;
  barElement.setAttribute('aria-label', summary);
  progress.segments.forEach((state, index) => {
    const isGate = state === 'current' && progress.hasGate;
    const segmentElement = createElement('span', `story-stepper-segment is-${state}${isGate ? ' is-gate' : ''}`);
    segmentElement.title = describeSegment(phaseNames[index], index, state, isGate, gate);
    barElement.append(segmentElement);
  });
  stepperElement.append(barElement, createElement('span', 'story-stepper-label', progress.isFinished ? 'done' : phaseNames[progress.currentIndex]));
  if (costUsd !== undefined) {
    stepperElement.append(createElement('span', 'story-stepper-cost', `$${costUsd.toFixed(2)}`));
  }

  if (story.hasFindings) {
    const findingsLink = createElement('a', 'story-findings', 'findings') as HTMLAnchorElement;
    findingsLink.href = `/api/stories/${story.id}/findings`;
    findingsLink.target = '_blank';
    stepperElement.append(findingsLink);
  }

  return stepperElement;
}
