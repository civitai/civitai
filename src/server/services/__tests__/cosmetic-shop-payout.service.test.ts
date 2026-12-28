import type * as PromClient from '~/server/prom/client';
import type * as RedisCaches from '~/server/redis/caches';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mocks } = vi.hoisted(() => ({
  mocks: {
    shopItemFindUnique: vi.fn(),
    shopItemUpdate: vi.fn(),
    userFindUnique: vi.fn(),
    resaleFindUnique: vi.fn(),
    userCosmeticFindFirst: vi.fn(),
    purchasesFindUnique: vi.fn(),
    purchasesCreate: vi.fn(),
    purchasesUpdate: vi.fn(),
    userCosmeticCreate: vi.fn(),
    createBuzzTransaction: vi.fn(),
    createMultiTx: vi.fn(),
    refundMultiTx: vi.fn(),
    logToAxiom: vi.fn(),
    getBlockedPairIds: vi.fn(),
  },
}));

// `importOriginal` keeps the rest of the module real: this suite's import graph
// reaches prom collectors it never names, and a hand-listed mock silently breaks
// the moment that graph grows.
vi.mock('~/server/prom/client', async (importOriginal) => ({
  ...(await importOriginal<typeof PromClient>()),
  dbReadFallbackCounter: { inc: vi.fn() },
}));
// The post-commit sticker cache bust would reach a Redis that isn't running here,
// and its failure path logs to axiom — which these tests assert stays silent.
// `importOriginal` leaves every other cache export real.
vi.mock('~/server/redis/caches', async (importOriginal) => ({
  ...(await importOriginal<typeof RedisCaches>()),
  refreshOwnedStickerCache: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/buzz.service', () => ({
  createBuzzTransaction: mocks.createBuzzTransaction,
  createMultiAccountBuzzTransaction: mocks.createMultiTx,
  refundMultiAccountTransaction: mocks.refundMultiTx,
  refundTransaction: vi.fn(),
}));
vi.mock('~/server/services/image.service', () => ({
  createEntityImages: vi.fn(),
  getAllImages: vi.fn(),
  enqueueImageIngestion: vi.fn(),
}));
vi.mock('~/server/services/user-preferences.service', () => ({
  getBlockedPairIds: mocks.getBlockedPairIds,
}));

import { computeCreatorShopSplit } from '~/server/schema/creator-shop.schema';
import { TransactionType } from '~/shared/constants/buzz.constants';
import { purchaseCosmeticShopItem } from '../cosmetic-shop.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import {
  installShopPurchaseClaimFake,
  shopPurchaseClaimFake,
} from '~/test-utils/shopPurchaseClaimFake';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
dbMock.dbRead.cosmeticShopItem.findUnique.mockImplementation((...args: unknown[]) =>
  (mocks.shopItemFindUnique as (...a: unknown[]) => unknown)(...args)
);
dbMock.dbRead.user.findUnique.mockImplementation((...args: unknown[]) =>
  (mocks.userFindUnique as (...a: unknown[]) => unknown)(...args)
);
dbMock.dbRead.userCosmeticShopItemResale.findUnique.mockImplementation((...args: unknown[]) =>
  (mocks.resaleFindUnique as (...a: unknown[]) => unknown)(...args)
);
dbMock.dbWrite.cosmeticShopItem.update.mockImplementation((...args: unknown[]) =>
  (mocks.shopItemUpdate as (...a: unknown[]) => unknown)(...args)
);
dbMock.dbWrite.userCosmetic.findFirst.mockImplementation((...args: unknown[]) =>
  (mocks.userCosmeticFindFirst as (...a: unknown[]) => unknown)(...args)
);
dbMock.dbWrite.userCosmeticShopPurchases.findUnique.mockImplementation((...args: unknown[]) =>
  (mocks.purchasesFindUnique as (...a: unknown[]) => unknown)(...args)
);
dbMock.dbWrite.userCosmeticShopPurchases.update.mockImplementation((...args: unknown[]) =>
  (mocks.purchasesUpdate as (...a: unknown[]) => unknown)(...args)
);
let claims = shopPurchaseClaimFake();
dbMock.dbWrite.$transaction.mockImplementation((fn: (tx: unknown) => Promise<unknown>) =>
  claims.rollbackOnThrow(() =>
    fn({
      userCosmeticShopPurchases: { create: mocks.purchasesCreate },
      // Not owned under the grant lock: the re-check passes and the grant proceeds.
      userCosmetic: { create: mocks.userCosmeticCreate, findFirst: vi.fn(async () => null) },
      cosmeticShopPurchaseClaim: claims.txDelegate,
      $executeRaw: vi.fn(),
    })
  )
);
beforeEach(() => {
  claims = installShopPurchaseClaimFake();
});
loggingMock.logToAxiom.mockImplementation((...args: unknown[]) =>
  (mocks.logToAxiom as (...a: unknown[]) => unknown)(...args)
);

