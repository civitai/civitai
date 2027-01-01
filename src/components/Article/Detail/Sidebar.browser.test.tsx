import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { cleanup } from 'vitest-browser-react';
import type * as CreatorCardModule from '~/components/CreatorCard/CreatorCard';
import { renderWithProviders } from '../../../../test/component-setup';

vi.mock('~/components/CreatorCard/CreatorCard', async (importOriginal) => ({
  ...(await importOriginal<typeof CreatorCardModule>()),
  SmartCreatorCard: () => null,
}));

import '~/styles/globals.css';
import { Sidebar } from '~/components/Article/Detail/Sidebar';

const KEY = 'article-active-accordion-v2';
const OLD_KEY = 'article-active-accordion';
const zip = { id: 1, name: 'songs.zip', sizeKB: 2048, url: 'https://example.com/songs.zip' };

async function renderSidebar({
  attachments = [zip],
  width = 1000,
  height = 800,
  headings = 1,
  rest = null as React.ReactNode,
} = {}) {
  await page.viewport(width, height);
  renderWithProviders(
    <div>
      <article>
        {Array.from({ length: headings }, (_, i) => (
          <h2 key={i} id={`heading-${i}`}>
            Heading {i}
          </h2>
        ))}
      </article>
      <Sidebar
        articleId={1}
        attachments={attachments as never}
        creator={{} as never}
        hiddenNotice={rest}
      />
    </div>
  );
  // The contents read the article's headings after mount; on a phone they are drawn but hidden.
  await vi.waitFor(() => expect(document.body.textContent).toContain('Table of Contents'));
}

const expanded = (name: string) =>
  page.getByRole('button', { name }).element().getAttribute('aria-expanded');

afterEach(() => {
  cleanup();
  localStorage.removeItem(KEY);
  localStorage.removeItem(OLD_KEY);
});

describe('article sidebar accordion', () => {
  test('an article with attachments opens them', async () => {
    await renderSidebar();
    expect(expanded('Attachments')).toBe('true');
    expect(expanded('Table of Contents')).toBe('false');
  });

  // The old key's 'toc' was written for every reader who ever opened an article, chosen or not.
  test('a returning reader with the old stored contents still gets the attachments', async () => {
    localStorage.setItem(OLD_KEY, JSON.stringify('toc'));
    await renderSidebar();
    expect(expanded('Attachments')).toBe('true');
  });

  test('without attachments the contents are open', async () => {
    await renderSidebar({ attachments: [] });
    expect(expanded('Table of Contents')).toBe('true');
  });

  test('the item the reader last opened stays open', async () => {
    localStorage.setItem(KEY, JSON.stringify('toc'));
    await renderSidebar();
    expect(expanded('Table of Contents')).toBe('true');
  });

  // On a phone the contents are hidden, so a stored 'toc' left every item there collapsed.
  test('on a phone the hidden contents never hold the open state', async () => {
    localStorage.setItem(KEY, JSON.stringify('toc'));
    await renderSidebar({ width: 400 });
    expect(expanded('Attachments')).toBe('true');
  });

  // A sidebar that scrolls itself hides the creator card below a fold readers don't know is there.
  test('a long table of contents scrolls on its own, not the whole sidebar', async () => {
    await renderSidebar({ attachments: [], height: 560, headings: 30 });
    const aside = document.querySelector('aside')!;
    expect(getComputedStyle(aside).overflowY).toBe('visible');
    const list = page.getByRole('list', { name: 'Table of contents' }).element();
    expect(list.getBoundingClientRect().height).toBeLessThanOrEqual(300);
  });

  test('a short table of contents is only as tall as its entries', async () => {
    await renderSidebar({ attachments: [], headings: 2 });
    const list = page.getByRole('list', { name: 'Table of contents' }).element();
    const entries = list.querySelectorAll('a');
    const contentHeight =
      entries[entries.length - 1].getBoundingClientRect().bottom -
      entries[0].getBoundingClientRect().top;
    expect(list.getBoundingClientRect().height).toBeLessThanOrEqual(contentHeight + 1);
  });

  // The sidebar is sticky: whatever runs past the visible height (the creator card) can't be reached.
  test('the contents give up room so the whole sidebar fits the visible height', async () => {
    // Sized so the list lands between its 120px floor and 300px cap whether the accordion header
    // renders styled (~44px) or unstyled (~172px), so the fit check fails without the clamp either way.
    const rest = <div style={{ height: 270 }} />;
    await renderSidebar({ attachments: [], height: 800, headings: 30, rest });
    // The viewport minus the header counted twice (2 * 60), the footer (45) and the sticky gap (2 * 16).
    const room = 800 - 2 * 60 - 45 - 2 * 16;
    await vi.waitFor(() =>
      expect(document.querySelector('aside')!.getBoundingClientRect().height).toBeLessThanOrEqual(
        room + 1
      )
    );
    const list = page.getByRole('list', { name: 'Table of contents' }).element();
    expect(list.getBoundingClientRect().height).toBeLessThan(300);
  });
});

const contents = () =>
  Array.from(document.querySelectorAll('[aria-label="Table of contents"] li'), (li) =>
    li.textContent?.trim()
  );

const articleWithSidebar = (articleId: number, headings: string[]) => (
  <div>
    <article>
      {headings.map((heading) => (
        <h2 key={heading} id={heading}>
          {heading}
        </h2>
      ))}
    </article>
    <Sidebar articleId={articleId} attachments={[] as never} creator={{} as never} />
  </div>
);

describe('article sidebar contents', () => {
  // The page can keep one sidebar mounted when the next article is already cached. Do not pass a key
  // here: the remount has to come from `Sidebar` itself.
  test('lists the open article headings as the article changes in place', async () => {
    await page.viewport(1000, 800);
    const screen = await renderWithProviders(articleWithSidebar(1, ['Alpha']));
    await vi.waitFor(() => expect(contents()).toEqual(['Alpha']));

    for (const [articleId, headings] of [
      [2, ['Bravo']],
      [1, ['Alpha']],
      [3, []],
      [1, ['Alpha']],
    ] as const) {
      await screen.rerender(articleWithSidebar(articleId, [...headings]));
      await vi.waitFor(() => expect(contents()).toEqual(headings));
    }
  });
});
