import { fetchJson, fetchJsonIfAvailable } from '../shared/api.ts';
import { appState, onChange } from '../shared/appState.ts';
import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import { getFactoryOverview, isFactoryAvailable, onFactoryChange, readFactorySignature, refreshFactoryOverview } from '../shared/factoryState.ts';
import { createSkeleton, createSkeletonClock } from '../shared/skeleton.ts';
import type { ConfigView, CostSummary, HostedChatRow, RunEvent, StoryRuns, StoryState, TokenTotals, View } from '../shared/types.ts';
import { createPollLoop } from '../shell/poller.ts';
import { navigate } from '../shell/router.ts';
import { describeChatStatus } from './agents/format.ts';
import { foldRunEvents } from './agents/fold.ts';
import { createLostChatButtons } from './agents/lostChats.ts';
import { storyFieldClass, storyNameClass } from './agents/state.ts';
import { createStepper } from './agents/stepper.ts';
import { getStoryCostUsd } from './agents/storyCosts.ts';
import { createQualityScorecardElement } from './qualityScorecard.ts';

const pollIntervalMilliseconds = 3000;
const openTimelineKeys = new Set<string>();

const hideDoneInputElement = document.querySelector<HTMLInputElement>('#hide-done')!;
const storiesListElement = document.querySelector<HTMLElement>('#stories-list')!;

let isActive = false;
let storiesListSignature = '';
let stories: StoryState[] = [];
let storyRoots: string[] = [];
let timelineStoryId: string | undefined;
let cursorStoryId: string | undefined;
let timelineRuns: StoryRuns | undefined;
let skeletonElement: HTMLElement | undefined;
let scorecardDetailVersion = 0;
let hasAttemptedFactoryFetch = false;
const skeletonClock = createSkeletonClock('stories');

function listLostChats(): HostedChatRow[] {
  return appState.hostedChats.filter(chat => chat.state === 'lost' && chat.sessionId !== undefined);
}

function describeTokens(tokens: TokenTotals): string {
  const { input, output, cacheWrite5m, cacheWrite1h, cacheRead } = tokens;
  return `${input} in, ${output} out, ${cacheWrite5m + cacheWrite1h} cache write, ${cacheRead} cache read`;
}

function describeCost(cost: CostSummary): string {
  const tokenText = describeTokens(cost.tokens);
  const unpricedText = cost.unpricedModels.length === 0 ? '' : ` (unpriced: ${cost.unpricedModels.join(', ')})`;
  if (cost.costUsd === undefined) {
    return `story tokens: ${tokenText}${unpricedText}`;
  }

  return `story ${cost.isEstimated ? 'est. ' : ''}$${cost.costUsd.toFixed(2)}, tokens: ${tokenText}${unpricedText}`;
}

function createCostElement(cost: CostSummary): HTMLElement {
  const costElement = createElement('details', 'run-cost');
  costElement.append(createElement('summary', '', describeCost(cost)));
  for (const part of cost.parts) {
    const partCost = part.costUsd === undefined ? 'unpriced' : `$${part.costUsd.toFixed(2)}`;
    costElement.append(createElement('div', 'run-cost-part', `${part.label}: ${partCost}, ${describeTokens(part.tokens)}`));
  }

  if (cost.missingSessionIds.length > 0) {
    const missingText = `not counted, transcript not found: ${cost.missingSessionIds.map(sessionId => sessionId.slice(0, 8)).join(', ')}`;
    costElement.append(createElement('div', 'run-cost-part', missingText));
  }

  return costElement;
}

function bindOpenKey(detailsElement: HTMLDetailsElement, openKey: string): void {
  detailsElement.open = openTimelineKeys.has(openKey);
  detailsElement.addEventListener('toggle', () => {
    if (detailsElement.open) {
      openTimelineKeys.add(openKey);
    } else {
      openTimelineKeys.delete(openKey);
    }
  });
}

function createEventElement(runId: string, event: RunEvent, eventIndex: number): HTMLElement {
  const eventElement = createElement('div', 'run-event');
  eventElement.append(
    createElement('span', 'run-time', event.ts.slice(11, 19)),
    createElement('span', 'run-kind', event.kind),
    createElement('span', 'run-source', event.source),
    createElement('span', 'run-text', event.text ?? ''),
  );
  const { ts, runId: eventRunId, story, sessionId, source, kind, text, ...detailFields } = event as RunEvent & Record<string, unknown>;
  if (Object.keys(detailFields).length > 0) {
    const detailsElement = createElement('details', 'run-details') as HTMLDetailsElement;
    detailsElement.append(createElement('summary', 'run-summary', 'details'), createElement('pre', 'run-json', JSON.stringify(detailFields, null, 2)));
    bindOpenKey(detailsElement, `event|${runId}|${eventIndex}`);
    eventElement.append(detailsElement);
  }

  return eventElement;
}

