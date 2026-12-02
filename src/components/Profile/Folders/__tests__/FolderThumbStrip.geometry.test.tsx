import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import { page, userEvent } from 'vitest/browser';
import { renderAtViewport } from '../../../../../test/geometry-setup';
import type { FolderItem } from '~/components/Profile/Folders/folder.utils';
import { FolderThumbStrip } from '~/components/Profile/Folders/FolderThumbStrip';

// A folder card's thumbnail strip: its scrollbar stays out of sight until hovered, and it scrolls
// to the thumbnail the card is showing.

// Eight items, the most a card shows; without a cover url each thumb is a plain block.
const items = Array.from(
  { length: 8 },
  (_, i) => ({ type: 'Image', id: i + 1, data: { id: i + 1, url: null } } as unknown as FolderItem)
);

const strip = (shownAt: number) => (
  <div style={{ width: 288 }}>
    <FolderThumbStrip items={items} shownAt={shownAt} onSelect={() => undefined} />
  </div>
);
const viewport = () => document.querySelector<HTMLElement>('.mantine-ScrollArea-viewport')!;
const scrollbar = () =>
  document.querySelector<HTMLElement>(
    '.mantine-ScrollArea-scrollbar[data-orientation="horizontal"]'
  );

afterEach(cleanup);

describe('FolderThumbStrip', () => {
  test('overflows with 8 items, and shows its scrollbar only while hovered', async () => {
    await renderAtViewport(strip(0), { width: 1280, height: 900 });
    expect(viewport().scrollWidth).toBeGreaterThan(viewport().clientWidth);
    expect(scrollbar()?.dataset.state ?? 'hidden').toBe('hidden');

    await userEvent.hover(page.getByLabelText('Show item 2'));
    await vi.waitFor(() => expect(scrollbar()?.dataset.state).toBe('visible'));
  });

  test('scrolls to the thumbnail the card moves to', async () => {
    const { result } = await renderAtViewport(strip(0), { width: 1280, height: 900 });
    const last = page.getByLabelText('Show item 8').element();
    expect(last.getBoundingClientRect().right).toBeGreaterThan(
      viewport().getBoundingClientRect().right
    );

    await (await result).rerender(strip(7));
    await vi.waitFor(
      () => {
        const view = viewport().getBoundingClientRect();
        const thumb = last.getBoundingClientRect();
        expect(thumb.left).toBeGreaterThanOrEqual(view.left);
        expect(thumb.right).toBeLessThanOrEqual(view.right);
      },
      { timeout: 5000 }
    );
  });
});