const BUYER_ID = 1;
const CREATOR_ID = 100;
const RESELLER_ID = 200;
const SHOP_ITEM_ID = 42;
const PRICE = 10000;

const shopItemRow = ({
  meta = { sellableByOthers: true, sellerShare: 20 },
  createdById = CREATOR_ID as number | null,
  unitAmount = PRICE,
  type = 'Badge',
  status = 'Published',
  listed = true,
} = {}) => ({
  id: SHOP_ITEM_ID,
  status,
  listed,
  cosmeticId: 7,
  availableQuantity: null,
  availableFrom: null,
  availableTo: null,
  unitAmount,
  title: 'Test Badge',
  meta,
  addedById: createdById,
  cosmetic: { type, createdById },
  _count: { purchases: 0 },
});

// The payout runs inside withRetries + a catch that swallows errors into axiom,
// so a broken payout still "succeeds". Every test therefore asserts the actual
// Sell transactions (recipient + amount), never just the absence of an error.
const sellCalls = () =>
  mocks.createBuzzTransaction.mock.calls
    .map(([arg]) => arg)
    .filter((arg) => arg.type === TransactionType.Sell);

// The buyer's charge, per funding account. Defaults to the whole price in yellow.
const chargeResponse = (charges: { accountType: string; amount: number }[]) => ({
  transactionIds: charges.map((c, i) => ({ transactionId: `tx-${i}`, ...c })),
  totalAmount: charges.reduce((sum, c) => sum + c.amount, 0),
  transactionCount: charges.length,
});

const purchase = (viaShopUserId?: number, payWith?: 'default' | 'blue-first') =>
  purchaseCosmeticShopItem({ userId: BUYER_ID, shopItemId: SHOP_ITEM_ID, viaShopUserId, payWith });

