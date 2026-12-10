// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const act = (React as unknown as { act: (callback: () => void) => void }).act;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('~/components/EdgeMedia/EdgeMedia', () => ({
  EdgeMedia: (p: { src: string }) => React.createElement('img', { 'data-src': p.src, alt: '' }),
}));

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
    expect(el.textContent).toContain('Content images (2)');
    expect(el.querySelector('a[href="/images/11"]')).not.toBeNull();
    expect(el.querySelector('a[href="/images/22"]')).not.toBeNull();
    expect(el.querySelectorAll('a[aria-label="Lookup Image"]')).toHaveLength(2);
    expect(el.textContent).toContain('Blocked');
  });

  it('draws a thumbnail for a normal image and none for an image sent without a url', () => {
    const el = render({ images, isModerator: true });
    const thumbs = [...el.querySelectorAll('img')];
    expect(thumbs.map((t) => t.getAttribute('data-src'))).toEqual(['normal-uuid']);
  });

  it('renders nothing for a non-moderator, even when handed the images', () => {
    const el = render({ images, isModerator: false });
    expect(el.querySelector('[data-testid="mod-content-images"]')).toBeNull();
    expect(el.querySelector('a[href="/images/11"]')).toBeNull();
  });
});
