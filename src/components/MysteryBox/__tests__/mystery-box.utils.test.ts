import { describe, expect, it } from 'vitest';
import { boxOpenClaimKey } from '@civitai/shared/mystery-box';
import type { MysteryBoxView } from '~/components/MysteryBox/mystery-box.utils';
import {
  afterOpen,
  boxActions,
  packGuarantee,
  boxNoun,
  collectedCount,
  formatChance,
  revealChance,
  shelfPricesByCosmetic,
  sortByRarity,
  tierColor,
  FALLBACK_TIER_COLORS,
  CREATOR_TIER_COLORS,
  tierSummaries,
} from '~/components/MysteryBox/mystery-box.utils';

const COMMON = 7;
const RARE = 6;

const content = (contentId: number, tierId: number, left = true) => ({
  contentId,
  tierId,
  cosmeticId: 1000 + contentId,
  name: `Hat ${contentId}`,
  url: null,
  fit: null,
  left,
});

const view = (overrides: Partial<MysteryBoxView> = {}): MysteryBoxView => ({
  boxDefinitionId: 9,
  name: 'Box',
  description: null,
  version: 3,
  art: null,
  listing: { shopItemId: 42, title: 'Box', unitAmount: 500, availableTo: null, dailyBlue: null },
  packListing: null,
  tiers: [
    { id: COMMON, key: 'common', name: 'Common', color: null, weight: 3, sortOrder: 0 },
    { id: RARE, key: 'rare', name: 'Rare', color: '#3b82f6', weight: 1, sortOrder: 1 },
  ],
  contents: [content(1, COMMON), content(2, COMMON), content(3, RARE)],
  heldBoxItemIds: [],
  ...overrides,
});

describe('boxNoun', () => {
  it("names a box's rewards by who sells it and which event it belongs to", () => {
    expect(boxNoun({ seller: { id: 1, username: 'maker' } }, undefined)).toBe('item');
    expect(boxNoun({}, 'treefarm2026')).toBe('ornament');
    expect(boxNoun({}, 'birthday2026')).toBe('hat');
    expect(boxNoun({}, undefined)).toBe('hat');
  });
});

describe('tierSummaries', () => {
  it('lists every tier rarest first, with the odds of what is left', () => {
    const tiers = tierSummaries(view());
    expect(tiers.map((t) => [t.tier.name, t.left, t.probability, t.itemProbability])).toEqual([
      ['Rare', 1, 0.25, 0.25],
      ['Common', 2, 0.75, 0.375],
    ]);
  });

  it('drops a tier with nothing left and gives its share to the rest', () => {
    const tiers = tierSummaries(view({ contents: [content(1, COMMON), content(3, RARE, false)] }));
    expect(tiers.map((t) => [t.tier.name, t.left, t.probability])).toEqual([
      ['Rare', 0, 0],
      ['Common', 1, 1],
    ]);
    // The owned hat is still listed, so the grid shows it checked.
    expect(tiers[0].contents.map((c) => c.contentId)).toEqual([3]);
  });
});