describe('purchaseCosmeticShopItem payouts', () => {
  beforeEach(() => {
    Object.values(mocks).forEach((m) => m.mockReset());
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow());
    mocks.userCosmeticFindFirst.mockResolvedValue(null); // buyer doesn't own it yet
    mocks.userCosmeticCreate.mockResolvedValue({ userId: BUYER_ID, cosmeticId: 7 });
    mocks.createBuzzTransaction.mockResolvedValue({ transactionId: 'tx-1' });
    mocks.createMultiTx.mockResolvedValue(
      chargeResponse([{ accountType: 'yellow', amount: PRICE }])
    );
    mocks.getBlockedPairIds.mockResolvedValue([]);
    mocks.resaleFindUnique.mockResolvedValue(null); // nobody resells it by default
  });

  it('a block between buyer and creator rejects the purchase before any charge', async () => {
    mocks.getBlockedPairIds.mockResolvedValue([CREATOR_ID]);

    await expect(purchase()).rejects.toThrow('is not available');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  // A deleted account sells nothing: the payout would land in it (hq:creator_shop_keeps_t91v).
  it('refuses an item whose creator deleted their account, before any charge', async () => {
    mocks.shopItemFindUnique.mockResolvedValue({
      ...shopItemRow(),
      cosmetic: { type: 'Badge', createdById: CREATOR_ID, creator: { deletedAt: new Date() } },
    });

    await expect(purchase()).rejects.toThrow('is not available');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
    expect(sellCalls()).toEqual([]);
  });

  it('refuses a pack whose lister deleted their account, before any charge', async () => {
    mocks.shopItemFindUnique.mockResolvedValue({
      ...shopItemRow(),
      cosmeticId: null,
      cosmetic: null,
      addedBy: { deletedAt: new Date() },
    });

    // Packs on, so the refusal is the deleted lister's and not the packs flag.
    await expect(
      purchaseCosmeticShopItem({ userId: BUYER_ID, shopItemId: SHOP_ITEM_ID, packsEnabled: true })
    ).rejects.toThrow('pack is not available');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  it('a resale through a reseller who deleted their account pays the creator the full pool', async () => {
    mocks.resaleFindUnique.mockResolvedValue({ sellerShare: 20, user: { deletedAt: new Date() } });

    await purchase(RESELLER_ID);

    expect(sellCalls().map((c) => [c.toAccountId, c.amount])).toEqual([[CREATOR_ID, 7000]]);
  });

  it('official items (no creator) skip the block lookup entirely', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow({ createdById: null, meta: {} }));

    await purchase();
    expect(mocks.getBlockedPairIds).not.toHaveBeenCalled();
  });

  it('charges the buyer the full price to the bank before paying anyone', async () => {
    await purchase();

    const charge = mocks.createMultiTx.mock.calls[0][0];
    expect(charge).toMatchObject({
      fromAccountId: BUYER_ID,
      fromAccountTypes: ['yellow'],
      toAccountId: 0,
      amount: PRICE,
      type: TransactionType.Purchase,
    });
    expect(charge.externalTransactionIdPrefix).toMatch(
      new RegExp(`^cosmetic-purchase-v2-${BUYER_ID}-${SHOP_ITEM_ID}-`)
    );
  });

  it('own-storefront purchase pays the creator the full 70% pool: 7000 (no shop-settings lookup)', async () => {
    await purchase(CREATOR_ID);

    // The creator selling their own item is the full-pool case on its own —
    // the shop's `enabled` flag is visibility, not a payout term — so there is
    // no settings blob to consult.
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
    expect(sellCalls()).toEqual([
      expect.objectContaining({
        fromAccountId: 0,
        toAccountId: CREATOR_ID,
        amount: 7000,
        externalTransactionId: expect.stringMatching(`:sell:${CREATOR_ID}:yellow$`),
      }),
    ]);
  });

  // Regression guard for 868kxwtn3: a creator selling their own sellable item on
  // their own storefront kept only ~50% because the payout gated the full pool on
  // `creatorShop.enabled`. Own-store sales pay the full 70% pool regardless of
  // that flag — there is no other creator reselling, so no seller share is
  // diverted to the platform.
  it('own-storefront purchase pays the full 70% pool even when the shop is not enabled: 7000', async () => {
    mocks.userFindUnique.mockResolvedValue({ settings: { creatorShop: { enabled: false } } });

    await purchase(CREATOR_ID);

    expect(sellCalls()).toEqual([
      expect.objectContaining({ toAccountId: CREATOR_ID, amount: 7000 }),
    ]);
  });

  // Civitai selling a resellable item from its own shop is not a resale: no
  // reseller made the sale, so the seller share is the creator's, not the platform's.
  // A creator can't be their own reseller, even if a resale row names them.
  it('own-storefront purchase with a resale row under the creator still pays one 7000 leg', async () => {
    mocks.resaleFindUnique.mockResolvedValue({ sellerShare: 20 });

    await purchase(CREATOR_ID);

    expect(sellCalls()).toEqual([
      expect.objectContaining({ toAccountId: CREATOR_ID, amount: 7000 }),
    ]);
  });

  it('official Civitai shop sale of a resellable item pays the creator the full pool: 7000', async () => {
    await purchase(-1);

    expect(mocks.userFindUnique).not.toHaveBeenCalled();
    expect(sellCalls()).toEqual([
      expect.objectContaining({ toAccountId: CREATOR_ID, amount: 7000 }),
    ]);
    expect(mocks.purchasesUpdate.mock.calls[0][0].data.meta).toEqual({
      payouts: [{ userId: CREATOR_ID, amount: 7000, color: 'yellow', transactionId: 'tx-1' }],
      platformCut: 3000,
    });
  });

  it('unattributed purchase of a resellable item pays the creator the full pool: 7000', async () => {
    await purchase(undefined);

    expect(mocks.userFindUnique).not.toHaveBeenCalled();
    expect(sellCalls()).toEqual([
      expect.objectContaining({ toAccountId: CREATOR_ID, amount: 7000 }),
    ]);
  });

  it('unattributed purchase of a NON-sellable item pays the creator the full pool: 7000', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow({ meta: { sellableByOthers: false } }));

    await purchase(undefined);

    expect(sellCalls()).toEqual([
      expect.objectContaining({ toAccountId: CREATOR_ID, amount: 7000 }),
    ]);
  });

  it('verified cross-creator resale splits the pool: creator 5000, reseller 2000, distinct external ids', async () => {
    mocks.resaleFindUnique.mockResolvedValue({ sellerShare: 20 });

    await purchase(RESELLER_ID);

    // One indexed lookup on the resale table — no settings blob involved.
    expect(mocks.resaleFindUnique).toHaveBeenCalledWith({
      where: { userId_shopItemId: { userId: RESELLER_ID, shopItemId: SHOP_ITEM_ID } },
      select: { sellerShare: true, user: { select: { deletedAt: true } } },
    });
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
    const sells = sellCalls();
    expect(sells).toHaveLength(2);
    expect(sells).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fromAccountId: 0,
          toAccountId: CREATOR_ID,
          amount: 5000,
          externalTransactionId: expect.stringMatching(`:sell:${CREATOR_ID}:yellow$`),
        }),
        expect.objectContaining({
          fromAccountId: 0,
          toAccountId: RESELLER_ID,
          amount: 2000,
          externalTransactionId: expect.stringMatching(`:sell:${RESELLER_ID}:yellow$`),
        }),
      ])
    );
    expect(sells[0].externalTransactionId).not.toBe(sells[1].externalTransactionId);
  });

  it('records who was paid on the purchase row, so a takedown can reverse it exactly', async () => {
    mocks.resaleFindUnique.mockResolvedValue({ sellerShare: 20 });

    await purchase(RESELLER_ID);

    const update = mocks.purchasesUpdate.mock.calls[0][0];
    expect(update.where.buzzTransactionId).toEqual(expect.stringContaining('cosmetic-purchase-'));
    // The payout's own transaction id is recorded so a takedown refunds that
    // transaction rather than charging the recipient a separate reversal.
    expect(update.data.meta.payouts).toEqual(
      expect.arrayContaining([
        { userId: CREATOR_ID, amount: 5000, color: 'yellow', transactionId: 'tx-1' },
        { userId: RESELLER_ID, amount: 2000, color: 'yellow', transactionId: 'tx-1' },
      ])
    );
    // The 30% the platform keeps has no recipient to claw back from.
    expect(update.data.meta.platformCut).toBe(3000);
  });

  it('invalid reseller attribution (no resale listing for the item) pays no seller share: creator 7000', async () => {
    mocks.resaleFindUnique.mockResolvedValue(null);

    await purchase(RESELLER_ID);

    expect(sellCalls()).toEqual([
      expect.objectContaining({ toAccountId: CREATOR_ID, amount: 7000 }),
    ]);
  });

  // The share is credited from the listing row looked up under the attributed
  // id, so naming someone else can neither take the real reseller's cut nor
  // stop them being paid on their own sales.
  it('pays a real reseller their share while a spoofed attribution on the same item gets nothing', async () => {
    const SPOOF_ID = 300;
    mocks.resaleFindUnique.mockImplementation(
      async ({ where }: { where: { userId_shopItemId: { userId: number } } }) =>
        where.userId_shopItemId.userId === RESELLER_ID ? { sellerShare: 20 } : null
    );

    await purchase(SPOOF_ID);
    expect(sellCalls()).toEqual([
      expect.objectContaining({ toAccountId: CREATOR_ID, amount: 7000 }),
    ]);

    mocks.createBuzzTransaction.mockClear();
    await purchase(RESELLER_ID);
    expect(sellCalls()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toAccountId: CREATOR_ID, amount: 5000 }),
        expect.objectContaining({ toAccountId: RESELLER_ID, amount: 2000 }),
      ])
    );
    expect(sellCalls()).toHaveLength(2);
  });

  it('genuine self-resale (buyer resells the item) gets no kickback: creator keeps the full 7000, buyer nothing', async () => {
    mocks.resaleFindUnique.mockResolvedValue({ sellerShare: 20 });

    await purchase(BUYER_ID);

    const sells = sellCalls();
    expect(sells).toEqual([expect.objectContaining({ toAccountId: CREATOR_ID, amount: 7000 })]);
    expect(sells.some((s) => s.toAccountId === BUYER_ID)).toBe(false);
  });

  it('bogus self-attribution (buyer does NOT resell the item) is treated as unattributed: creator 7000', async () => {
    mocks.resaleFindUnique.mockResolvedValue(null);

    await purchase(BUYER_ID);

    const sells = sellCalls();
    expect(sells).toEqual([expect.objectContaining({ toAccountId: CREATOR_ID, amount: 7000 })]);
    expect(sells.some((s) => s.toAccountId === BUYER_ID)).toBe(false);
  });

  it('legacy official item (no cosmetic creator) splits the FULL price across meta.paidToUserIds: 5000 each', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(
      shopItemRow({ createdById: null, meta: { paidToUserIds: [11, 22] } })
    );

    await purchase(undefined);

    expect(sellCalls()).toEqual([
      expect.objectContaining({
        toAccountId: 11,
        amount: 5000,
        externalTransactionId: expect.stringMatching(':sell:11:yellow$'),
      }),
      expect.objectContaining({
        toAccountId: 22,
        amount: 5000,
        externalTransactionId: expect.stringMatching(':sell:22:yellow$'),
      }),
    ]);
  });

  it('a reseller listing at 70% leaves the creator 0 — no zero-amount payout is created', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(
      shopItemRow({ meta: { sellableByOthers: true, sellerShare: 70 } })
    );
    mocks.resaleFindUnique.mockResolvedValue({ sellerShare: 70 });

    await purchase(RESELLER_ID);

    expect(sellCalls()).toEqual([
      expect.objectContaining({ toAccountId: RESELLER_ID, amount: 7000 }),
    ]);
    // And the payout block didn't silently blow up either.
    expect(mocks.logToAxiom).not.toHaveBeenCalled();
  });

  // The bait-and-switch these guard against: entice creators to list your
  // cosmetic at a generous share, then cut it (or revoke resale) once they have.
  it('pays the reseller the share on their listing after the creator cuts the item’s', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(
      shopItemRow({ meta: { sellableByOthers: true, sellerShare: 5 } })
    );
    mocks.resaleFindUnique.mockResolvedValue({ sellerShare: 20 });

    await purchase(RESELLER_ID);

    expect(sellCalls()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toAccountId: RESELLER_ID, amount: 2000 }),
        expect.objectContaining({ toAccountId: CREATOR_ID, amount: 5000 }),
      ])
    );
  });

  // The listing row is the permission as well as the terms, so withdrawing
  // resale can't strip someone who already listed.
  it('keeps paying a grandfathered reseller after resale is switched off entirely', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(
      shopItemRow({ meta: { sellableByOthers: false, sellerShare: 0 } })
    );
    mocks.resaleFindUnique.mockResolvedValue({ sellerShare: 20 });

    await purchase(RESELLER_ID);

    expect(sellCalls()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toAccountId: RESELLER_ID, amount: 2000 }),
        expect.objectContaining({ toAccountId: CREATOR_ID, amount: 5000 }),
      ])
    );
  });

  // Switching resale off has to still mean something: it stops NEW listings, and
  // a shop that never listed gets nothing.
  it('pays no seller share once resale is off and the shop never listed the item', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(
      shopItemRow({ meta: { sellableByOthers: false, sellerShare: 20 } })
    );
    mocks.resaleFindUnique.mockResolvedValue(null);

    await purchase(RESELLER_ID);

    expect(sellCalls()).toEqual([
      expect.objectContaining({ toAccountId: CREATOR_ID, amount: 7000 }),
    ]);
  });

  it('pays the creator the full pool with no reseller, whatever share the item offers', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(
      shopItemRow({ meta: { sellableByOthers: true, sellerShare: 70 } })
    );

    await purchase(-1);

    expect(sellCalls()).toEqual([
      expect.objectContaining({ toAccountId: CREATOR_ID, amount: 7000 }),
    ]);
  });

  // Withdrawing an item ends its resale listings, so a stale row must not keep
  // selling it. Asserted here as well as at the source, because this is the path
  // that would take a buyer's Buzz for something that's off sale.
  it('refuses a delisted item even with a resale row still present', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow({ listed: false }));
    mocks.resaleFindUnique.mockResolvedValue({ sellerShare: 20 });

    await expect(purchase(RESELLER_ID)).rejects.toThrow('This cosmetic is not available');
    await expect(purchase(undefined)).rejects.toThrow('This cosmetic is not available');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  it('refuses an archived item, whoever it is bought through', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow({ status: 'Archived', listed: false }));
    mocks.resaleFindUnique.mockResolvedValue({ sellerShare: 20 });

    await expect(purchase(RESELLER_ID)).rejects.toThrow('This cosmetic is not available');
    await expect(purchase(CREATOR_ID)).rejects.toThrow('This cosmetic is not available');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  // Re-listing re-enters review, and a pending item is not for sale — through a
  // reseller's shop or anywhere else.
  it('refuses an item that is back in review after being re-listed', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow({ status: 'PendingReview' }));
    mocks.resaleFindUnique.mockResolvedValue({ sellerShare: 20 });

    await expect(purchase(RESELLER_ID)).rejects.toThrow('This cosmetic is not available');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  it('never swallows a payout mis-assertion: successful runs log nothing to axiom', async () => {
    await purchase(undefined);

    expect(mocks.logToAxiom).not.toHaveBeenCalled();
    expect(mocks.refundMultiTx).not.toHaveBeenCalled();
  });
});

