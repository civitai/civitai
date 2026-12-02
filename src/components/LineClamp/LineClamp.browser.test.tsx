// The harness loads no Mantine CSS, and without it `lineClamp` truncates nothing.
import '@mantine/core/styles.layer.css';
import { MantineProvider } from '@mantine/core';
import { useState } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { STICKER_SIZE, stickerInlineStyle } from '~/shared/utils/sticker-token';
import { LineClamp } from './LineClamp';

const LONG = 'roaring lion head with a vast cosmic purple mane '.repeat(20);

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

function Harness({
  initial,
  next,
  variant,
}: {
  initial: string;
  next: string;
  variant?: 'inline' | 'block';
}) {
  const [text, setText] = useState(initial);
  return (
    <div style={{ width: 300, whiteSpace: 'pre-line' }}>
      <button onClick={() => setText(next)}>change</button>
      <LineClamp lh={1.3} variant={variant}>
        {text}
      </LineClamp>
    </div>
  );
}

describe('LineClamp', () => {
  test('a truncated prompt offers Show more, and toggles back after Show less', async () => {
    await renderWithProviders(<Harness initial={LONG} next={LONG} />);

    await page.getByText('Show more').click();
    // Show less must survive the resize its own expansion causes.
    await nextFrame();
    await nextFrame();
    expect(page.getByText('Show less').query()).not.toBeNull();

    await page.getByText('Show less').click();
    await expect.element(page.getByText('Show more')).toBeVisible();
  });

  test('text that grows the box at the same width offers Show more', async () => {
    await renderWithProviders(<Harness initial="short" next={LONG} />);
    await expect.element(page.getByText('short')).toBeVisible();
    expect(page.getByText('Show more').query()).toBeNull();

    await page.getByRole('button', { name: 'change' }).click();
    await expect.element(page.getByText('Show more')).toBeVisible();
  });

  test('text that overflows without changing the box height offers Show more', async () => {
    // Three lines fill the clamp exactly, so a fourth changes no size the observer can see.
    await renderWithProviders(<Harness initial={'a\nb\nc'} next={'a\nb\nc\nd'} />);
    await expect.element(page.getByText(/^a\s*b\s*c$/)).toBeVisible();
    expect(page.getByText('Show more').query()).toBeNull();

    await page.getByRole('button', { name: 'change' }).click();
    await expect.element(page.getByText('Show more')).toBeVisible();
  });

  describe('a one-line comment ending in an inline sticker', () => {
    // The sticker stands past its line box by a few pixels, which reads as overflow under the clamp.
    const sticker = (
      <img
        alt="sticker"
        width={STICKER_SIZE.inline}
        height={STICKER_SIZE.inline}
        src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='22' height='22'/%3E"
        style={{ display: 'inline-block', ...stickerInlineStyle(STICKER_SIZE.inline) }}
      />
    );
    // The style is what `text-sm` gives a comment (the harness loads no Tailwind): a line shorter than the sticker.
    const Comment = ({ text, width = 300 }: { text: string; width?: number }) => (
      <div style={{ width }}>
        <LineClamp variant="block" lineClamp={3} style={{ fontSize: 14, lineHeight: '20px' }}>
          <p style={{ margin: 0 }}>
            {text} {sticker}
          </p>
        </LineClamp>
      </div>
    );

    // A clipped pixel is not hit-testable: elementFromPoint finds whatever is behind it.
    const stickerEdgesShow = () => {
      const img = document.querySelector('img[alt="sticker"]') as HTMLImageElement;
      const box = img.getBoundingClientRect();
      const x = box.left + box.width / 2;
      return [box.top + 1, box.bottom - 1].map((y) => document.elementFromPoint(x, y) === img);
    };

    test('offers no Show more and shows the whole sticker', async () => {
      await renderWithProviders(<Comment text="nice" />);
      await expect.element(page.getByAltText('sticker')).toBeInTheDocument();
      await nextFrame();
      expect(page.getByText('Show more').query()).toBeNull();
      expect(stickerEdgesShow()).toEqual([true, true]);
    });

    test('still clamps when the comment is long', async () => {
      await renderWithProviders(<Comment text={LONG} />);
      await expect.element(page.getByText('Show more')).toBeVisible();
    });

    const Paragraphs = ({ lines }: { lines: string[] }) => (
      <div style={{ width: 300 }}>
        <LineClamp variant="block" lineClamp={3} style={{ fontSize: 14, lineHeight: '20px' }}>
          {lines.map((line) => (
            <p key={line} style={{ margin: '0 0 8px' }}>
              {line}
            </p>
          ))}
        </LineClamp>
      </div>
    );

    test('two short paragraphs within three lines offer no Show more', async () => {
      await renderWithProviders(<Paragraphs lines={['first', 'second']} />);
      await expect.element(page.getByText('second')).toBeVisible();
      await nextFrame();
      expect(page.getByText('Show more').query()).toBeNull();
    });

    test('four paragraphs with margins clamp', async () => {
      await renderWithProviders(<Paragraphs lines={['one', 'two', 'three', 'four']} />);
      await expect.element(page.getByText('Show more')).toBeVisible();
    });

    test('clamps and unclamps as a resize crosses the line limit, and stays put', async () => {
      function Resizing() {
        const [width, setWidth] = useState(600);
        return (
          <>
            <button onClick={() => setWidth(100)}>narrow</button>
            <button onClick={() => setWidth(600)}>wide</button>
            <Comment text="roaring lion head with a vast cosmic purple mane" width={width} />
          </>
        );
      }
      const settled = async () => {
        for (let i = 0; i < 4; i++) await nextFrame();
        return page.getByText('Show more').query() !== null;
      };
      await renderWithProviders(<Resizing />);
      expect(await settled()).toBe(false);

      await page.getByRole('button', { name: 'narrow' }).click();
      expect(await settled()).toBe(true);
      expect(await settled()).toBe(true);

      await page.getByRole('button', { name: 'wide' }).click();
      expect(await settled()).toBe(false);
      expect(await settled()).toBe(false);
      expect(stickerEdgesShow()).toEqual([true, true]);
    });
  });

  test('server-rendered text arrives clamped, before any measure', () => {
    for (const variant of ['inline', 'block'] as const) {
      const html = renderToString(
        <MantineProvider>
          <LineClamp variant={variant}>{LONG}</LineClamp>
        </MantineProvider>
      );
      expect(html).toContain('data-line-clamp');
    }
  });

  test('the block variant offers Show more once its text grows', async () => {
    await renderWithProviders(<Harness initial="short" next={LONG} variant="block" />);
    await expect.element(page.getByText('short')).toBeVisible();
    expect(page.getByText('Show more').query()).toBeNull();

    await page.getByRole('button', { name: 'change' }).click();
    await page.getByText('Show more').click();
    await expect.element(page.getByText('Show less')).toBeVisible();
  });
});
