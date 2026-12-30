import { expect, it } from 'vitest';
import { shownArticleCategory } from '~/shared/utils/article-category';

const story = { id: 1, name: 'story' };
const event = { id: 2, name: 'event', isCategory: true };
const anime = { id: 3, name: 'anime', isCategory: false };

it('shows the category the article is listed under, not the one its author picked', () => {
  expect(shownArticleCategory({ systemCategory: story, tags: [anime, event] })).toEqual(story);
});

// `undefined`: a search document indexed before the field existed.
it.each([null, undefined])("shows the author's pick while the system category is %s", (none) => {
  expect(shownArticleCategory({ systemCategory: none, tags: [anime, event] })).toEqual(event);
  expect(shownArticleCategory({ systemCategory: none, tags: [anime] })).toBeUndefined();
});