describe('purchaseCosmeticShopItem blue buzz payments', () => {
  beforeEach(() => {
    Object.values(mocks).forEach((m) => m.mockReset());
    mocks.shopItemFindUnique.mockResolvedValue(
      shopItemRow({ meta: { sellableByOthers: false, acceptsBlueBuzz: true } })
    );
    mocks.userCosmeticFindFirst.mockResolvedValue(null);
    mocks.userCosmeticCreate.mockResolvedValue({ userId: BUYER_ID, cosmeticId: 7 });
    mocks.createBuzzTransaction.mockResolvedValue({ transactionId: 'tx-1' });
    mocks.createMultiTx.mockResolvedValue(chargeResponse([{ accountType: 'blue', amount: PRICE }]));
    mocks.getBlockedPairIds.mockResolvedValue([]);
  });

  it('rejects blue payment for items that do not accept it, before any charge', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow({ meta: { sellableByOthers: false } }));

    await expect(purchase(undefined, 'blue-first')).rejects.toThrow('does not accept Blue Buzz');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  it('fully-covered blue-first purchase pays the creator the whole pool in blue', async () => {
    await purchase(undefined, 'blue-first');

    expect(mocks.createMultiTx.mock.calls[0][0].fromAccountTypes).toEqual(['blue', 'yellow']);
    expect(sellCalls()).toEqual([
      expect.objectContaining({
        toAccountId: CREATOR_ID,
        toAccountType: 'blue',
        amount: 7000,
        externalTransactionId: expect.stringMatching(`:sell:${CREATOR_ID}:blue$`),
      }),
    ]);
  });

  it('blue-first: drains blue then the domain color, payout pro-rated per color', async () => {
    // Buyer had 6000 blue; the remaining 4000 came from yellow.
    mocks.createMultiTx.mockResolvedValue(
      chargeResponse([
        { accountType: 'blue', amount: 6000 },
        { accountType: 'yellow', amount: 4000 },
      ])
    );

    await purchase(undefined, 'blue-first');

    expect(mocks.createMultiTx.mock.calls[0][0].fromAccountTypes).toEqual(['blue', 'yellow']);
    // Creator pool 7000 → floor(7000 * 6000/10000) = 4200 blue + 2800 yellow.
    expect(sellCalls()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toAccountId: CREATOR_ID, toAccountType: 'blue', amount: 4200 }),
        expect.objectContaining({ toAccountId: CREATOR_ID, toAccountType: 'yellow', amount: 2800 }),
      ])
    );
    expect(sellCalls()).toHaveLength(2);
  });

  it('default payment on a blue-accepting item stays on the domain color', async () => {
    mocks.createMultiTx.mockResolvedValue(
      chargeResponse([{ accountType: 'yellow', amount: PRICE }])
    );

    await purchase(undefined, 'default');

    expect(mocks.createMultiTx.mock.calls[0][0].fromAccountTypes).toEqual(['yellow']);
    expect(sellCalls()).toEqual([
      expect.objectContaining({ toAccountId: CREATOR_ID, toAccountType: 'yellow', amount: 7000 }),
    ]);
  });
});

