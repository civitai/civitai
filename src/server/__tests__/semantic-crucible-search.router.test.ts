import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const h = vi.hoisted(() => ({
  search: vi.fn(async (_args: unknown) => ({ items: [], nextCursor: undefined })),
}));
vi.mock('~/server/services/semantic-crucible-search.service', () => ({
  searchSemanticCrucibles: h.search,
}));

const { createCallerFactory } = await import('~/server/trpc');
const { semanticCrucibleSearchRouter } = await import(
  '~/server/routers/semantic-crucible-search.router'
);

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

const callerWith = (
  features: Record<string, boolean>,
  tokenScope: bigint = TokenScope.Full,
  site: Site = 'no host'
) =>
  createCallerFactory(semanticCrucibleSearchRouter)({
    acceptableOrigin: true,
    tokenScope,
    user: SITES[site].user,
    features: {
      trpcFlagGuardPerRequest: true,
      crucible: true,
      canViewNsfw: SITES[site].canViewNsfw,
      ...features,
    },
    track: { search: vi.fn(async () => undefined) },
    ip: '127.0.0.1',
    cache: {},
    req: SITES[site].req,
    res: undefined,
  } as never);

beforeEach(() => h.search.mockClear());

describe('semanticCrucibleSearch.search', () => {
  const caller = callerWith({ semanticCrucibleSearch: true, isGreen: true });

  it.each(Object.keys(SITES) as Site[])("hands the service the site's cap (%s)", async (site) => {
    const cap = SITES[site].cap;
    await callerWith({ semanticCrucibleSearch: true, isGreen: true }, TokenScope.Full, site).search(
      {
        query: 'neon',
      }
    );
    expect(h.search).toHaveBeenCalledTimes(1);
    expect(h.search).toHaveBeenCalledWith(expect.objectContaining({ browsingLevelCap: cap }));
  });

  it('tells the service which site it is on', async () => {
    await caller.search({ query: 'neon' });
    expect(h.search).toHaveBeenCalledTimes(1);
    expect(h.search).toHaveBeenCalledWith(expect.objectContaining({ isGreen: true }));
  });

  it('is closed while its flag is off', async () => {
    await expect(
      callerWith({ semanticCrucibleSearch: false }).search({ query: 'neon' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(h.search).not.toHaveBeenCalled();
  });

  it('answers an API key that holds only the media-read scope', async () => {
    await callerWith({ semanticCrucibleSearch: true }, TokenScope.MediaRead).search({
      query: 'neon',
    });
    expect(h.search).toHaveBeenCalledTimes(1);
  });

  it('is closed while crucibles are off, whatever the search flag says', async () => {
    await expect(
      callerWith({ crucible: false, semanticCrucibleSearch: true }).search({ query: 'neon' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(h.search).not.toHaveBeenCalled();
  });
});
