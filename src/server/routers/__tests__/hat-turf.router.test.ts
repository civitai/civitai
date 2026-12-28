import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as TurfService from '~/server/events/turf/turf.service';

// Rate limiting and edge caching no-op outside prod, hence the env mock.

const { mockStickers, mockSetOptIn, mockPlace, mockImagePage } = vi.hoisted(() => ({
  mockStickers: vi.fn(),
  mockSetOptIn: vi.fn(),
  mockPlace: vi.fn(),
  mockImagePage: vi.fn(),
}));

vi.mock('~/env/other', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isDev: false,
  isProd: true,
  isTest: false,
  isPreview: false,
}));
vi.mock('~/server/events/turf/turf.service', async (importOriginal) => ({
  ...(await importOriginal<typeof TurfService>()),
  getTurfStickersForImages: (...args: unknown[]) => mockStickers(...args),
  setTurfOptIn: (...args: unknown[]) => mockSetOptIn(...args),
  placeTurfSticker: (...args: unknown[]) => mockPlace(...args),
}));
// The image page's read answers from this stub at the database boundary; the visibility and
// media rules above it run for real.
vi.mock('~/server/db/kyselyDb.lazy', () => ({ loadKyselyDb: async () => ({ kyselyRead: {} }) }));
vi.mock('~/server/db/prisma-sql-kysely', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  queryPrismaSql: (...args: unknown[]) => mockImagePage(...args),
}));

import { redisMock } from '~/__tests__/mocks/redis.mock';
import { hatTurfRouter } from '../hat-turf.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { NsfwLevel, OnboardingSteps } from '~/server/common/enums';

function callerAs(
  user?: Record<string, unknown>,
  { features = {}, host }: { features?: Record<string, unknown>; host?: string } = {}
) {
  const cache = { edgeTTL: 0, browserTTL: 0, canCache: true, skip: false } as Record<
    string,
    unknown
  >;
  const trackAction = vi.fn(() => Promise.resolve(true));
  const caller = hatTurfRouter.createCaller({
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    ip: '203.0.113.9',
    req: {
      headers: { 'x-forwarded-for': '203.0.113.9', ...(host ? { host } : {}) },
      query: {},
      url: '/api/trpc/x',
    },
    res: { setHeader: () => undefined },
    cache,
    features,
    track: { action: trackAction },
  } as never);
  return { caller, cache, trackAction };
}

beforeEach(() => {
  mockStickers.mockReset();
  mockStickers.mockResolvedValue({ 1: [] });
  mockSetOptIn.mockReset();
  redisMock.redis.packed.hGet.mockReset();
});

// Public, and runs a window query over up to 100 caller-chosen ids.
describe('hatTurf.getStickersForImages', () => {
  const input = { event: 'birthday2026', imageIds: [1, 2, 3], perImage: 3 };

  it('refuses a signed-out caller over 60 calls a minute', async () => {
    const now = Date.now();
    redisMock.redis.packed.hGet.mockResolvedValue(Array.from({ length: 61 }, () => now));
    const { caller } = callerAs();
    await expect(caller.getStickersForImages(input)).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    expect(mockStickers).not.toHaveBeenCalled();
  });

  it('marks the response edge cacheable', async () => {
    const { caller, cache } = callerAs();
    await caller.getStickersForImages(input);
    expect(mockStickers).toHaveBeenCalledTimes(1);
    expect(cache.edgeTTL).toBe(60);
  });
});

// The opt-in analytics count each join or leave once, so a repeated toggle must not emit.
describe('hatTurf.setOptIn tracking', () => {
  const player = { id: 42, isModerator: false, username: 'player' };
  const input = { event: 'birthday2026', optedIn: true };

  it('emits one opt_in action when the setting changed', async () => {
    mockSetOptIn.mockResolvedValue({ changed: true, event: 'birthday2026' });
    const { caller, trackAction } = callerAs(player);
    await caller.setOptIn(input);
    expect(trackAction).toHaveBeenCalledTimes(1);
    expect(trackAction).toHaveBeenCalledWith(
      { type: 'HatTurf_Action', details: { action: 'opt_in', event: 'birthday2026' } },
      { skipActorMeta: true }
    );
  });

  it('emits opt_out when the player turned it off', async () => {
    mockSetOptIn.mockResolvedValue({ changed: true, event: 'birthday2026' });
    const { caller, trackAction } = callerAs(player);
    await caller.setOptIn({ ...input, optedIn: false });
    expect(trackAction).toHaveBeenCalledWith(
      { type: 'HatTurf_Action', details: { action: 'opt_out', event: 'birthday2026' } },
      { skipActorMeta: true }
    );
  });

  it('emits nothing when the setting was already that value', async () => {
    mockSetOptIn.mockResolvedValue({ changed: false, event: 'birthday2026' });
    const { caller, trackAction } = callerAs(player);
    await caller.setOptIn(input);
    expect(mockSetOptIn).toHaveBeenCalledTimes(1);
    expect(trackAction).not.toHaveBeenCalled();
  });
});

// A hat is a sticker on someone's image, so it needs an image the placer may see on the site
// they are on: an R image is refused where the domain caps ratings, and placed where it does not.
describe('hatTurf.place needs an image the placer can see', () => {
  const placer = {
    id: 42,
    isModerator: false,
    muted: false,
    bannedAt: null,
    onboarding: OnboardingSteps.Buzz,
  };
  const input = {
    event: 'birthday2026',
    imageId: 99,
    cosmeticId: 7,
    data: { x: 0.5, y: 0.5, scale: 0.2, rotation: 0 },
  };
  const rImage = {
    id: 99,
    visibleSignedOut: null,
    userId: 5150,
    nsfwLevel: NsfwLevel.R,
    postId: 3,
    ingestion: 'Scanned',
    blockedFor: null,
  };

  beforeEach(() => {
    mockPlace.mockReset();
    mockPlace.mockResolvedValue({ id: 1 });
    mockImagePage.mockReset();
    mockImagePage.mockResolvedValue([rImage]);
  });

  it('refuses an R image on the domain that caps ratings, before placing', async () => {
    const { caller } = callerAs(placer, { features: { canViewNsfw: false }, host: 'civitai.com' });
    await expect(caller.place(input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockPlace).not.toHaveBeenCalled();
  });

  it('places on the same image where the domain allows it', async () => {
    const { caller } = callerAs(placer, { features: { canViewNsfw: true }, host: 'civitai.red' });
    await caller.place(input);
    expect(mockPlace).toHaveBeenCalledWith(expect.objectContaining({ imageId: 99, userId: 42 }));
  });

  it('refuses an image the placer cannot open at all', async () => {
    mockImagePage.mockResolvedValueOnce([]);
    const { caller } = callerAs(placer, { features: { canViewNsfw: true }, host: 'civitai.red' });
    await expect(caller.place(input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockPlace).not.toHaveBeenCalled();
  });
});