describe('computeCreatorShopSplit', () => {
  it('price 10000 / share 20 → pool 7000, seller 2000, creator 5000, platform 3000', () => {
    expect(computeCreatorShopSplit(10000, 20)).toEqual({
      creatorPool: 7000,
      sellerAmount: 2000,
      creatorAmount: 5000,
      platformCut: 3000,
    });
  });

  it('defaults to share 0: creator keeps the whole pool', () => {
    expect(computeCreatorShopSplit(10000)).toEqual({
      creatorPool: 7000,
      sellerAmount: 0,
      creatorAmount: 7000,
      platformCut: 3000,
    });
  });

  it('clamps share above 70 down to 70 (seller can never eat into the platform cut)', () => {
    expect(computeCreatorShopSplit(10000, 90)).toEqual({
      creatorPool: 7000,
      sellerAmount: 7000,
      creatorAmount: 0,
      platformCut: 3000,
    });
  });

  it('clamps negative share up to 0', () => {
    expect(computeCreatorShopSplit(10000, -5)).toEqual({
      creatorPool: 7000,
      sellerAmount: 0,
      creatorAmount: 7000,
      platformCut: 3000,
    });
  });

  it('floors on odd prices — remainder goes to the platform, never minted', () => {
    // 999 * 0.7 = 699.3 → 699; 999 * 0.2 = 199.8 → 199
    const split = computeCreatorShopSplit(999, 20);
    expect(split).toEqual({
      creatorPool: 699,
      sellerAmount: 199,
      creatorAmount: 500,
      platformCut: 300,
    });
    expect(split.creatorAmount + split.sellerAmount + split.platformCut).toBeLessThanOrEqual(999);
  });
});