describe('boxActions', () => {
  const pack = {
    shopItemId: 43,
    title: 'Box 2-pack',
    unitAmount: 900,
    availableTo: null,
    size: 2,
    guaranteedTierIds: [RARE],
    owedGuaranteeBoxItemIds: [],
  };
  it.each([
    ['nothing held: buy', {}, { complete: false, canOpen: false, canBuy: true, covered: false }],
    [
      'one held, more left: open or buy',
      { heldBoxItemIds: ['501'] },
      { complete: false, canOpen: true, canBuy: true, covered: false },
    ],
    [
      'held boxes cover what is left: open only',
      { heldBoxItemIds: ['501', '502', '503'] },
      { complete: false, canOpen: true, canBuy: false, covered: true },
    ],
    [
      'no longer sold, one held: open',
      { listing: null, heldBoxItemIds: ['501'] },
      { complete: false, canOpen: true, canBuy: false, covered: false },
    ],
    [
      'no longer sold, held boxes cover what is left: open, not "covered"',
      { listing: null, heldBoxItemIds: ['501', '502', '503'] },
      { complete: false, canOpen: true, canBuy: false, covered: false },
    ],
    [
      'everything collected: complete, a held box cannot open',
      {
        contents: [content(1, COMMON, false), content(3, RARE, false)],
        heldBoxItemIds: ['501'],
      },
      { complete: true, canOpen: false, canBuy: false, covered: false },
    ],
    [
      'a pack with its size left and a guaranteed hat left: buy the pack',
      { packListing: pack },
      { complete: false, canOpen: false, canBuy: true, covered: false, canBuyPack: true },
    ],
    [
      'a pack needs its size left beyond the boxes held',
      { packListing: pack, heldBoxItemIds: ['501', '502'] },
      { complete: false, canOpen: true, canBuy: true, covered: false, canBuyPack: false },
    ],
    [
      'a pack with nothing left in its guaranteed tiers still sells',
      {
        packListing: pack,
        contents: [
          content(1, COMMON),
          content(2, COMMON),
          content(4, COMMON),
          content(3, RARE, false),
        ],
      },
      { complete: false, canOpen: false, canBuy: true, covered: false, canBuyPack: true },
    ],
  ])('%s', (_, overrides, expected) => {
    expect(boxActions(view(overrides as Partial<MysteryBoxView>))).toEqual({
      canBuyPack: false,
      ...expected,
    });
  });
});

describe('packGuarantee', () => {
  const pack = (owedGuaranteeBoxItemIds: string[] = []) => ({
    guaranteedTierIds: [RARE],
    owedGuaranteeBoxItemIds,
  });

  it('names the guaranteed tiers while one has something left', () => {
    expect(packGuarantee(view({}), pack())).toMatchObject({
      fellBack: false,
      contested: false,
      promise: 'Rare',
    });
  });

  it('falls to the rarest tier left once every guaranteed hat is owned', () => {
    const owned = view({ contents: [content(1, COMMON), content(3, RARE, false)] });
    const guarantee = packGuarantee(owned, pack());
    expect(guarantee.tiers.map((t) => t.tier.id)).toEqual([COMMON]);
    expect(guarantee).toMatchObject({
      fellBack: true,
      promise: 'Common, the rarest you have left',
    });
  });

  // A second pack bought while an unopened pack's first box could take the last guaranteed hat must
  // not promise that hat outright. Which pack gets it depends on which opens first (buy-and-open
  // opens the new one at once), so the copy says so rather than naming either pack.
  it('is contested while unopened pack first boxes could take every guaranteed hat left', () => {
    const lastRare = view({
      contents: [content(1, COMMON), content(3, RARE)],
      heldBoxItemIds: ['501'],
    });
    expect(packGuarantee(lastRare, pack(['501']))).toMatchObject({
      fellBack: false,
      contested: true,
      promise: 'Rare if one is still left when you open it, else the rarest you have left',
    });
    // An owed box already opened (no longer held) owes nothing.
    expect(packGuarantee({ ...lastRare, heldBoxItemIds: [] }, pack(['501']))).toMatchObject({
      contested: false,
      promise: 'Rare',
    });
    // Two guaranteed hats left cover one owed box and the new pack.
    const twoRare = { ...lastRare, contents: [...lastRare.contents, content(4, RARE)] };
    expect(packGuarantee(twoRare, pack(['501']))).toMatchObject({ contested: false });
  });
});

describe('afterOpen', () => {
  it('takes the drawn reward out of what is left and the box out of what is held', () => {
    const before = view({ heldBoxItemIds: ['501', '502'] });
    const after = afterOpen(before, {
      boxItemId: '501',
      boxDefinitionId: 9,
      boxVersion: 3,
      tierId: COMMON,
      contentId: 2,
      rewardDefinitionId: 102,
      rewardType: 'cosmetic',
      cosmeticId: 1002,
      odds: { tierWeight: 3, eligibleWeight: 4, tierPoolSize: 2 },
      guaranteed: false,
      replayed: false,
    });

    expect(after.contents.map((c) => [c.contentId, c.left])).toEqual([
      [1, true],
      [2, false],
      [3, true],
    ]);
    expect(after.heldBoxItemIds).toEqual(['502']);
    expect(collectedCount(after)).toEqual({ collected: 1, left: 2, total: 3 });
  });
});