function createTimelineElement(storyRuns: StoryRuns): HTMLElement {
  const timelineElement = createElement('div', 'story-timeline');
  let entryCount = 0;
  let groupCount = 0;
  let largestGroup = 0;
  if (storyRuns.cost !== undefined) {
    timelineElement.append(createCostElement(storyRuns.cost));
  }

  if (storyRuns.runs.length === 0) {
    timelineElement.append(createElement('div', 'run-empty', 'no runs logged yet'));
  }

  for (const run of [...storyRuns.runs].reverse()) {
    const runElement = createElement('div', 'run');
    runElement.append(createElement('strong', 'run-id', `run ${run.runId}`));
    const groups = foldRunEvents(run.events);
    entryCount += run.events.length;
    groupCount += groups.length;
    largestGroup = Math.max(largestGroup, ...groups.map(group => group.count));
    let nextEventIndex = 0;
    for (const group of groups) {
      const firstEventIndex = nextEventIndex;
      nextEventIndex += group.count;
      if (group.count === 1) {
        runElement.append(createEventElement(run.runId, group.first, firstEventIndex));
        continue;
      }

      const groupElement = createElement('details', 'run-group') as HTMLDetailsElement;
      groupElement.append(createElement('summary', 'run-group-summary', `${group.first.kind} ${group.first.source} ×${group.count}`));
      group.items.forEach((event, eventOffset) => {
        groupElement.append(createEventElement(run.runId, event, firstEventIndex + eventOffset));
      });

      bindOpenKey(groupElement, `group|${run.runId}|${firstEventIndex}`);
      runElement.append(groupElement);
    }

    timelineElement.append(runElement);
  }

  if (largestGroup > 1) {
    console.debug('AiHub timeline: folded', { view: 'stories', entryCount, groupCount, largestGroup });
  }

  return timelineElement;
}

async function loadTimeline(): Promise<void> {
  if (timelineStoryId === undefined) {
    timelineRuns = undefined;
    return;
  }

  const timelineUrl = `/api/stories/${timelineStoryId}/runs`;
  try {
    timelineRuns = await fetchJson<StoryRuns>(timelineUrl);
  } catch (error) {
    console.warn(`Timeline for story ${timelineStoryId} could not be loaded from ${timelineUrl}: ${String(error)}. Closing the timeline.`);
    timelineStoryId = undefined;
    timelineRuns = undefined;
  }
}

function listVisibleStories(): StoryState[] {
  return stories.filter(story => !hideDoneInputElement.checked || !story.isDone);
}

async function toggleTimeline(storyId: string): Promise<void> {
  timelineStoryId = storyId === timelineStoryId ? undefined : storyId;
  await loadTimeline();
  renderStoriesList();
}

const storiesListKeys = {
  move(delta: number): void {
    const visibleStories = listVisibleStories();
    if (visibleStories.length === 0) {
      return;
    }

    const currentIndex = visibleStories.findIndex(story => story.id === cursorStoryId);
    const startIndex = delta > 0 ? -1 : visibleStories.length;
    const nextIndex = Math.max(0, Math.min(visibleStories.length - 1, (currentIndex === -1 ? startIndex : currentIndex) + delta));
    cursorStoryId = visibleStories[nextIndex].id;
    renderStoriesList();
    storiesListElement.querySelector('.story-row.is-cursor')?.scrollIntoView({ block: 'nearest' });
  },
  open(): void {
    if (cursorStoryId !== undefined) {
      void toggleTimeline(cursorStoryId);
    }
  },
};