// Every LISTING path filters stickers out when the flag is off, but filtered
// from a list is not refused: with a shop item id in hand a buyer could pay for
// a sticker they then can't place, because the picker is gated too.
describe('purchaseCosmeticShopItem sticker gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getBlockedPairIds.mockResolvedValue([]);
    mocks.userFindUnique.mockResolvedValue({ id: BUYER_ID });
    mocks.userCosmeticFindFirst.mockResolvedValue(null);
    mocks.createMultiTx.mockResolvedValue(chargeResponse([{ accountType: 'user', amount: PRICE }]));
  });

  it('refuses to sell a sticker when the flag is off', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow({ type: 'Sticker' }));
    await expect(
      purchaseCosmeticShopItem({ userId: BUYER_ID, shopItemId: SHOP_ITEM_ID })
    ).rejects.toThrow('is not available');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  it('sells a sticker when the flag is on', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow({ type: 'Sticker' }));
    await purchaseCosmeticShopItem({
      userId: BUYER_ID,
      shopItemId: SHOP_ITEM_ID,
      stickersEnabled: true,
    });
    expect(mocks.createMultiTx).toHaveBeenCalled();
  });

  // The regression that would go unnoticed: the gate must not reach any other type.
  it('still sells a badge with the flag off', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow());
    await purchaseCosmeticShopItem({ userId: BUYER_ID, shopItemId: SHOP_ITEM_ID });
    expect(mocks.createMultiTx).toHaveBeenCalled();
  });
});