describe('sortByRarity', () => {
  it('puts the rarest pull first and keeps the open order within a tier', () => {
    const pulls = [
      { boxItemId: 'a', tierId: COMMON },
      { boxItemId: 'b', tierId: RARE },
      { boxItemId: 'c', tierId: COMMON },
      { boxItemId: 'd', tierId: RARE },
    ];
    expect(sortByRarity(view(), pulls).map((p) => p.boxItemId)).toEqual(['b', 'd', 'a', 'c']);
  });
});

describe('revealChance', () => {
  it("is the tier's share over the hats left in it, as the draw recorded", () => {
    expect(revealChance({ tierWeight: 3, eligibleWeight: 4, tierPoolSize: 2 })).toBe(0.375);
  });
});

describe('formatChance', () => {
  it.each([
    [0, '0%'],
    [0.75, '75%'],
    [0.0122, '1.22%'],
    [0.00004, '<0.01%'],
    [0.0001, '0.01%'],
    [0.1, '10%'],
    [0.0999, '9.99%'],
    [0.996, '>99%'],
    [1, '100%'],
  ])('%s -> %s', (p, text) => {
    expect(formatChance(p)).toBe(text);
  });
});

describe('shelfPricesByCosmetic', () => {
  it('maps each shelf cosmetic to its price, skipping listings with none', () => {
    expect(
      shelfPricesByCosmetic([
        { items: [{ shopItem: { unitAmount: 500, cosmetic: { id: 3085 } } }] },
        {
          items: [
            { shopItem: { unitAmount: 1500, cosmetic: { id: 3100 } } },
            { shopItem: { unitAmount: 900, cosmetic: null } },
          ],
        },
      ])
    ).toEqual({ 3085: 500, 3100: 1500 });
    expect(shelfPricesByCosmetic(undefined)).toEqual({});
  });
});

describe('tierColor', () => {
  it("uses the tier's own colour, else the rarity default for its place", () => {
    expect(tierColor({ color: '#123456', sortOrder: 0 })).toBe('#123456');
    expect(tierColor({ color: null, sortOrder: 1 })).toBe(FALLBACK_TIER_COLORS[1]);
    // Past the four rarities, the rarest colour.
    expect(tierColor({ color: null, sortOrder: 9 })).toBe(FALLBACK_TIER_COLORS[3]);
  });
});

describe('tierSummaries ties', () => {
  it('orders tiers with the same place by id, the reverse of the draw walk', () => {
    const tiers = tierSummaries(
      view({
        tiers: [
          { id: 1, key: 'a', name: 'A', color: null, weight: 1, sortOrder: 0 },
          { id: 2, key: 'b', name: 'B', color: null, weight: 1, sortOrder: 0 },
        ],
        contents: [content(1, 1), content(2, 2)],
      })
    );
    expect(tiers.map((t) => t.tier.id)).toEqual([2, 1]);
  });
});

describe('boxOpenClaimKey', () => {
  it('is the same key from the server bigint and the client string', () => {
    expect(boxOpenClaimKey(501n)).toBe('box-open-501');
    expect(boxOpenClaimKey('501')).toBe('box-open-501');
  });
});

describe('tierColor for a creator pack', () => {
  it('colours a tier by its name when none is stored, so Legendary is amber in any tier count', () => {
    expect(tierColor({ key: 'legendary', color: null, sortOrder: 2 })).toBe(
      CREATOR_TIER_COLORS.legendary
    );
    expect(tierColor({ key: 'common', color: null, sortOrder: 0 })).toBe(
      CREATOR_TIER_COLORS.common
    );
  });

  it('keeps a stored colour, and falls back by order for an unknown key', () => {
    expect(tierColor({ key: 'legendary', color: '#123456', sortOrder: 2 })).toBe('#123456');
    expect(tierColor({ key: 'custom', color: null, sortOrder: 1 })).toBe(FALLBACK_TIER_COLORS[1]);
  });
});
