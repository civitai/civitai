// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const act = (React as unknown as { act: (callback: () => void) => void }).act;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { ModeratorContentImages } = await import('~/components/Article/ModeratorContentImages');

let host: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

function render(props: React.ComponentProps<typeof ModeratorContentImages>) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      React.createElement(MantineProvider, null, React.createElement(ModeratorContentImages, props))
    )
  );
  return host;
}

const images = [
  { id: 11, url: 'normal-uuid', ingestion: 'Scanned' },
  { id: 22, url: null, ingestion: 'NotFound' },
  { id: 33, url: 'other-uuid', ingestion: 'Scanned' },
];
const allScanned = images.filter((image) => image.ingestion === 'Scanned');

function click(el: Element | null | undefined) {
  act(() => (el as HTMLElement).click());
}
const header = (el: HTMLElement) => el.querySelector('button[aria-expanded]');
const button = (el: HTMLElement, text: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent?.startsWith(text));

describe('ModeratorContentImages', () => {
  it('starts collapsed with a count by state when every image is scanned, and expands on click', () => {
    const el = render({ images: allScanned, isModerator: true });
    expect(el.textContent).toContain('Content images (2)');
    expect(el.textContent).toContain('2 Scanned');
    expect(el.querySelector('a[href="/images/11"]')).toBeNull();

    click(header(el));
    expect(el.querySelector('a[href="/images/11"]')).not.toBeNull();
    expect(el.querySelector('a[href="/images/33"]')).not.toBeNull();
    expect(el.querySelectorAll('a[aria-label="Lookup Image"]')).toHaveLength(2);
  });

  it('opens on the images that are not scanned, and lists all of them on request', () => {
    const el = render({ images, isModerator: true });
    expect(el.textContent).toContain('2 Scanned · 1 Not found');
    expect(header(el)?.getAttribute('aria-expanded')).toBe('true');
    expect(el.querySelector('a[href="/images/22"]')).not.toBeNull();
    expect(el.querySelector('a[href="/images/11"]')).toBeNull();

    click(button(el, 'Show all (3)'));
    expect(el.querySelector('a[href="/images/11"]')).not.toBeNull();
    expect(el.querySelector('a[href="/images/33"]')).not.toBeNull();
  });

  it('lists a long set 50 at a time', () => {
    const many = Array.from({ length: 120 }, (_, i) => ({
      id: 1000 + i,
      url: 'u',
      ingestion: 'Scanned',
    }));
    const el = render({ images: many, isModerator: true });
    click(header(el));
    const rows = () => el.querySelectorAll('a[href^="/images/"]').length;
    expect(rows()).toBe(50);

    click(button(el, 'Show 50 more (70 not shown)'));
    expect(rows()).toBe(100);
    click(button(el, 'Show 20 more (20 not shown)'));
    expect(rows()).toBe(120);
    expect(button(el, 'Show ')).toBeUndefined();
  });

  it('draws a thumbnail for a normal image and none for an image sent without a url', () => {
    const el = render({ images, isModerator: true });
    click(button(el, 'Show all'));
    const thumbs = [...el.querySelectorAll('img')];
    expect(thumbs.map((t) => t.getAttribute('alt'))).toEqual([
      'Content image 11',
      'Content image 33',
    ]);
  });

  it('renders nothing for a non-moderator, even when handed the images', () => {
    const el = render({ images, isModerator: false });
    expect(el.querySelector('[data-testid="mod-content-images"]')).toBeNull();
    expect(el.querySelector('a[href="/images/11"]')).toBeNull();
  });
});