// A sticker is spent, not worn: a purchase is a batch of uses, so someone out of
// them is buying the same thing they bought the first time. Every other
// single-ownership type stays refused — owning a second badge gets you nothing.
describe('purchaseCosmeticShopItem repeat purchases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getBlockedPairIds.mockResolvedValue([]);
    mocks.userFindUnique.mockResolvedValue({ id: BUYER_ID });
    mocks.userCosmeticCreate.mockResolvedValue({ userId: BUYER_ID, cosmeticId: 7 });
    mocks.createMultiTx.mockResolvedValue(
      chargeResponse([{ accountType: 'yellow', amount: PRICE }])
    );
  });

  it('sells a sticker to someone who already owns a spent holding of it', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow({ type: 'Sticker' }));
    // 🔴 Answers by QUERY, not by call order. The buyer holds a spent (finite)
    // row: the ownership lookup — which only the reverted code makes — must see
    // it and throw, while the unlimited lookup this code makes finds nothing.
    // Keyed on call order instead, the same mock passes against a revert,
    // because for a sticker today there is exactly one `findFirst`.
    mocks.userCosmeticFindFirst.mockImplementation(({ where }: { where: { remaining?: null } }) =>
      Promise.resolve('remaining' in where ? null : { claimKey: 'held' })
    );

    await purchaseCosmeticShopItem({
      userId: BUYER_ID,
      shopItemId: SHOP_ITEM_ID,
      stickersEnabled: true,
    });

    expect(mocks.createMultiTx).toHaveBeenCalled();
    // A second row, not an edit of the first: the claim key is the transaction
    // id, and `getStickerBalances` sums across holdings.
    expect(mocks.userCosmeticCreate).toHaveBeenCalled();
  });

  // Repeat purchases are what make a duplicate charge reachable at all: every
  // other type is still refused by the ownership check.
  it('refuses a replay of the same buying intent instead of charging twice', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow({ type: 'Sticker' }));
    mocks.userCosmeticFindFirst.mockResolvedValue(null);
    const key = '11111111-1111-4111-8111-111111111111';
    const transactionId = `cosmetic-purchase-v2-${BUYER_ID}-${SHOP_ITEM_ID}-${key}`;
    claims.rows.set(transactionId, {
      transactionId,
      userId: BUYER_ID,
      shopItemId: SHOP_ITEM_ID,
      amount: 1,
      attempts: 1,
      status: 'paid',
    });

    await expect(
      purchaseCosmeticShopItem({
        userId: BUYER_ID,
        shopItemId: SHOP_ITEM_ID,
        stickersEnabled: true,
        idempotencyKey: '11111111-1111-4111-8111-111111111111',
      })
    ).rejects.toThrow('already been completed');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  it('charges when the intent has not been seen before', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow({ type: 'Sticker' }));
    mocks.userCosmeticFindFirst.mockResolvedValue(null);
    mocks.purchasesFindUnique.mockResolvedValue(null);

    await purchaseCosmeticShopItem({
      userId: BUYER_ID,
      shopItemId: SHOP_ITEM_ID,
      stickersEnabled: true,
      idempotencyKey: '22222222-2222-4222-8222-222222222222',
    });

    expect(mocks.createMultiTx).toHaveBeenCalled();
    // The key IS the transaction id, which is what makes the replay above
    // recognisable — a random one per attempt would never match.
    expect(mocks.createMultiTx.mock.calls[0][0].externalTransactionIdPrefix).toContain(
      '22222222-2222-4222-8222-222222222222'
    );
  });

  // The buyer pressed a button showing a number. A listing re-priced while a
  // shop panel sat open must refuse rather than charge the new one silently.
  it('refuses when the price moved since the button rendered', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow({ unitAmount: 9999 }));
    mocks.userCosmeticFindFirst.mockResolvedValue(null);

    await expect(
      purchaseCosmeticShopItem({
        userId: BUYER_ID,
        shopItemId: SHOP_ITEM_ID,
        expectedUnitAmount: PRICE,
      })
    ).rejects.toThrow('price changed');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  it('charges when the expected price still matches', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow());
    mocks.userCosmeticFindFirst.mockResolvedValue(null);

    await purchaseCosmeticShopItem({
      userId: BUYER_ID,
      shopItemId: SHOP_ITEM_ID,
      expectedUnitAmount: PRICE,
    });

    expect(mocks.createMultiTx).toHaveBeenCalled();
  });

  it('refuses a second sale when the buyer already has unlimited uses', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow({ type: 'Sticker' }));
    mocks.userCosmeticFindFirst.mockResolvedValue({ id: 5 });

    await expect(
      purchaseCosmeticShopItem({
        userId: BUYER_ID,
        shopItemId: SHOP_ITEM_ID,
        stickersEnabled: true,
      })
    ).rejects.toThrow('unlimited uses');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  it('still refuses a second badge', async () => {
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow());
    mocks.userCosmeticFindFirst.mockResolvedValue({ id: 9 });

    await expect(
      purchaseCosmeticShopItem({ userId: BUYER_ID, shopItemId: SHOP_ITEM_ID })
    ).rejects.toThrow('already own');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });
});

