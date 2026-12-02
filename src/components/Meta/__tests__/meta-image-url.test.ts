import { Fragment, createElement } from 'react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Meta } from '~/components/Meta/Meta';
import { NsfwLevel } from '~/server/common/enums';
import { ModelStatus } from '~/shared/utils/prisma/enums';
import { modelOgEndpoint } from '~/components/Meta/og-image-url';

vi.mock('next/head', () => ({
  default: ({ children }: { children: ReactNode }) => createElement(Fragment, null, children),
}));
// The host the page is served on, as AppProvider has it from the request.
const { viewed } = vi.hoisted(() => ({ viewed: { host: 'civitai.com' as string | undefined } }));
vi.mock('~/providers/AppProvider', () => ({
  useAppContext: () => ({ canIndex: true }),
  useMaybeAppContext: () => ({
    host: viewed.host,
    serverDomains: {
      blue: { primary: 'civitai.com', aliases: [] },
      red: { primary: 'civitai.red', aliases: ['civitaired.test'] },
    },
  }),
}));
vi.mock('~/components/BrowserRouter/BrowserRouterProvider', () => ({
  useBrowserRouter: () => ({ query: {} }),
}));
vi.mock('~/env/client', () => ({ env: { NEXT_PUBLIC_BASE_URL: 'https://civitai.com' } }));

const url = 'https://image.example/og.jpg';

// Untyped so a case can omit the rating, as a JS caller or an `any` could.
function ogImages(props: Record<string, unknown>) {
  const html = renderToStaticMarkup(
    createElement(Meta as (p: Record<string, unknown>) => ReturnType<typeof Meta>, {
      title: 't',
      canonical: '/x',
      ...props,
    })
  );
  return {
    og: [...html.matchAll(/<meta property="og:image" content="([^"]*)"/g)].map((m) =>
      m[1].replaceAll('&amp;', '&')
    ),
    twitter: [...html.matchAll(/<meta property="twitter:image" content="([^"]*)"/g)].map((m) =>
      m[1].replaceAll('&amp;', '&')
    ),
  };
}

describe('Meta imageUrl', () => {
  it.each([
    ['PG', NsfwLevel.PG],
    ['PG13', NsfwLevel.PG13],
  ])('emits a %s image as og:image and twitter:image', (_, imageNsfwLevel) => {
    expect(ogImages({ imageUrl: url, imageNsfwLevel })).toEqual({ og: [url], twitter: [url] });
  });

  it.each([
    ['R', NsfwLevel.R],
    ['X', NsfwLevel.X],
    ['XXX', NsfwLevel.XXX],
    ['PG combined with R', NsfwLevel.PG | NsfwLevel.R],
    ['unrated', 0],
    ['unknown', undefined],
    ['null', null],
    ['NaN', NaN],
  ])('emits no %s image', (_, imageNsfwLevel) => {
    expect(ogImages({ imageUrl: url, imageNsfwLevel })).toEqual({ og: [], twitter: [] });
  });

  it('does not fall back to an unrated imageUrl when no listed image is safe', () => {
    const images = [{ url: 'r-key', nsfwLevel: NsfwLevel.R }];
    expect(ogImages({ images, imageUrl: url })).toEqual({ og: [], twitter: [] });
  });

  it('falls back to a safe imageUrl when no listed image is safe', () => {
    const images = [{ url: 'r-key', nsfwLevel: NsfwLevel.R }];
    expect(ogImages({ images, imageUrl: url, imageNsfwLevel: NsfwLevel.PG }).og).toEqual([url]);
  });

  it.each([
    ['PG', NsfwLevel.PG],
    ['R', NsfwLevel.R],
  ])(
    'prefers the og endpoint, which rates its own image, over a %s imageUrl',
    (_, imageNsfwLevel) => {
      const og = 'https://civitai.com/api/og?type=model&id=1&v=2';
      expect(
        ogImages({ ogEndpoint: '/api/og?type=model&id=1', imageUrl: url, imageNsfwLevel })
      ).toEqual({ og: [og], twitter: [og] });
    }
  );

  it('prefers a safe listed image over a safe imageUrl', () => {
    const images = [
      { url: 'r-key', nsfwLevel: NsfwLevel.R },
      { url: 'pg-key', nsfwLevel: NsfwLevel.PG },
    ];
    const { og } = ogImages({ images, imageUrl: url, imageNsfwLevel: NsfwLevel.PG });
    expect(og).toHaveLength(1);
    expect(og[0]).toContain('pg-key');
    expect(og[0]).not.toContain('r-key');
  });
});

