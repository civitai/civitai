import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';

/**
 * The two editor reads hand back a shop item the way the upsert form
 * round-trips it — the whole record, because the form writes it back wholesale.
 *
 * Driven through `createCaller` so the middleware decides, not a source string.
 *
 * A narrower payload is NOT an alternative to the gate: the editor needs the
 * record it saves, so the rung and scope are the control.
 */

const {
  mockGetShopItemById,
  mockGetSectionById,
  mockGetShopItemSections,
  mockAddShopItemToSection,
  mockRemoveShopItemFromSection,
  mockGetShopItemEventTags,
  mockGetEventTagSuggestions,
  mockSetShopItemEventTags,
} = vi.hoisted(() => ({
  mockGetShopItemById: vi.fn(async () => ({ id: 1 })),
  mockGetSectionById: vi.fn(async () => ({ id: 2 })),
  mockGetShopItemSections: vi.fn(async () => [{ id: 2 }]),
  mockAddShopItemToSection: vi.fn(async () => [{ id: 2 }]),
  mockRemoveShopItemFromSection: vi.fn(async () => [{ id: 2 }]),
  mockGetShopItemEventTags: vi.fn(async () => ['halloween']),
  mockGetEventTagSuggestions: vi.fn(async () => ['halloween']),
  mockSetShopItemEventTags: vi.fn(async () => ['halloween']),
}));

vi.mock('~/server/services/cosmetic-shop.service', () => ({
  getShopItemById: mockGetShopItemById,
  getSectionById: mockGetSectionById,
  getShopItemSections: mockGetShopItemSections,
  addShopItemToSection: mockAddShopItemToSection,
  removeShopItemFromSection: mockRemoveShopItemFromSection,
  getShopItemEventTags: mockGetShopItemEventTags,
  getEventTagSuggestions: mockGetEventTagSuggestions,
  setShopItemEventTags: mockSetShopItemEventTags,
  getPaginatedCosmeticShopItems: vi.fn(),
  getShopSections: vi.fn(),
  getShopSectionsWithItems: vi.fn(),
  getUserPreviewImagesForCosmetics: vi.fn(),
  getWishlistedShopItemIds: vi.fn(),
  purchaseCosmeticShopItem: vi.fn(),
  reorderCosmeticShopSections: vi.fn(),
  toggleWishlistShopItem: vi.fn(),
  upsertCosmetic: vi.fn(),
  upsertCosmeticShopItem: vi.fn(),
  upsertCosmeticShopSection: vi.fn(),
  deleteCosmeticShopItem: vi.fn(),
  deleteCosmeticShopSection: vi.fn(),
}));
vi.mock('~/server/utils/server-domain', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isHostForColor: () => false,
}));

import { cosmeticShopRouter } from '../cosmetic-shop.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

function fakeCtx(user: unknown, tokenScope: bigint = TokenScope.Full) {
  return {
    acceptableOrigin: true,
    user,
    apiKeyId: null,
    tokenScope,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: {} as never,
    track: undefined,
  };
}

const mod = { id: 1, isModerator: true, tier: 'free', username: 'mod', onboarding: 0x1f };
const member = { id: 2, isModerator: false, tier: 'free', username: 'member', onboarding: 0x1f };

const READS = [
  {
    name: 'getShopItemById',
    mock: mockGetShopItemById,
    call: (c: ReturnType<typeof cosmeticShopRouter.createCaller>) => c.getShopItemById({ id: 1 }),
  },
  {
    name: 'getSectionById',
    mock: mockGetSectionById,
    call: (c: ReturnType<typeof cosmeticShopRouter.createCaller>) => c.getSectionById({ id: 2 }),
  },
  // The review drawer's section picker: what a homepage shop block shows is decided here.
  {
    name: 'getShopItemSections',
    mock: mockGetShopItemSections,
    call: (c: ReturnType<typeof cosmeticShopRouter.createCaller>) =>
      c.getShopItemSections({ shopItemId: 1 }),
  },
  {
    name: 'addShopItemToSection',
    mock: mockAddShopItemToSection,
    call: (c: ReturnType<typeof cosmeticShopRouter.createCaller>) =>
      c.addShopItemToSection({ shopItemId: 1, sectionId: 2 }),
  },
  {
    name: 'removeShopItemFromSection',
    mock: mockRemoveShopItemFromSection,
    call: (c: ReturnType<typeof cosmeticShopRouter.createCaller>) =>
      c.removeShopItemFromSection({ shopItemId: 1, sectionId: 2 }),
  },
  // Event tags decide what a tagged official section sells, so only moderators read or set them.
  {
    name: 'getShopItemEventTags',
    mock: mockGetShopItemEventTags,
    call: (c: ReturnType<typeof cosmeticShopRouter.createCaller>) =>
      c.getShopItemEventTags({ shopItemId: 1 }),
  },
  {
    name: 'getEventTagSuggestions',
    mock: mockGetEventTagSuggestions,
    call: (c: ReturnType<typeof cosmeticShopRouter.createCaller>) => c.getEventTagSuggestions(),
  },
  {
    name: 'setShopItemEventTags',
    mock: mockSetShopItemEventTags,
    call: (c: ReturnType<typeof cosmeticShopRouter.createCaller>) =>
      c.setShopItemEventTags({ shopItemId: 1, eventTags: ['halloween'] }),
  },
];

describe('the cosmetic shop editor reads and section placements are moderator-only', () => {
  beforeEach(() => vi.clearAllMocks());

  for (const read of READS) {
    it(`${read.name} refuses a signed-in non-moderator`, async () => {
      const caller = cosmeticShopRouter.createCaller(fakeCtx(member) as never);

      await expect(read.call(caller)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(read.mock, 'the service must not run for a non-moderator').not.toHaveBeenCalled();
    });

    it(`${read.name} refuses a moderator's collections-read token`, async () => {
      const caller = cosmeticShopRouter.createCaller(
        fakeCtx(mod, TokenScope.CollectionsRead) as never
      );

      await expect(read.call(caller)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(read.mock, 'a scoped token must not reach the editor record').not.toHaveBeenCalled();
    });

    // A procedure with no scope annotation requires every bit of Full. Dropping
    // any one bit must be refused, whichever annotation someone adds later.
    it(`${read.name} refuses every token missing one bit of Full`, async () => {
      for (let bit = 0; bit < 25; bit++) {
        const caller = cosmeticShopRouter.createCaller(
          fakeCtx(mod, TokenScope.Full & ~(1n << BigInt(bit))) as never
        );
        await expect(read.call(caller), `token missing bit ${bit}`).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
      }
      expect(read.mock).not.toHaveBeenCalled();
    });

    it(`${read.name} refuses an anonymous caller`, async () => {
      const caller = cosmeticShopRouter.createCaller(fakeCtx(undefined) as never);

      await expect(read.call(caller)).rejects.toBeInstanceOf(TRPCError);
      expect(read.mock).not.toHaveBeenCalled();
    });

    it(`${read.name} still serves a moderator`, async () => {
      const caller = cosmeticShopRouter.createCaller(fakeCtx(mod) as never);

      await expect(read.call(caller)).resolves.toBeTruthy();
      expect(read.mock).toHaveBeenCalledTimes(1);
    });
  }

  // The section's cover is kept for its uploader on the owner view (civitai/civitai#11750).
  it('getSectionById reads as the calling moderator with their owner view', async () => {
    await cosmeticShopRouter.createCaller(fakeCtx(mod) as never).getSectionById({ id: 2 });

    expect(mockGetSectionById).toHaveBeenCalledWith({ id: 2 }, { userId: mod.id, asOwner: true });
  });
});
