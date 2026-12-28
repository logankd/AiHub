import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import { getFactoryOverview, onFactoryChange } from '../shared/factoryState.ts';
import type { StoryState, View } from '../shared/types.ts';
import { createPhoneScorecardPill } from '../views/qualityScorecard.ts';
import { loadFeeds, onPhoneTopic } from './live.ts';

let stories: StoryState[] = [];
let hasLoaded = false;
let isShown = false;
let contentElement: HTMLElement | undefined;

function createStoryRow(story: StoryState): HTMLElement {
  const rowElement = createElement('div', story.isDone ? 'phone-story-row is-done' : 'phone-story-row');
  rowElement.dataset.story = story.id;
  const gateText = story.gate === '' || story.isDone ? '' : `Open gate: ${story.gate}`;
  rowElement.append(createElement('div', 'phone-story-id', story.id), createElement('div', 'phone-story-phase', story.isDone ? 'done' : story.phase));
  if (gateText !== '') {
    rowElement.append(createElement('div', 'phone-story-gate', gateText));
  }

  const scorecardPill = createPhoneScorecardPill(getFactoryOverview()?.qualityGatesByStory[story.id]);
  if (scorecardPill !== undefined) {
    rowElement.append(scorecardPill);
  }

  return rowElement;
}

function render(): void {
  if (contentElement === undefined || !isShown) {
    return;
  }

  if (stories.length === 0) {
    contentElement.replaceChildren(createEmptyState({ title: hasLoaded ? 'No stories' : 'Loading stories', text: hasLoaded ? 'Stories from the story roots show here.' : 'Reading the stories.' }));
    return;
  }

  contentElement.replaceChildren(createElement('h1', 'phone-heading', 'Stories'), ...stories.map(createStoryRow));
}

function applyStories(payload: unknown): void {
  if (!Array.isArray(payload)) {
    console.warn('AiHub phone stories: the stories topic was not a list. The list keeps its last value.');
    return;
  }

  stories = payload as StoryState[];
  hasLoaded = true;
  render();
}

export const phoneStoriesView: View = {
  route: 'stories',
  mount(sectionElement) {
    contentElement = createElement('div', 'phone-stories');
    sectionElement.append(contentElement);
    onPhoneTopic('stories', applyStories);
    onFactoryChange(() => {
      render();
    });
  },
  show() {
    isShown = true;
    render();
    void loadFeeds();
  },
  hide() {
    isShown = false;
  },
};
