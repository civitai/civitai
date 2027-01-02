// @vitest-environment happy-dom
/**
 * `priority` on `EdgeMedia`, in the SERVER-RENDERED markup, for both media types.
 *
 * An image gets `loading="eager"` + `fetchpriority="high"` on its `<img>` (`EdgeImage`). A video's
 * LCP candidate is its poster, and `poster` takes no `fetchpriority`, so a priority video renders
 * a `<link rel="preload" as="image" fetchpriority="high">` for the poster URL next to the
 * `<video>`.
 */
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MantineProvider } from '@mantine/core';
import { describe, expect, it } from 'vitest';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';

const VIDEO_SRC = '0a1b2c3d-0000-4000-8000-00000000a001';
const IMAGE_SRC = '0a1b2c3d-0000-4000-8000-00000000b002';

type Props = React.ComponentProps<typeof EdgeMedia>;

function render(props: Partial<Props> & { src: string; type: Props['type'] }) {
  const html = renderToStaticMarkup(
    React.createElement(
      MantineProvider,
      null,
      React.createElement(EdgeMedia, { width: 450, name: 'cover', anim: false, ...props } as Props)
    )
  );
  return new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
}

const preloads = (doc: Document) =>
  Array.from(doc.querySelectorAll('link')).map((l) => ({
    rel: l.getAttribute('rel'),
    as: l.getAttribute('as'),
    href: l.getAttribute('href'),
    fetchpriority: l.getAttribute('fetchpriority'),
  }));

describe('EdgeMedia priority — video', () => {
  it('server-renders one high-priority image preload for exactly the poster URL', () => {
    const doc = render({ src: VIDEO_SRC, type: 'video', priority: true });
    const poster = doc.querySelector('video')?.getAttribute('poster');
    // The poster is the cover image for this video at the requested width.
    expect(poster).toContain(VIDEO_SRC);
    expect(poster).toContain('width=450');
    expect(preloads(doc)).toEqual([
      { rel: 'preload', as: 'image', href: poster, fetchpriority: 'high' },
    ]);
  });

  it('renders no preload without priority', () => {
    const doc = render({ src: VIDEO_SRC, type: 'video' });
    expect(doc.querySelector('video')).not.toBeNull();
    expect(preloads(doc)).toEqual([]);
  });

  it('renders no preload when the poster is disabled (there is no poster to load)', () => {
    const doc = render({ src: VIDEO_SRC, type: 'video', priority: true, disablePoster: true });
    expect(doc.querySelector('video')?.hasAttribute('poster')).toBe(false);
    expect(preloads(doc)).toEqual([]);
  });

  it('renders no preload for the seamless player, which never shows the poster', () => {
    const doc = render({
      src: VIDEO_SRC,
      type: 'video',
      priority: true,
      videoProps: { seamlessLoop: { size: 1000 } },
    });
    expect(preloads(doc)).toEqual([]);
  });

  it('never puts priority onto the <video> element itself', () => {
    const video = render({ src: VIDEO_SRC, type: 'video', priority: true }).querySelector('video');
    expect(video?.hasAttribute('priority')).toBe(false);
    expect(video?.hasAttribute('fetchpriority')).toBe(false);
  });
});

describe('EdgeMedia priority — image (unchanged control)', () => {
  it('marks the <img> eager and high priority, with no preload link', () => {
    const doc = render({ src: IMAGE_SRC, type: 'image', priority: true });
    const img = doc.querySelector('img');
    expect(img?.getAttribute('loading')).toBe('eager');
    expect(img?.getAttribute('fetchpriority')).toBe('high');
    expect(preloads(doc)).toEqual([]);
  });
});
