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
  { id: 22, url: null, ingestion: 'Blocked' },
];

describe('ModeratorContentImages', () => {
  it('lists each image for a moderator with its page link, lookup link and state', () => {
    const el = render({ images, isModerator: true });
    act(() => ([...el.querySelectorAll('button')].find((b) => b.textContent?.includes('show all')) as HTMLButtonElement).click());
    expect(el.textContent).toContain('Content images (2)');
    expect(el.querySelector('a[href="/images/11"]')).not.toBeNull();
    expect(el.querySelector('a[href="/images/22"]')).not.toBeNull();
    expect(el.querySelectorAll('a[aria-label="Lookup Image"]')).toHaveLength(2);
    expect(el.textContent).toContain('Blocked');
  });

  it('is one closed line while every image is scanned, and opens on a click', () => {
    const el = render({ images: [images[0], { id: 33, url: 'b', ingestion: 'Scanned' }], isModerator: true });
    expect(el.textContent).toContain('Content images (2)');
    expect(el.textContent).toContain('all scanned');
    expect(el.querySelector('a[href="/images/11"]')).toBeNull();
    const toggle = el.querySelector('button[aria-expanded]') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    act(() => toggle.click());
    expect(el.querySelector('a[href="/images/11"]')).not.toBeNull();
    expect(el.querySelector('a[href="/images/33"]')).not.toBeNull();
  });

  it('opens on its own with only the images that need review, scanned ones behind show all', () => {
    const el = render({ images, isModerator: true });
    expect(el.textContent).toContain('1 need review');
    expect(el.querySelector('a[href="/images/22"]')).not.toBeNull();
    expect(el.querySelector('a[href="/images/11"]')).toBeNull();
    const more = [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('show all'))!;
    act(() => more.click());
    expect(el.querySelector('a[href="/images/11"]')).not.toBeNull();
  });

  it('draws a thumbnail for a normal image and none for an image sent without a url', () => {
    const el = render({ images, isModerator: true });
    act(() => ([...el.querySelectorAll('button')].find((b) => b.textContent?.includes('show all')) as HTMLButtonElement).click());
    const thumbs = [...el.querySelectorAll('img')];
    expect(thumbs.map((t) => t.getAttribute('alt'))).toEqual(['Content image 11']);
  });

  it('renders nothing for a non-moderator, even when handed the images', () => {
    const el = render({ images, isModerator: false });
    expect(el.querySelector('[data-testid="mod-content-images"]')).toBeNull();
    expect(el.querySelector('a[href="/images/11"]')).toBeNull();
  });
});