describe('purchaseCosmeticShopItem creator restocking their own sticker', () => {
  beforeEach(() => {
    Object.values(mocks).forEach((m) => m.mockReset());
    mocks.getBlockedPairIds.mockResolvedValue([]);
    mocks.resaleFindUnique.mockResolvedValue(null);
    mocks.userCosmeticCreate.mockResolvedValue({ userId: BUYER_ID, cosmeticId: 7 });
    mocks.createBuzzTransaction.mockResolvedValue({ transactionId: 'tx-1' });
    mocks.createMultiTx.mockResolvedValue(
      chargeResponse([{ accountType: 'yellow', amount: PRICE }])
    );
    // The creator holds their spent approval grant; only the unlimited lookup
    // (which filters on `remaining`) comes back empty.
    mocks.userCosmeticFindFirst.mockImplementation(({ where }: { where: { remaining?: null } }) =>
      Promise.resolve('remaining' in where ? null : { claimKey: 'creator-shop' })
    );
  });

  const ownSticker = () =>
    mocks.shopItemFindUnique.mockResolvedValue(
      shopItemRow({ type: 'Sticker', createdById: BUYER_ID })
    );

  it('sells the creator their own sticker at full price and grants the uses', async () => {
    ownSticker();

    await purchaseCosmeticShopItem({
      userId: BUYER_ID,
      shopItemId: SHOP_ITEM_ID,
      stickersEnabled: true,
    });

    expect(mocks.createMultiTx.mock.calls[0][0]).toMatchObject({
      fromAccountId: BUYER_ID,
      toAccountId: 0,
      amount: PRICE,
    });
    expect(mocks.userCosmeticCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ userId: BUYER_ID }) })
    );
  });

  it.each([
    ['the official shop', undefined],
    ['their own storefront', BUYER_ID],
  ])('pays the creator none of their own money back, bought through %s', async (_, via) => {
    ownSticker();

    await purchaseCosmeticShopItem({
      userId: BUYER_ID,
      shopItemId: SHOP_ITEM_ID,
      viaShopUserId: via,
      stickersEnabled: true,
    });

    expect(mocks.createMultiTx).toHaveBeenCalled();
    expect(sellCalls()).toEqual([]);
    expect(mocks.purchasesUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: { meta: { payouts: [], platformCut: PRICE } } })
    );
  });

  // No holding is found, so only the creator gate can refuse: the single-ownership
  // check further down would otherwise throw the same message for a badge.
  it.each(['Badge', 'ContentDecoration'])('still refuses a creator their own %s', async (type) => {
    mocks.userCosmeticFindFirst.mockResolvedValue(null);
    mocks.shopItemFindUnique.mockResolvedValue(shopItemRow({ type, createdById: BUYER_ID }));

    await expect(
      purchaseCosmeticShopItem({ userId: BUYER_ID, shopItemId: SHOP_ITEM_ID })
    ).rejects.toThrow('You already own this cosmetic');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  it("still pays another creator's storefront its share when the creator restocks there", async () => {
    ownSticker();
    mocks.resaleFindUnique.mockResolvedValue({ sellerShare: 20 });

    await purchaseCosmeticShopItem({
      userId: BUYER_ID,
      shopItemId: SHOP_ITEM_ID,
      viaShopUserId: RESELLER_ID,
      stickersEnabled: true,
    });

    const { sellerAmount } = computeCreatorShopSplit(PRICE, 20);
    expect(sellCalls()).toEqual([
      expect.objectContaining({ toAccountId: RESELLER_ID, amount: sellerAmount }),
    ]);
  });

  it('refuses a creator whose own sticker grant is unlimited', async () => {
    ownSticker();
    mocks.userCosmeticFindFirst.mockResolvedValue({ claimKey: 'creator-shop' });

    await expect(
      purchaseCosmeticShopItem({
        userId: BUYER_ID,
        shopItemId: SHOP_ITEM_ID,
        stickersEnabled: true,
      })
    ).rejects.toThrow('unlimited uses');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });
});
