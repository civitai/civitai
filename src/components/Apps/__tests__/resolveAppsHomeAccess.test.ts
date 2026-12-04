import { describe, expect, it } from 'vitest';
import { resolveAppsHomeAccess } from '~/components/Apps/resolveAppsHomeAccess';

/**
 * The `/apps` SSR decision: the store gate, then old-store-link and signed-out redirects
 * to `/apps/store`, else the "My apps" home. Every expected value is a literal.
 */

const STORE = { appListings: true };
const SIGNED_IN = { id: 7 };

describe('resolveAppsHomeAccess', () => {
  it('signed in, no store params → renders the home', () => {
    expect(resolveAppsHomeAccess({ features: STORE, user: SIGNED_IN, query: {} })).toEqual({
      props: {},
    });
  });

  it('🔴 signed out → the store', () => {
    expect(resolveAppsHomeAccess({ features: STORE, user: null, query: {} })).toEqual({
      redirect: { destination: '/apps/store', permanent: false },
    });
    expect(resolveAppsHomeAccess({ features: STORE, user: undefined })).toEqual({
      redirect: { destination: '/apps/store', permanent: false },
    });
  });

  it('🔴 an old store link (store params on /apps) → the store, query preserved', () => {
    expect(
      resolveAppsHomeAccess({
        features: STORE,
        user: SIGNED_IN,
        query: { category: 'generation', sort: 'newest', utm_source: 'newsletter' },
      })
    ).toEqual({
      redirect: {
        destination: '/apps/store?category=generation&sort=newest&utm_source=newsletter',
        permanent: false,
      },
    });
  });

  it.each([
    ['kind', { kind: 'offsite' }, '/apps/store?kind=offsite'],
    ['category', { category: 'utility' }, '/apps/store?category=utility'],
    ['sort', { sort: 'popular' }, '/apps/store?sort=popular'],
    ['query', { query: 'upscale' }, '/apps/store?query=upscale'],
    // An INVALID value is still an old store link: the store degrades it, so send it there.
    ['an invalid value', { category: 'hats' }, '/apps/store?category=hats'],
  ])('each store key on its own redirects: %s', (_label, query, destination) => {
    expect(resolveAppsHomeAccess({ features: STORE, user: SIGNED_IN, query })).toEqual({
      redirect: { destination, permanent: false },
    });
  });

  it('a repeated key and an encoded value round-trip', () => {
    expect(
      resolveAppsHomeAccess({
        features: STORE,
        user: SIGNED_IN,
        query: { query: 'a&b=c', ref: ['x', 'y'] },
      })
    ).toEqual({
      redirect: { destination: '/apps/store?query=a%26b%3Dc&ref=x&ref=y', permanent: false },
    });
  });

  it('a repeated key, an empty value and a null: kept, kept as `k=`, dropped', () => {
    expect(
      resolveAppsHomeAccess({
        features: STORE,
        user: SIGNED_IN,
        query: {
          category: 'generation',
          tag: ['b', 'a', 'b'],
          q: '',
          // Next never sends a null, but a hand-built query can: it must not become "null".
          ref: null as unknown as undefined,
        },
      })
    ).toEqual({
      redirect: {
        destination: '/apps/store?category=generation&tag=b&tag=a&tag=b&q=',
        permanent: false,
      },
    });
  });

  it('a non-store param alone does NOT redirect a signed-in viewer', () => {
    expect(
      resolveAppsHomeAccess({ features: STORE, user: SIGNED_IN, query: { utm_source: 'mail' } })
    ).toEqual({ props: {} });
  });

  /**
   * The store gate comes FIRST, before the old-store-link redirect: a viewer without store
   * access goes to Request access (returning here after an instant approval), a signed-out one
   * to sign-in and back, a banned one to a 404. Until the request-access redirect this was a
   * 404 for all three.
   */
  it('🔴 the store gate comes FIRST: no store access → Request access with returnTo=/apps…', () => {
    expect(
      resolveAppsHomeAccess({
        features: {},
        user: SIGNED_IN,
        query: { category: 'generation' },
        resolvedUrl: '/apps?category=generation',
      })
    ).toEqual({
      redirect: {
        destination: '/apps/build?request-access=1&returnTo=%2Fapps%3Fcategory%3Dgeneration',
        permanent: false,
      },
    });
    expect(
      resolveAppsHomeAccess({ features: undefined, user: SIGNED_IN, resolvedUrl: '/apps' })
    ).toEqual({
      redirect: { destination: '/apps/build?request-access=1&returnTo=%2Fapps', permanent: false },
    });
  });

  it('🔴 no store access, signed out → sign-in returning to /apps; banned → notFound', () => {
    expect(resolveAppsHomeAccess({ features: {}, user: null, resolvedUrl: '/apps' })).toEqual({
      redirect: { destination: '/login?returnUrl=%2Fapps&reason=perform-action', permanent: false },
    });
    expect(
      resolveAppsHomeAccess({
        features: {},
        user: { id: 9, bannedAt: new Date('2026-09-01T00:00:00Z') },
        resolvedUrl: '/apps',
      })
    ).toEqual({ notFound: true });
  });
});