function renderStoriesList(): void {
  const lostChats = listLostChats();
  const visibleStories = listVisibleStories();
  const storyCosts = visibleStories.map(story => getStoryCostUsd(story.id));
  const factoryOverview = getFactoryOverview();
  const signature = JSON.stringify([hideDoneInputElement.checked, visibleStories, timelineStoryId, timelineRuns, lostChats, cursorStoryId, stories.length, storyRoots, storyCosts, readFactorySignature(), scorecardDetailVersion]);
  if (signature === storiesListSignature) {
    return;
  }

  storiesListSignature = signature;
  storiesListElement.replaceChildren();
  if (stories.length === 0) {
    storiesListElement.append(createEmptyState({ title: 'Stories', text: `No stories under ${storyRoots.join(', ')}: add a story root in Settings`, fixLabel: 'Open Settings', onFix: () => navigate('settings') }));
  } else if (visibleStories.length === 0) {
    storiesListElement.append(createEmptyState({ title: 'Stories', text: 'All stories are done: untick hide done to see them' }));
  }

  visibleStories.forEach((story, storyIndex) => {
    const rowClasses = ['story-row', story.isDone ? 'is-done' : '', story.id === cursorStoryId ? 'is-cursor' : ''];
    const rowElement = createElement('div', rowClasses.filter(className => className !== '').join(' '));
    const stepperElement = createStepper(story, storyCosts[storyIndex]);
    rowElement.append(createElement('strong', storyNameClass, story.id));
    if (stepperElement === undefined) {
      rowElement.append(
        createElement('span', storyFieldClass, `phase: ${story.phase}`),
        createElement('span', storyFieldClass, `slice: ${story.slice}`),
        createElement('span', storyFieldClass, `gate: ${story.gate}`),
      );
    } else {
      rowElement.append(stepperElement, createElement('span', storyFieldClass, `slice ${story.slice}`));
    }

    rowElement.append(createElement('span', storyFieldClass, `next: ${story.next}`));
    if (story.unparsedLines.length > 0) {
      rowElement.append(createElement('span', 'story-status', `unparsed state.md lines: ${story.unparsedLines.join(' | ')}`));
    }

    const lostChat = lostChats.find(chat => chat.story?.id === story.id);
    if (lostChat !== undefined) {
      rowElement.append(createElement('span', 'story-status', describeChatStatus(undefined, story, lostChat, lostChats)!.text), ...createLostChatButtons(lostChat));
    }

    const timelineButton = createElement('button', 'story-timeline-toggle pill-button', story.id === timelineStoryId ? 'hide timeline' : 'timeline');
    timelineButton.addEventListener('click', () => void toggleTimeline(story.id));
    rowElement.append(timelineButton);
    storiesListElement.append(rowElement);
    const scorecardElement = createQualityScorecardElement(factoryOverview?.qualityGatesByStory[story.id], {
      onDetailLoaded: () => {
        scorecardDetailVersion += 1;
        renderStoriesList();
      },
    });
    if (scorecardElement !== undefined) {
      storiesListElement.append(scorecardElement);
    }

    if (story.id === timelineStoryId && timelineRuns !== undefined) {
      storiesListElement.append(createTimelineElement(timelineRuns));
    }
  });
}

async function refreshStories(): Promise<void> {
  if (!isFactoryAvailable() && !hasAttemptedFactoryFetch) {
    hasAttemptedFactoryFetch = true;
    void refreshFactoryOverview();
  }

  stories = await fetchJson<StoryState[]>('/api/stories');
  if (stories.length === 0) {
    storyRoots = (await fetchJsonIfAvailable<ConfigView>('/api/config'))?.storyRoots ?? storyRoots;
  }

  await loadTimeline();
  renderStoriesList();
}

async function refreshStoriesAndClearSkeleton(): Promise<void> {
  try {
    await refreshStories();
  } finally {
    if (skeletonElement !== undefined) {
      skeletonElement.remove();
      skeletonElement = undefined;
      skeletonClock.clear();
    }
  }
}

const storiesLoop = createPollLoop(refreshStoriesAndClearSkeleton, pollIntervalMilliseconds, ['stories', 'sessions']);

export const storiesView: View = {
  route: 'stories',
  listKeys: storiesListKeys,
  mount() {
    skeletonElement = createSkeleton(5, 'stories');
    storiesListElement.append(skeletonElement);
    hideDoneInputElement.addEventListener('change', renderStoriesList);
    onChange(() => {
      if (isActive) {
        renderStoriesList();
      }
    });
    onFactoryChange(() => {
      if (isActive) {
        renderStoriesList();
      }
    });
  },
  show(params) {
    skeletonClock.start();
    isActive = true;
    if (params.story !== undefined) {
      cursorStoryId = params.story;
    }

    storiesListSignature = '';
    storiesLoop.start();
  },
  hide() {
    isActive = false;
    storiesLoop.stop();
  },
};
