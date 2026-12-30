import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { ArticleCategoryNotice } from '~/components/Article/ArticleCategoryNotice';

const asAuthor = { viewer: { id: 1, username: 'author' }, flags: {} };
const story = { id: 1, name: 'story' };
const notice = page.getByText('This article is listed under', { exact: false });

test('tells the author which category their article is listed under when they picked another', async () => {
  renderWithTrpcWire(<ArticleCategoryNotice systemCategory={story} pickedId={2} />, asAuthor);
  await expect.element(notice).toHaveTextContent('listed under Story');
});

test.each([
  ['the pick is the category it is listed under', story, 1],
  ['the article has no category from a scan', null, 2],
])('says nothing when %s', async (_, systemCategory, pickedId) => {
  renderWithTrpcWire(
    <>
      <p>rendered</p>
      <ArticleCategoryNotice systemCategory={systemCategory} pickedId={pickedId} />
    </>,
    asAuthor
  );
  await expect.element(page.getByText('rendered')).toBeVisible();
  expect(notice.elements()).toHaveLength(0);
});
