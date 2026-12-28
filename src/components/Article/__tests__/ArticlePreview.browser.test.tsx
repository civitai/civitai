import { afterEach, beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { ArticlePreviewButton } from '~/components/Article/ArticlePreviewButton';

let wire: ReturnType<typeof installTrpcWire>;
beforeEach(() => {
  wire = installTrpcWire({});
});
afterEach(() => wire.restore());

test('🔴 previews what is not saved yet, and a link in it does not leave the page', async () => {
  await page.viewport(1280, 900);
  renderWithTrpcWire(
    <ArticlePreviewButton
      getDraft={() => ({
        author: { id: 1, username: 'author' },
        title: 'Not saved',
        content:
          '<div data-type="callout" data-kind="tip"><p>a tip</p></div><p><a href="#left-the-page">a link</a></p>',
        tags: ['robots'],
        attachments: [],
        isOfficial: false,
      })}
    />,
    { viewer: { id: 1, username: 'author' }, flags: {} }
  );
  await userEvent.click(page.getByRole('button', { name: 'Preview as a reader' }));
  await expect.element(page.getByRole('heading', { name: 'Not saved' })).toBeInTheDocument();
  await expect
    .poll(() => document.querySelector('article [data-type="callout"]')?.textContent)
    .toBe('a tip');

  await userEvent.click(page.getByText('a link'));
  expect(window.location.hash).toBe('');
});
