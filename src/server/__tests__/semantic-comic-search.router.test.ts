import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const h = vi.hoisted(() => ({
  search: vi.fn(async (_args: unknown) => ({ items: [], nextCursor: undefined })),
}));
vi.mock('~/server/services/semantic-comic-search.service', () => ({
  searchSemanticComics: h.search,
}));

const { createCallerFactory } = await import('~/server/trpc');
const { semanticComicSearchRouter } = await import('~/server/routers/semantic-comic-search.router');

const TRACK = { search: vi.fn(async () => undefined), action: vi.fn(async () => undefined) };
// The site's cap, decided by the real requestDomainBrowsingLevelCap from the request's context (the
// same call the procedure middleware makes): no host is held to PG (1); a site without mature content
// caps a signed-in viewer to the SFW levels (3); a site with it caps nothing.
const SITE_VIEWER = { id: 77, onboarding: 15, emailVerified: new Date('2026-01-01'), meta: {} };
const SITES = {
  'no host': { req: { headers: {} }, user: undefined, canViewNsfw: true, cap: 1 },
  'no mature content': {
    req: { headers: { host: 'civitai.example' } },
    user: SITE_VIEWER,
    canViewNsfw: false,
    cap: 3,
  },
  'mature content': {
    req: { headers: { host: 'civitai.example' } },
    user: SITE_VIEWER,
    canViewNsfw: true,
    cap: undefined,
  },
} as const;
type Site = keyof typeof SITES;
const VIEWER = SITE_VIEWER;
const callerWith = (semanticComicSearch: boolean, site: Site = 'mature content') =>
  createCallerFactory(semanticComicSearchRouter)({
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    user: SITES[site].user ?? VIEWER,
    features: {
      trpcFlagGuardPerRequest: true,
      semanticComicSearch,
      canViewNsfw: SITES[site].canViewNsfw,
    },
    track: TRACK,
    ip: '127.0.0.1',
    cache: {},
    req: SITES[site].req,
    res: undefined,
  } as never);
const caller = callerWith(true);

beforeEach(() => h.search.mockClear());

describe('semanticComicSearch.search', () => {
  it('is refused on the server while the flag is off', async () => {
    await expect(callerWith(false).search({ query: 'pirates' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(h.search).not.toHaveBeenCalled();
  });

  // The service applies the site's cover rule only with the cap it is handed.
  it.each(Object.keys(SITES) as Site[])("hands the service the site's cap (%s)", async (site) => {
    const cap = SITES[site].cap;
    await callerWith(true, site).search({ query: 'pirates' });
    expect(h.search).toHaveBeenCalledWith(
      expect.objectContaining({ browsingLevelCap: cap, user: VIEWER, track: TRACK })
    );
  });
});