// Cloudflare and Discord cache a card by its URL, so a card that would draw differently needs a
// different og:image URL, and an unchanged one must keep its URL (and its cached render).
describe('Meta og:image for a model card', () => {
  const v = (id: number, status: ModelStatus) => ({ id, status });
  const cardFor = (modelVersions: ReturnType<typeof v>[]) =>
    ogImages({ ogEndpoint: modelOgEndpoint({ id: 1, modelVersions, nsfw: false }) }).og[0];

  it('moves off the URL every card was cached under before versioning', () => {
    expect(cardFor([v(10, ModelStatus.Published)])).not.toBe(
      'https://civitai.com/api/og?type=model&id=1'
    );
  });

  it('changes when a newer version is published, since the cover comes from it', () => {
    const before = cardFor([v(10, ModelStatus.Published)]);
    const after = cardFor([v(11, ModelStatus.Published), v(10, ModelStatus.Published)]);
    expect(after).not.toBe(before);
  });

  it('keeps its URL when only a draft version is added', () => {
    const before = cardFor([v(10, ModelStatus.Published)]);
    const after = cardFor([v(11, ModelStatus.Draft), v(10, ModelStatus.Published)]);
    expect(after).toBe(before);
  });

  it('changes when the model is edited, since its .com face and covers feed the card', () => {
    const card = (updatedAt: string) =>
      ogImages({
        ogEndpoint: modelOgEndpoint({
          id: 1,
          modelVersions: [v(10, ModelStatus.Published)],
          updatedAt,
          nsfw: false,
        }),
      }).og[0];
    expect(card('2026-10-20T10:00:00Z')).not.toBe(card('2026-10-20T11:00:00Z'));
    expect(card('2026-10-20T10:00:00Z')).toMatch(/&v=\d+$/);
  });

  it("moves a mature model's card, whose title depends on the host, and only that card", () => {
    const card = (nsfw: boolean) =>
      ogImages({
        ogEndpoint: modelOgEndpoint({ id: 1, modelVersions: [v(10, ModelStatus.Published)], nsfw }),
      }).og[0];
    expect(card(true)).not.toBe(card(false));
    expect(card(false)).toBe(cardFor([v(10, ModelStatus.Published)]));
  });
});

// /api/og draws a model's card by the host it is asked on, so the page links the card on its own.
describe('Meta og:image for a card drawn by host', () => {
  const ogOn = (host: string | undefined, ogOnViewedHost?: boolean) => {
    viewed.host = host;
    try {
      return ogImages({ ogEndpoint: '/api/og?type=model&id=1', ogOnViewedHost }).og[0];
    } finally {
      viewed.host = 'civitai.com';
    }
  };

  it.each(['civitai.red', 'civitaired.test'])('is linked on %s when viewed there', (host) => {
    expect(ogOn(host, true)).toBe(`https://${host}/api/og?type=model&id=1&v=2`);
  });

  it('is linked on civitai.com when viewed there', () => {
    expect(ogOn('civitai.com', true)).toBe('https://civitai.com/api/og?type=model&id=1&v=2');
  });

  it('stays on the base URL for an unknown or missing host', () => {
    expect(ogOn('evil.test', true)).toBe('https://civitai.com/api/og?type=model&id=1&v=2');
    expect(ogOn(undefined, true)).toBe('https://civitai.com/api/og?type=model&id=1&v=2');
  });

  it('leaves other cards on the base URL', () => {
    expect(ogOn('civitai.red')).toBe('https://civitai.com/api/og?type=model&id=1&v=2');
  });
});

// A link preview reads the og: and twitter: tags; the tab and search results read the rest.
describe('Meta link-preview text', () => {
  const tags = (props: Record<string, unknown>) => {
    const html = renderToStaticMarkup(
      createElement(Meta as (p: Record<string, unknown>) => ReturnType<typeof Meta>, {
        canonical: '/x',
        ...props,
      })
    );
    const content = (attr: string) =>
      html.match(new RegExp(`<meta ${attr} content="([^"]*)"`))?.[1] ?? null;
    return {
      title: html.match(/<title>([^<]*)<\/title>/)?.[1] ?? null,
      metaTitle: content('name="title"'),
      ogTitle: content('property="og:title"'),
      twitterTitle: content('property="twitter:title"'),
      description: content('name="description"'),
      ogDescription: content('property="og:description"'),
      twitterDescription: content('property="twitter:description"'),
    };
  };

  it('gives link previews their own title and description when the page passes them', () => {
    expect(
      tags({
        title: 'Page title',
        description: 'Page description',
        linkPreview: { title: 'Preview title', description: 'Preview description' },
      })
    ).toEqual({
      title: 'Page title',
      metaTitle: 'Page title',
      ogTitle: 'Preview title',
      twitterTitle: 'Preview title',
      description: 'Page description',
      ogDescription: 'Preview description',
      twitterDescription: 'Preview description',
    });
  });

  it('gives link previews the page text otherwise', () => {
    const shown = tags({ title: 'Page title', description: 'Page description' });
    expect([shown.ogTitle, shown.twitterTitle]).toEqual(['Page title', 'Page title']);
    expect([shown.ogDescription, shown.twitterDescription]).toEqual([
      'Page description',
      'Page description',
    ]);
  });
});
