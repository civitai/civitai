import type * as PromClient from '~/server/prom/client';
import type * as RedisCaches from '~/server/redis/caches';
import type * as CosmeticPackService from '~/server/services/cosmetic-pack.service';
import type * as EventShopItem from '~/server/events/event-shop-item';
import type * as UserPreferences from '~/server/services/user-preferences.service';
import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Buying a mystery box: the shop's claim-first purchase, granting one held box `Item`. The
// refusals all come before the claim, and the "is anything left for you" check and the claim
// happen under the buyer's item-holder lock, so two purchases cannot both take the last thing.

const { mocks } = vi.hoisted(() => ({
  mocks: {
    createMultiTx: vi.fn(),
    createTx: vi.fn(),
    blockedPairIds: vi.fn(),
    refundMultiTx: vi.fn(),
    listMultiTx: vi.fn(),
    purchaseCosmeticPack: vi.fn(),
    assertEventPurchasable: vi.fn(),
    getEventBuyerTeam: vi.fn(),
  },
}));

vi.mock('~/server/prom/client', async (importOriginal) => ({
  ...(await importOriginal<typeof PromClient>()),
  dbReadFallbackCounter: { inc: vi.fn() },
}));
vi.mock('~/server/redis/caches', async (importOriginal) => ({
  ...(await importOriginal<typeof RedisCaches>()),
  refreshOwnedStickerCache: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/buzz.service', () => ({
  createBuzzTransaction: mocks.createTx,
  createMultiAccountBuzzTransaction: mocks.createMultiTx,
  refundMultiAccountTransaction: mocks.refundMultiTx,
  getMultiAccountTransactionsByPrefix: mocks.listMultiTx,
  refundTransaction: vi.fn(),
}));
vi.mock('~/server/services/user-preferences.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserPreferences>()),
  getBlockedPairIds: mocks.blockedPairIds,
}));
vi.mock('~/server/services/image.service', () => ({
  createEntityImages: vi.fn(),
  getAllImages: vi.fn(),
  enqueueImageIngestion: vi.fn(),
}));
vi.mock('~/server/services/cosmetic-pack.service', async (importOriginal) => ({
  ...(await importOriginal<typeof CosmeticPackService>()),
  getPackMembers: vi.fn(async () => []),
  purchaseCosmeticPack: mocks.purchaseCosmeticPack,
}));
vi.mock('~/server/events/event-shop-item', async (importOriginal) => ({
  ...(await importOriginal<typeof EventShopItem>()),
  assertEventShopItemPurchasable: mocks.assertEventPurchasable,
  getEventBuyerTeam: mocks.getEventBuyerTeam,
}));

import { purchaseCosmeticShopItem } from '../cosmetic-shop.service';
import {
  getBoxPoolForUser,
  getMysteryBoxBlockedRegions,
  isMysteryBoxBlockedIn,
  MYSTERY_BOX_BLOCKED_REGIONS_KEY,
} from '../mystery-box.service';
import { ITEM_HOLDER_BUSY_MESSAGE, ITEM_HOLDER_LOCK_CLASS } from '../item-holder-lock';
import { modelQueryError, rawQueryError } from '~/test-utils/prismaLockTimeout';
import { PURCHASE_STATE_UNKNOWN_MESSAGE } from '../shop-purchase-charge';
import { PURCHASE_ALREADY_COMPLETED_MESSAGE } from '~/shared/constants/cosmetic-shop.constants';
import { dbMock } from '~/__tests__/mocks/db.mock';
import {
  installShopPurchaseClaimFake,
  type shopPurchaseClaimFake,
} from '~/test-utils/shopPurchaseClaimFake';

const BUYER_ID = 1;
const SELLER_ID = 10;
const SHOP_ITEM_ID = 42;
// Another listing selling the same box (a re-priced or event-page copy).
const SECOND_LISTING_ID = 43;
const BOX_ID = 9;
const PRICE = 500;
const VERSION = 3;
const KEY_A = '11111111-1111-4111-8111-111111111111';
const KEY_B = '22222222-2222-4222-8222-222222222222';
const txId = (key: string) => `item-purchase-v1-${BUYER_ID}-${SHOP_ITEM_ID}-${key}`;

const listing = {
  id: SHOP_ITEM_ID,
  status: 'Published',
  // Box listings are unlisted by design.
  listed: false,
  cosmeticId: null,
  itemDefinitionId: BOX_ID,
  availableQuantity: null,
  availableFrom: null,
  availableTo: null,
  unitAmount: PRICE,
  title: 'Birthday box',
  meta: {},
  addedById: 999,
  cosmetic: null,
  _count: { purchases: 0 },
};
const boxRow = {
  id: BOX_ID,
  type: 'box',
  status: 'published',
  version: VERSION,
  params: {},
  sellerId: null as number | null,
};

type Content = {
  id: number;
  boxDefinitionId: number;
  tierId: number;
  rewardDefinitionId: number;
  enabled: boolean;
  reward: { type: string; cosmeticId: number | null; cosmetic: { data: unknown } | null };
};
const hat = (id: number, data: unknown = {}, overrides: Partial<Content> = {}): Content => ({
  id,
  boxDefinitionId: BOX_ID,
  tierId: 1,
  rewardDefinitionId: 100 + id,
  enabled: true,
  reward: { type: 'cosmetic', cosmeticId: 1000 + id, cosmetic: { data } },
  ...overrides,
});

type ItemRow = {
  id: bigint;
  itemDefinitionId: number;
  holderId: number;
  sourceKey: string;
  quantity: number;
};

let world: {
  contents: Content[];
  owned: { userId: number; cosmeticId: number }[];
  /** BoxOpening rows: what each user has drawn from a box. */
  drawn: { userId: number; boxDefinitionId: number; rewardDefinitionId: number }[];
  items: ItemRow[];
  purchases: Record<string, unknown>[];
  /** `meta` of the box's listings, by id; absent is `{}`. */
  listingMeta: Record<number, unknown>;
  log: string[];
};
let claims: ReturnType<typeof shopPurchaseClaimFake>;
let lockTail: Promise<void>;

// One holder lock, as Postgres would hold it: a second taker waits until the first transaction ends.
const acquireLock = () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const prev = lockTail;
  lockTail = prev.then(() => held);
  return prev.then(() => release);
};

const p2002 = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
  });

const lockTimeout = () => rawQueryError('55P03');

type ContentWhere = {
  boxDefinitionId: number;
  enabled: boolean;
  reward?: { type: { not?: string; equals?: string } | string };
};
type ContentSelect = {
  id?: boolean;
  tierId?: boolean;
  rewardDefinitionId?: boolean;
  reward?: {
    select: {
      type?: boolean;
      cosmeticId?: boolean;
      cosmetic?: { select: { data?: boolean } };
    };
  };
};
const matchesContent = (where: ContentWhere) => (c: Content) => {
  if (c.boxDefinitionId !== where.boxDefinitionId || c.enabled !== where.enabled) return false;
  const type = where.reward?.type;
  if (type === undefined) return true;
  if (typeof type === 'string') return c.reward.type === type;
  if (type.not !== undefined) return c.reward.type !== type.not;
  return c.reward.type === type.equals;
};

const makeTx = (onLock: () => Promise<void>) => ({
  $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (strings.join('?').includes('pg_advisory_xact_lock')) {
      world.log.push(`lock:${values.join(',')}`);
      await onLock();
    }
    return 1;
  },
  boxContent: {
    // Projects `select` the way Prisma does, so a field the service forgets to select is missing here
    // too rather than handed over whole.
    findMany: async ({ where, select }: { where: ContentWhere; select: ContentSelect }) => {
      world.log.push('read:contents');
      const reward = select.reward?.select;
      return world.contents.filter(matchesContent(where)).map((c) => ({
        ...(select.id ? { id: c.id } : {}),
        ...(select.tierId ? { tierId: c.tierId } : {}),
        ...(select.rewardDefinitionId ? { rewardDefinitionId: c.rewardDefinitionId } : {}),
        ...(reward
          ? {
              reward: {
                ...(reward.type ? { type: c.reward.type } : {}),
                ...(reward.cosmeticId ? { cosmeticId: c.reward.cosmeticId } : {}),
                ...(reward.cosmetic?.select?.data
                  ? { cosmetic: c.reward.cosmetic && { data: c.reward.cosmetic.data } }
                  : {}),
              },
            }
          : {}),
      }));
    },
    count: async ({ where }: { where: ContentWhere }) =>
      world.contents.filter(matchesContent(where)).length,
  },
  userCosmetic: {
    findMany: async ({ where }: { where: { userId: number; cosmeticId: { in: number[] } } }) =>
      world.owned.filter(
        (o) => o.userId === where.userId && where.cosmeticId.in.includes(o.cosmeticId)
      ),
  },
  boxOpening: {
    findMany: async ({ where }: { where: { userId: number; boxDefinitionId: number } }) =>
      world.drawn.filter(
        (d) => d.userId === where.userId && d.boxDefinitionId === where.boxDefinitionId
      ),
  },
  item: {
    aggregate: async ({ where }: { where: { holderId: number; itemDefinitionId: number } }) => {
      world.log.push('read:held');
      const rows = world.items.filter(
        (i) => i.holderId === where.holderId && i.itemDefinitionId === where.itemDefinitionId
      );
      return { _sum: { quantity: rows.length ? rows.reduce((s, i) => s + i.quantity, 0) : null } };
    },
    count: async ({
      where,
    }: {
      where: { holderId: number; itemDefinitionId: number; sourceKey: { endsWith: string } };
    }) =>
      world.items.filter(
        (i) =>
          i.holderId === where.holderId &&
          i.itemDefinitionId === where.itemDefinitionId &&
          i.sourceKey.endsWith(where.sourceKey.endsWith)
      ).length,
    create: async ({ data }: { data: Omit<ItemRow, 'id' | 'quantity'> }) => {
      if (world.items.some((i) => i.sourceKey === data.sourceKey)) throw p2002();
      const row = { ...data, id: BigInt(world.items.length + 1), quantity: 1 };
      world.items.push(row);
      world.log.push('grant:item');
      return row;
    },
  },
  cosmeticShopItem: {
    findMany: async ({ where }: { where: { itemDefinitionId?: number } }) =>
      where.itemDefinitionId === BOX_ID
        ? [SHOP_ITEM_ID, SECOND_LISTING_ID].map((id) => ({ id, meta: world.listingMeta[id] ?? {} }))
        : [],
  },
  cosmeticShopPurchaseClaim: {
    ...claims.txDelegate,
    findUnique: async (args: Parameters<typeof claims.txDelegate.findUnique>[0]) => {
      world.log.push('claim:read');
      return claims.txDelegate.findUnique(args);
    },
    create: async (args: Parameters<typeof claims.txDelegate.create>[0]) => {
      world.log.push('claim:create');
      return claims.txDelegate.create(args);
    },
    updateMany: async (args: Parameters<typeof claims.txDelegate.updateMany>[0]) => {
      world.log.push(`claim:${args.data.status ?? 'update'}`);
      const result = await claims.txDelegate.updateMany(args);
      // The shared fake applies status and attempts only; carry the activity stamp too.
      const stamp = (args.data as { updatedAt?: Date }).updatedAt;
      const row = claims.rows.get(args.where.transactionId);
      if (result.count && stamp && row) Object.assign(row, { updatedAt: stamp });
      return result;
    },
    count: async ({
      where,
    }: {
      where:
        | {
            userId: number;
            status: string;
            shopItemId: { in: number[] };
            transactionId: { not: string };
            updatedAt: { gte: Date };
          }
        | {
            status: { in: string[] };
            createdAt: { gte: Date };
            transactionId: { startsWith: string; not?: string };
          };
    }) => {
      if ('createdAt' in where) {
        world.log.push('read:daily-blue');
        return [...claims.rows.values()].filter(
          (c) =>
            where.status.in.includes(c.status) &&
            c.transactionId.startsWith(where.transactionId.startsWith) &&
            c.transactionId !== where.transactionId.not &&
            // The fake stamps no createdAt on create; an unstamped claim was made just now.
            ((c as { createdAt?: Date }).createdAt ?? new Date()) >= where.createdAt.gte
        ).length;
      }
      world.log.push('read:pending');
      return [...claims.rows.values()].filter(
        (c) =>
          c.userId === where.userId &&
          c.status === where.status &&
          where.shopItemId.in.includes(c.shopItemId) &&
          c.transactionId !== where.transactionId.not &&
          // The fake stamps no updatedAt on create; an unstamped claim was made just now.
          ((c as { updatedAt?: Date }).updatedAt ?? new Date()) >= where.updatedAt.gte
      ).length;
    },
  },
  userCosmeticShopPurchases: {
    create: async ({ data }: { data: Record<string, unknown> }) => {
      world.purchases.push(data);
      return data;
    },
  },
});

const legs = () => ({
  transactionIds: [{ transactionId: 'tx-0', accountType: 'yellow', amount: PRICE }],
  totalAmount: PRICE,
  transactionCount: 1,
});

const buy = ({
  idempotencyKey = KEY_A,
  expectedVersion = VERSION,
  expectedUnitAmount = PRICE,
  payWith,
  mysteryBoxEnabled = true,
  mysteryBoxesHidden,
  creatorMysteryPacksEnabled = true,
  countryCode = 'US',
  isModerator,
}: {
  /** null: no key sent. */
  idempotencyKey?: string | null;
  expectedVersion?: number;
  /** null: no confirmed price sent. */
  expectedUnitAmount?: number | null;
  isModerator?: boolean;
  payWith?: 'default' | 'blue-first' | 'blue';
  mysteryBoxEnabled?: boolean;
  /** The buyer turned "Show Mystery Boxes" off. */
  mysteryBoxesHidden?: boolean;
  creatorMysteryPacksEnabled?: boolean;
  countryCode?: string | null;
} = {}) =>
  purchaseCosmeticShopItem({
    userId: BUYER_ID,
    shopItemId: SHOP_ITEM_ID,
    isModerator,
    idempotencyKey: idempotencyKey ?? undefined,
    expectedUnitAmount: expectedUnitAmount ?? undefined,
    expectedVersion,
    payWith,
    buzzType: 'yellow',
    packsEnabled: true,
    mysteryBoxEnabled,
    mysteryBoxesHidden,
    creatorMysteryPacksEnabled,
    countryCode,
  });

const nothingClaimedOrCharged = () => {
  expect(claims.rows.size).toBe(0);
  expect(mocks.createMultiTx).not.toHaveBeenCalled();
  expect(world.items).toHaveLength(0);
};

beforeEach(() => {
  Object.values(mocks).forEach((m) => m.mockReset());
  world = {
    contents: [hat(1), hat(2)],
    owned: [],
    drawn: [],
    items: [],
    purchases: [],
    listingMeta: {},
    log: [],
  };
  lockTail = Promise.resolve();
  claims = installShopPurchaseClaimFake();

  dbMock.dbRead.cosmeticShopItem.findUnique.mockReset();
  dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue(listing);
  dbMock.dbWrite.itemDefinition.findUnique.mockReset();
  dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue(boxRow);
  dbMock.dbRead.keyValue.findUnique.mockReset();
  dbMock.dbRead.keyValue.findUnique.mockResolvedValue(null);
  dbMock.dbWrite.item.findFirst.mockReset();
  dbMock.dbWrite.item.findFirst.mockImplementation(
    async ({ where }: { where: { sourceKey: string; holderId: number } }) =>
      world.items.find((i) => i.sourceKey === where.sourceKey && i.holderId === where.holderId) ??
      null
  );
  dbMock.dbWrite.item.findMany.mockReset();
  dbMock.dbWrite.item.findMany.mockImplementation(
    async ({ where }: { where: { sourceKey: { startsWith: string }; holderId: number } }) =>
      world.items
        .filter((i) => i.sourceKey.startsWith(where.sourceKey.startsWith))
        .filter((i) => i.holderId === where.holderId)
        .sort((a, b) => a.sourceKey.localeCompare(b.sourceKey))
  );
  dbMock.dbWrite.$transaction.mockReset();
  // No claim rollback here: the fake's journal is one per fake, and the concurrent tests run two
  // transactions at once. The grant-failure test installs its own transaction with rollback.
  dbMock.dbWrite.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
    let release: (() => void) | undefined;
    const tx = makeTx(async () => {
      release = await acquireLock();
    });
    try {
      return await fn(tx);
    } finally {
      world.log.push('end');
      release?.();
    }
  });

  mocks.createMultiTx.mockResolvedValue(legs());
  mocks.refundMultiTx.mockResolvedValue({ totalRefunded: PRICE });
  mocks.listMultiTx.mockResolvedValue([]);
  mocks.createTx.mockResolvedValue({ transactionId: 'payout-tx' });
  mocks.blockedPairIds.mockResolvedValue([]);
  dbMock.dbWrite.$executeRaw.mockReset();
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1);
  dbMock.dbWrite.$queryRaw.mockReset();
  // creatorIsRestricted's read: an active seller.
  dbMock.dbWrite.$queryRaw.mockResolvedValue([{ muted: false, bannedAt: null, deletedAt: null }]);
  mocks.assertEventPurchasable.mockResolvedValue(undefined);
  mocks.getEventBuyerTeam.mockResolvedValue(undefined);
});

describe('buying a pack of boxes', () => {
  const PACK_PRICE = 1350;
  const GUARANTEED_TIER = 2;
  const PACK_META = { pack: { size: 3, guaranteedTierIds: [GUARANTEED_TIER] } };
  const packTxId = (key: string) => `item-purchase-v1-${BUYER_ID}-${SECOND_LISTING_ID}-${key}`;
  const packListing = {
    ...listing,
    id: SECOND_LISTING_ID,
    unitAmount: PACK_PRICE,
    title: 'Birthday 3-pack',
    meta: PACK_META,
  };
  const buyPack = ({ idempotencyKey = KEY_A }: { idempotencyKey?: string } = {}) =>
    purchaseCosmeticShopItem({
      userId: BUYER_ID,
      shopItemId: SECOND_LISTING_ID,
      idempotencyKey,
      expectedUnitAmount: PACK_PRICE,
      expectedVersion: VERSION,
      buzzType: 'yellow',
      packsEnabled: true,
      mysteryBoxEnabled: true,
      countryCode: 'US',
    });
  const rare = (id: number) => hat(id, {}, { tierId: GUARANTEED_TIER });

  beforeEach(() => {
    dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue(packListing);
    world.listingMeta[SECOND_LISTING_ID] = PACK_META;
    world.contents = [hat(1), hat(2), hat(3), rare(4)];
    mocks.createMultiTx.mockResolvedValue({
      ...legs(),
      transactionIds: [{ transactionId: 'tx-0', accountType: 'yellow', amount: PACK_PRICE }],
      totalAmount: PACK_PRICE,
    });
  });

  it('grants every box of the pack under one charge and one purchase row, the guaranteed box first', async () => {
    const result = await buyPack();

    expect(world.items.map((i) => i.sourceKey)).toEqual([
      `${packTxId(KEY_A)}#pack-01`,
      `${packTxId(KEY_A)}#pack-02`,
      `${packTxId(KEY_A)}#pack-03`,
    ]);
    expect(result).toEqual({
      kind: 'box',
      boxItemId: '1',
      boxItemIds: ['1', '2', '3'],
      boxDefinitionId: BOX_ID,
    });
    expect(mocks.createMultiTx).toHaveBeenCalledTimes(1);
    expect(mocks.createMultiTx.mock.calls[0][0]).toMatchObject({
      amount: PACK_PRICE,
      externalTransactionIdPrefix: packTxId(KEY_A),
    });
    expect(world.purchases).toEqual([
      expect.objectContaining({
        buzzTransactionId: packTxId(KEY_A),
        unitAmount: PACK_PRICE,
        meta: PACK_META,
      }),
    ]);
  });

  it('answers a replay with the boxes still held, charging once', async () => {
    const first = await buyPack();
    world.items.shift();
    const second = await buyPack();
    expect(second).toEqual({ ...first, boxItemId: '2', boxItemIds: ['2', '3'] });
    expect(mocks.createMultiTx).toHaveBeenCalledTimes(1);
  });

  it('sells a pack that exactly fits what is left beyond the boxes already held', async () => {
    world.contents = [hat(1), hat(2), hat(3), rare(4)];
    world.items.push({
      id: BigInt(90),
      itemDefinitionId: BOX_ID,
      holderId: BUYER_ID,
      sourceKey: 'earlier',
      quantity: 1,
    });
    await buyPack();
    expect(world.items).toHaveLength(4);
  });

  it('a pending pack holds the last guaranteed hat against another pack', async () => {
    world.contents = [hat(1), hat(2), hat(3), hat(5), hat(6), hat(7), rare(4)];
    claims.rows.set(packTxId(KEY_B), {
      transactionId: packTxId(KEY_B),
      userId: BUYER_ID,
      shopItemId: SECOND_LISTING_ID,
      amount: PACK_PRICE,
      attempts: 1,
      status: 'pending',
    });
    await expect(buyPack()).rejects.toThrow('guaranteed pull');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  it('refuses when fewer than a pack are left beyond the boxes already held', async () => {
    world.contents = [hat(1), hat(2), rare(4)];
    world.items.push({
      id: BigInt(90),
      itemDefinitionId: BOX_ID,
      holderId: BUYER_ID,
      sourceKey: 'earlier',
      quantity: 1,
    });
    await expect(buyPack()).rejects.toThrow('fewer than 3 things left');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
    expect(world.items).toHaveLength(1);
  });

  it('refuses when nothing is left in the guaranteed tiers', async () => {
    world.contents = [hat(1), hat(2), hat(3), hat(5)];
    await expect(buyPack()).rejects.toThrow('guaranteed pull');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  it("an unopened pack's guaranteed box holds the last guaranteed hat against a second pack", async () => {
    world.contents = [hat(1), hat(2), hat(3), hat(5), hat(6), hat(7), rare(4)];
    await buyPack();
    await expect(buyPack({ idempotencyKey: KEY_B })).rejects.toThrow('guaranteed pull');
    expect(mocks.createMultiTx).toHaveBeenCalledTimes(1);
  });

  it('a pending pack purchase reserves its whole size against a single box', async () => {
    world.contents = [hat(1), hat(2), hat(3)];
    claims.rows.set(packTxId(KEY_B), {
      transactionId: packTxId(KEY_B),
      userId: BUYER_ID,
      shopItemId: SECOND_LISTING_ID,
      amount: PACK_PRICE,
      attempts: 1,
      status: 'pending',
    });
    dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue(listing);
    await expect(buy()).rejects.toThrow('unopened boxes already cover');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  it('refuses a listing whose pack terms do not parse, before any claim or charge', async () => {
    dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue({
      ...packListing,
      meta: { pack: { size: 3 } },
    });
    await expect(buyPack()).rejects.toThrow('not available');
    nothingClaimedOrCharged();
  });

  // The event's prices: a single box is 500, the 10-pack 4,500. The charge is whatever the listing row
  // holds, so these literals fail when a definition changes, and when the charge stops following it.
  describe('at the Tree Farm prices', () => {
    const TREE_FARM_PACK = 4500;
    const tenPack = {
      ...packListing,
      unitAmount: TREE_FARM_PACK,
      title: 'Tree Farm 10-pack',
      meta: { pack: { size: 10, guaranteedTierIds: [GUARANTEED_TIER] } },
    };
    const charged = () => mocks.createMultiTx.mock.calls.map(([arg]) => arg.amount);

    it('charges the 10-pack its listing price of 4,500, once', async () => {
      dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue(tenPack);
      world.listingMeta[SECOND_LISTING_ID] = tenPack.meta;
      world.contents = [...Array.from({ length: 10 }, (_, i) => hat(i + 1)), rare(11)];
      await purchaseCosmeticShopItem({
        userId: BUYER_ID,
        shopItemId: SECOND_LISTING_ID,
        idempotencyKey: KEY_A,
        expectedUnitAmount: TREE_FARM_PACK,
        expectedVersion: VERSION,
        buzzType: 'yellow',
        packsEnabled: true,
        mysteryBoxEnabled: true,
        countryCode: 'US',
      });
      expect(charged()).toEqual([4500]);
    });

    it('charges a single box its listing price of 500, once', async () => {
      dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue(listing);
      await purchaseCosmeticShopItem({
        userId: BUYER_ID,
        shopItemId: SHOP_ITEM_ID,
        idempotencyKey: KEY_A,
        expectedUnitAmount: PRICE,
        expectedVersion: VERSION,
        buzzType: 'yellow',
        packsEnabled: true,
        mysteryBoxEnabled: true,
        countryCode: 'US',
      });
      expect(charged()).toEqual([500]);
    });
  });
});

describe('buying a mystery box', () => {
  it('grants one held box keyed on the claim, with a purchase row naming no cosmetic', async () => {
    const result = await buy();

    expect(result).toEqual({
      kind: 'box',
      boxItemId: '1',
      boxItemIds: ['1'],
      boxDefinitionId: BOX_ID,
    });
    expect(world.items).toEqual([
      expect.objectContaining({
        itemDefinitionId: BOX_ID,
        holderId: BUYER_ID,
        sourceKey: txId(KEY_A),
      }),
    ]);
    expect(world.purchases).toEqual([
      expect.objectContaining({
        cosmeticId: null,
        shopItemId: SHOP_ITEM_ID,
        buzzTransactionId: txId(KEY_A),
        unitAmount: PRICE,
      }),
    ]);
    expect(mocks.createMultiTx).toHaveBeenCalledTimes(1);
    expect(mocks.createMultiTx.mock.calls[0][0]).toMatchObject({
      fromAccountTypes: ['yellow'],
      amount: PRICE,
      externalTransactionIdPrefix: txId(KEY_A),
    });
    expect(claims.rows.get(txId(KEY_A))?.status).toBe('paid');
  });

  it('branches on itemDefinitionId before the pack branch', async () => {
    await buy();
    expect(mocks.purchaseCosmeticPack).not.toHaveBeenCalled();
    expect(world.items).toHaveLength(1);
  });

  it('still sends a listing with no cosmetic and no item definition to the pack branch (control)', async () => {
    dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue({
      ...listing,
      itemDefinitionId: null,
      listed: true,
    });
    mocks.purchaseCosmeticPack.mockResolvedValue({ pack: true });

    await buy();

    expect(mocks.purchaseCosmeticPack).toHaveBeenCalledTimes(1);
    expect(world.items).toHaveLength(0);
  });

  it('takes the holder lock before reading what is left, and before marking the claim paid', async () => {
    await buy();

    const lock = `lock:${ITEM_HOLDER_LOCK_CLASS},${BUYER_ID}`;
    expect(world.log).toEqual([
      lock,
      // The same-key claim is read under the lock, where nothing else can create one.
      'claim:read',
      'read:contents',
      'read:held',
      'read:pending',
      // Written and committed before the lock is released, so a waiting purchase counts it.
      'claim:create',
      'end',
      lock,
      'claim:paid',
      'grant:item',
      'end',
    ]);
  });

  // On a second pooled connection, a claim written while same-user waiters hold the rest of the
  // pool waits for a connection that only the lock holder can free.
  it('writes the claim on the lock-holding transaction, not a second connection', async () => {
    await buy();
    expect(dbMock.dbWrite.cosmeticShopPurchaseClaim.create).not.toHaveBeenCalled();
    expect(claims.rows.get(txId(KEY_A))?.status).toBe('paid');
  });

  it('answers a replay of a completed purchase with the same box, charging once', async () => {
    const first = await buy();
    const second = await buy();

    expect(second).toEqual(first);
    expect(mocks.createMultiTx).toHaveBeenCalledTimes(1);
    expect(world.items).toHaveLength(1);
  });

  describe('refuses before any claim or charge', () => {
    const refused = async (p: Promise<unknown>, message: string | RegExp) => {
      await expect(p).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(p).rejects.toThrow(message);
      nothingClaimedOrCharged();
    };

    it('while the flag is off', () => refused(buy({ mysteryBoxEnabled: false }), 'not available'));

    it('from a buyer who turned Mystery Boxes off, saying so', () =>
      refused(
        buy({ mysteryBoxesHidden: true }),
        "You've turned off Mystery Boxes in your settings"
      ));

    it('a listing that is not published', async () => {
      dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue({ ...listing, status: 'Draft' });
      await refused(buy(), 'not available');
    });

    it('a box definition that is not published', async () => {
      dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue({ ...boxRow, status: 'draft' });
      await refused(buy(), 'not available');
    });

    it("a creator's mystery pack while its flag is off", async () => {
      dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue({
        ...boxRow,
        sellerId: SELLER_ID,
      });
      await refused(buy({ creatorMysteryPacksEnabled: false }), 'not available');
    });

    it("the creator's own mystery pack, saying so", async () => {
      dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue({ ...boxRow, sellerId: BUYER_ID });
      await refused(buy(), "You can't buy your own mystery pack");
    });

    it("a creator's mystery pack whose creator blocked the buyer", async () => {
      dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue({
        ...boxRow,
        sellerId: SELLER_ID,
      });
      mocks.blockedPairIds.mockResolvedValue([SELLER_ID]);
      await refused(buy(), 'not available');
    });

    it('an item definition that is not a box', async () => {
      dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue({ ...boxRow, type: 'cosmetic' });
      await refused(buy(), 'not available');
    });

    it('a buyer in a blocked country', async () => {
      dbMock.dbRead.keyValue.findUnique.mockResolvedValue({ value: ['be', 'NL'] });
      await refused(buy({ countryCode: 'BE' }), 'not available in your region');
    });

    it('Blue Buzz', () => refused(buy({ payWith: 'blue-first' }), 'Blue Buzz'));

    it('a box version the buyer was not shown', () =>
      refused(buy({ expectedVersion: VERSION - 1 }), 'contents changed'));

    it('no box version at all', async () => {
      await refused(
        purchaseCosmeticShopItem({
          userId: BUYER_ID,
          shopItemId: SHOP_ITEM_ID,
          idempotencyKey: KEY_A,
          expectedUnitAmount: PRICE,
          buzzType: 'yellow',
          mysteryBoxEnabled: true,
          countryCode: 'US',
        }),
        'contents changed'
      );
    });

    it('a changed price', () => refused(buy({ expectedUnitAmount: PRICE - 1 }), 'price changed'));

    it('a box holding anything but cosmetics', async () => {
      world.contents.push(
        hat(3, {}, { reward: { type: 'box', cosmeticId: null, cosmetic: null } })
      );
      await refused(buy(), 'not available');
    });

    it('a box the buyer owns everything in', async () => {
      world.owned = [
        { userId: BUYER_ID, cosmeticId: 1001 },
        { userId: BUYER_ID, cosmeticId: 1002 },
      ];
      await refused(buy(), "You've collected everything in this box");
    });

    it('a box whose remaining contents the buyer already holds unopened boxes for', async () => {
      world.owned = [{ userId: BUYER_ID, cosmeticId: 1001 }];
      world.items.push({
        id: 1n,
        itemDefinitionId: BOX_ID,
        holderId: BUYER_ID,
        sourceKey: 'earlier',
        quantity: 1,
      });
      await expect(buy()).rejects.toThrow('unopened boxes already cover');
      expect(claims.rows.size).toBe(0);
      expect(mocks.createMultiTx).not.toHaveBeenCalled();
    });
  });

  it('sells while something is left beyond the boxes held (control for the held count)', async () => {
    world.items.push({
      id: 1n,
      itemDefinitionId: BOX_ID,
      holderId: BUYER_ID,
      sourceKey: 'earlier',
      quantity: 1,
    });
    await buy();
    expect(world.items).toHaveLength(2);
  });

  it('counts another pending purchase of this box against what is left', async () => {
    world.contents = [hat(1)];
    claims.rows.set(txId(KEY_B), {
      transactionId: txId(KEY_B),
      userId: BUYER_ID,
      shopItemId: SHOP_ITEM_ID,
      amount: PRICE,
      attempts: 1,
      status: 'pending',
    });
    await expect(buy()).rejects.toThrow('unopened boxes already cover');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  it('stops counting a pending purchase once it is old enough to be stuck', async () => {
    world.contents = [hat(1)];
    claims.rows.set(txId(KEY_B), {
      transactionId: txId(KEY_B),
      userId: BUYER_ID,
      shopItemId: SHOP_ITEM_ID,
      amount: PRICE,
      attempts: 1,
      status: 'pending',
      updatedAt: new Date(Date.now() - 60 * 60 * 1000),
    } as never);
    await buy();
    expect(world.items).toHaveLength(1);
  });

  // Idle for 20 minutes, then pressed again in one tab while another tab buys: the resumed claim is
  // being charged now, so it must still count against the last thing left.
  it('counts an old claim that is being resumed right now', async () => {
    world.contents = [hat(1)];
    claims.rows.set(txId(KEY_A), {
      transactionId: txId(KEY_A),
      userId: BUYER_ID,
      shopItemId: SHOP_ITEM_ID,
      amount: PRICE,
      attempts: 1,
      status: 'pending',
      updatedAt: new Date(Date.now() - 20 * 60 * 1000),
    } as never);
    let second: Promise<unknown> | undefined;
    mocks.createMultiTx.mockImplementationOnce(async () => {
      second = buy({ idempotencyKey: KEY_B });
      await second.catch(() => undefined);
      return legs();
    });
    await buy({ idempotencyKey: KEY_A });
    await expect(second).rejects.toThrow('unopened boxes already cover');
    expect(world.items).toHaveLength(1);
  });

  // The second request read no claim and no held box before the first claimed, then reached the
  // lock after the first's box existed. It must be answered from the first's claim, not refused
  // because that box now covers the last thing left.
  it('answers a same-key double submit on the last thing left from the first claim', async () => {
    world.contents = [hat(1)];
    await buy();
    dbMock.dbWrite.item.findFirst.mockResolvedValueOnce(null);
    dbMock.dbWrite.cosmeticShopPurchaseClaim.findUnique.mockResolvedValueOnce(null);

    await expect(buy()).rejects.toThrow(PURCHASE_ALREADY_COMPLETED_MESSAGE);
    expect(world.items).toHaveLength(1);
    expect(mocks.createMultiTx).toHaveBeenCalledTimes(1);
    expect(mocks.refundMultiTx).not.toHaveBeenCalled();
  });

  it('sells only one of two concurrent purchases when one thing is left', async () => {
    world.contents = [hat(1)];
    const results = await Promise.allSettled([
      buy({ idempotencyKey: KEY_A }),
      buy({ idempotencyKey: KEY_B }),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(mocks.createMultiTx).toHaveBeenCalledTimes(1);
    expect(world.items).toHaveLength(1);
  });

  it('sells both of two concurrent purchases when two things are left (control)', async () => {
    const results = await Promise.allSettled([
      buy({ idempotencyKey: KEY_A }),
      buy({ idempotencyKey: KEY_B }),
    ]);

    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(world.items).toHaveLength(2);
  });

  it('counts a reward drawn from this box before as gone, even after it was taken away', async () => {
    // Hat 1 was drawn and its UserCosmetic removed since; hat 2 is owned.
    world.drawn = [{ userId: BUYER_ID, boxDefinitionId: BOX_ID, rewardDefinitionId: 101 }];
    world.owned = [{ userId: BUYER_ID, cosmeticId: 1002 }];

    await expect(buy()).rejects.toThrow("You've collected everything in this box");
    nothingClaimedOrCharged();
  });

  it('draws the availability from the buyer’s team in an event box', async () => {
    dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue({
      ...boxRow,
      params: { event: 'birthday2026' },
    });
    mocks.getEventBuyerTeam.mockResolvedValue('red');
    world.contents = [hat(1, { team: 'blue' }), hat(2, { team: 'red' })];
    world.owned = [{ userId: BUYER_ID, cosmeticId: 1002 }];

    await expect(buy()).rejects.toThrow("You've collected everything in this box");
    expect(mocks.assertEventPurchasable).toHaveBeenCalledWith(
      expect.objectContaining({ userId: BUYER_ID, data: { event: 'birthday2026' } })
    );
    expect(mocks.getEventBuyerTeam).toHaveBeenCalledWith('birthday2026', BUYER_ID);
    expect(mocks.assertEventPurchasable).toHaveBeenCalledTimes(1);
    nothingClaimedOrCharged();
  });

  it('sells an event box from the buyer’s own team when only the other team’s are owned', async () => {
    dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue({
      ...boxRow,
      params: { event: 'birthday2026' },
    });
    mocks.getEventBuyerTeam.mockResolvedValue('red');
    world.contents = [hat(1, { team: 'blue' }), hat(2, { team: 'red' })];

    await buy();

    expect(world.items).toHaveLength(1);
    expect(mocks.assertEventPurchasable).toHaveBeenCalledTimes(1);
  });

  it('refuses an event box the event gate refuses, before any claim', async () => {
    dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue({
      ...boxRow,
      params: { event: 'birthday2026' },
    });
    mocks.assertEventPurchasable.mockRejectedValue(new Error('This item is not available'));
    await expect(buy()).rejects.toThrow('This item is not available');
    nothingClaimedOrCharged();
  });

  it('refuses an event box when the buyer’s team cannot be confirmed, before any claim', async () => {
    dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue({
      ...boxRow,
      params: { event: 'birthday2026' },
    });
    mocks.getEventBuyerTeam.mockRejectedValue(new Error("We couldn't confirm your team."));
    await expect(buy()).rejects.toThrow("couldn't confirm your team");
    nothingClaimedOrCharged();
  });

  it('sells to a buyer outside the blocked countries', async () => {
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue({ value: ['BE'] });
    await buy({ countryCode: 'US' });
    expect(world.items).toHaveLength(1);
  });

  describe('refuses a listing outside its stock or sale window, before any claim', () => {
    it('out of stock', async () => {
      dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue({
        ...listing,
        availableQuantity: 3,
        _count: { purchases: 3 },
      });
      await expect(buy()).rejects.toThrow('out of stock');
      nothingClaimedOrCharged();
    });

    it('not open yet', async () => {
      dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue({
        ...listing,
        availableFrom: new Date(Date.now() + 60_000),
      });
      await expect(buy()).rejects.toThrow('not available yet');
      nothingClaimedOrCharged();
    });

    it('closed', async () => {
      dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue({
        ...listing,
        availableTo: new Date(Date.now() - 60_000),
      });
      await expect(buy()).rejects.toThrow('no longer available');
      nothingClaimedOrCharged();
    });
  });

  describe('resuming a pending claim of its own', () => {
    const seedOwnClaim = () =>
      claims.rows.set(txId(KEY_A), {
        transactionId: txId(KEY_A),
        userId: BUYER_ID,
        shopItemId: SHOP_ITEM_ID,
        amount: PRICE,
        attempts: 1,
        status: 'pending',
      });
    const duplicateLegs = () => ({
      ...legs(),
      transactionIds: legs().transactionIds.map((l) => ({ ...l, duplicate: true })),
    });

    // Not counted as a competing purchase: with one thing left, that would refuse it forever.
    it('sells on a retry whose earlier attempt claimed but charged nothing', async () => {
      world.contents = [hat(1)];
      seedOwnClaim();
      await buy();
      expect(world.items).toHaveLength(1);
      expect(claims.rows.get(txId(KEY_A))?.status).toBe('paid');
    });

    // Paid already: today's state must not strand the buyer with a charge and no box.
    it('grants a charged claim even when nothing is left for the buyer now', async () => {
      seedOwnClaim();
      mocks.listMultiTx.mockResolvedValue([{ amount: PRICE }]);
      mocks.createMultiTx.mockResolvedValue(duplicateLegs());
      world.owned = [
        { userId: BUYER_ID, cosmeticId: 1001 },
        { userId: BUYER_ID, cosmeticId: 1002 },
      ];
      await buy();
      expect(world.items).toHaveLength(1);
      expect(mocks.refundMultiTx).not.toHaveBeenCalled();
    });

    // Refusing a charged retry would leave the buyer charged with no box.
    it('grants a charged claim even after the buyer turned Mystery Boxes off', async () => {
      seedOwnClaim();
      mocks.listMultiTx.mockResolvedValue([{ amount: PRICE }]);
      mocks.createMultiTx.mockResolvedValue(duplicateLegs());
      await buy({ mysteryBoxesHidden: true });
      expect(world.items).toHaveLength(1);
      expect(claims.rows.get(txId(KEY_A))?.status).toBe('paid');
    });

    it('grants a charged claim after the listing sold out and changed price', async () => {
      seedOwnClaim();
      mocks.listMultiTx.mockResolvedValue([{ amount: PRICE }]);
      mocks.createMultiTx.mockResolvedValue(duplicateLegs());
      dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue({
        ...listing,
        unitAmount: PRICE + 100,
        availableQuantity: 1,
        _count: { purchases: 1 },
      });
      await buy();
      expect(world.items).toHaveLength(1);
      expect(mocks.createMultiTx.mock.calls[0][0].amount).toBe(PRICE);
      // Recorded at what was charged, which payouts and refunds read.
      expect(world.purchases[0].unitAmount).toBe(PRICE);
    });
  });

  // A request with the same key recorded it first and owns the charge's prefix.
  it('answers a grant that loses to a same-key request as state unknown, without refunding', async () => {
    world.items.push({
      id: 7n,
      itemDefinitionId: BOX_ID,
      holderId: 2,
      sourceKey: txId(KEY_A),
      quantity: 1,
    });
    await expect(buy()).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: PURCHASE_STATE_UNKNOWN_MESSAGE,
    });
    expect(mocks.refundMultiTx).not.toHaveBeenCalled();
  });

  it('refunds when the box grant itself fails', async () => {
    const tx = makeTx(async () => undefined);
    dbMock.dbWrite.$transaction.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) =>
      claims.rollbackOnThrow(() =>
        fn({
          ...tx,
          item: {
            ...tx.item,
            create: async () => {
              throw new Error('db down');
            },
          },
        })
      )
    );
    await expect(buy()).rejects.toThrow('Failed to purchase box');
    expect(mocks.refundMultiTx).toHaveBeenCalledTimes(1);
    expect(claims.rows.get(txId(KEY_A))?.status).toBe('refunded');
  });

  it('answers a holder lock that times out before the charge as busy, charging nothing', async () => {
    const tx = makeTx(async () => {
      throw lockTimeout();
    });
    dbMock.dbWrite.$transaction.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) =>
      claims.rollbackOnThrow(() => fn(tx))
    );
    await expect(buy()).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: ITEM_HOLDER_BUSY_MESSAGE,
    });
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  it.each([
    [
      'times out answers busy',
      '55P03',
      { code: 'TOO_MANY_REQUESTS', message: ITEM_HOLDER_BUSY_MESSAGE },
    ],
    [
      'fails with another Postgres code is not answered as busy',
      '40P01',
      { name: 'PrismaClientUnknownRequestError' },
    ],
  ])('a model query in the claim that %s, charging nothing', async (_label, code, expected) => {
    const tx = makeTx(async () => undefined);
    dbMock.dbWrite.$transaction.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) =>
      claims.rollbackOnThrow(() =>
        fn({
          ...tx,
          cosmeticShopItem: {
            findMany: async () => {
              throw modelQueryError(code);
            },
          },
        })
      )
    );
    await expect(buy()).rejects.toMatchObject(expected);
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  describe('pending purchases across every listing of the box', () => {
    const seedPending = (shopItemId: number) =>
      claims.rows.set(txId(KEY_B), {
        transactionId: txId(KEY_B),
        userId: BUYER_ID,
        shopItemId,
        amount: PRICE,
        attempts: 1,
        status: 'pending',
      });

    it('counts one made through a second listing of the same box', async () => {
      world.contents = [hat(1)];
      seedPending(SECOND_LISTING_ID);
      await expect(buy()).rejects.toThrow('unopened boxes already cover');
      expect(mocks.createMultiTx).not.toHaveBeenCalled();
    });

    it('does not count one on a listing of another box (control)', async () => {
      world.contents = [hat(1)];
      seedPending(99);
      await buy();
      expect(world.items).toHaveLength(1);
    });
  });

  describe('the event gate for an event box', () => {
    beforeEach(() => {
      dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue({
        ...boxRow,
        params: { event: 'birthday2026' },
      });
    });

    it('is asked as a new purchase, with the buyer moderator status', async () => {
      await buy({ isModerator: true });
      expect(mocks.assertEventPurchasable).toHaveBeenCalledWith(
        expect.objectContaining({ isModerator: true, resumingClaim: false })
      );
    });

    // The event may have ended since the claim was charged; its window was checked then.
    it('is asked as a resumed claim when the claim was charged', async () => {
      mocks.assertEventPurchasable.mockImplementation(
        async ({ resumingClaim }: { resumingClaim?: boolean }) => {
          if (!resumingClaim) throw new Error('This item is not available');
        }
      );
      claims.rows.set(txId(KEY_A), {
        transactionId: txId(KEY_A),
        userId: BUYER_ID,
        shopItemId: SHOP_ITEM_ID,
        amount: PRICE,
        attempts: 1,
        status: 'pending',
      });
      mocks.listMultiTx.mockResolvedValue([{ amount: PRICE }]);
      mocks.createMultiTx.mockResolvedValue({
        ...legs(),
        transactionIds: legs().transactionIds.map((l) => ({ ...l, duplicate: true })),
      });
      await buy();
      expect(world.items).toHaveLength(1);
    });
  });

  describe('the price a claim was made at', () => {
    const seedOwnClaim = (amount: number) =>
      claims.rows.set(txId(KEY_A), {
        transactionId: txId(KEY_A),
        userId: BUYER_ID,
        shopItemId: SHOP_ITEM_ID,
        amount,
        attempts: 1,
        status: 'pending',
      });

    it('refuses an uncharged claim at an old price, with no price confirmed, as state unknown', async () => {
      seedOwnClaim(PRICE - 100);
      await expect(buy({ expectedUnitAmount: null })).rejects.toMatchObject({
        message: PURCHASE_STATE_UNKNOWN_MESSAGE,
      });
      expect(mocks.createMultiTx).not.toHaveBeenCalled();
    });

    it('refuses a charged claim whose amount differs from the confirmed one as state unknown', async () => {
      seedOwnClaim(PRICE - 100);
      mocks.listMultiTx.mockResolvedValue([{ amount: PRICE - 100 }]);
      await expect(buy({ expectedUnitAmount: PRICE })).rejects.toMatchObject({
        message: PURCHASE_STATE_UNKNOWN_MESSAGE,
      });
      expect(mocks.createMultiTx).not.toHaveBeenCalled();
      expect(world.items).toHaveLength(0);
    });
  });

  // A refusal while a claim may be charged must not tell the client to drop its key.
  describe('a refusal while resuming an uncharged claim is state unknown at every check', () => {
    const cases: [string, () => void][] = [
      [
        'nothing left',
        () => {
          world.owned = [
            { userId: BUYER_ID, cosmeticId: 1001 },
            { userId: BUYER_ID, cosmeticId: 1002 },
          ];
        },
      ],
      [
        'out of stock',
        () => {
          dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue({
            ...listing,
            availableQuantity: 1,
            _count: { purchases: 1 },
          });
        },
      ],
      [
        'box version changed',
        () => {
          dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue({
            ...boxRow,
            version: VERSION + 1,
          });
        },
      ],
      [
        'team lookup failed',
        () => {
          dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue({
            ...boxRow,
            params: { event: 'birthday2026' },
          });
          mocks.getEventBuyerTeam.mockRejectedValue(new Error('We could not confirm your team.'));
        },
      ],
    ];
    for (const [name, arrange] of cases)
      it(name, async () => {
        claims.rows.set(txId(KEY_A), {
          transactionId: txId(KEY_A),
          userId: BUYER_ID,
          shopItemId: SHOP_ITEM_ID,
          amount: PRICE,
          attempts: 1,
          status: 'pending',
        });
        arrange();
        await expect(buy()).rejects.toMatchObject({
          code: 'INTERNAL_SERVER_ERROR',
          message: PURCHASE_STATE_UNKNOWN_MESSAGE,
        });
        expect(mocks.createMultiTx).not.toHaveBeenCalled();
      });
  });

  it('answers the second of two concurrent same-key presses from the first claim', async () => {
    const results = await Promise.allSettled([buy(), buy()]);
    const reasons = results.flatMap((r) => (r.status === 'rejected' ? [String(r.reason)] : []));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(reasons).toEqual([expect.stringContaining(PURCHASE_ALREADY_COMPLETED_MESSAGE)]);
    expect(world.items).toHaveLength(1);
    expect(mocks.refundMultiTx).not.toHaveBeenCalled();
  });

  // The event may have ended since an uncharged claim was made; nothing vouches for it.
  it('asks the event gate as a new purchase when resuming an uncharged claim', async () => {
    dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue({
      ...boxRow,
      params: { event: 'birthday2026' },
    });
    mocks.assertEventPurchasable.mockImplementation(
      async ({ resumingClaim }: { resumingClaim?: boolean }) => {
        if (!resumingClaim) throw new Error('This item is not available');
      }
    );
    claims.rows.set(txId(KEY_A), {
      transactionId: txId(KEY_A),
      userId: BUYER_ID,
      shopItemId: SHOP_ITEM_ID,
      amount: PRICE,
      attempts: 1,
      status: 'pending',
    });
    await expect(buy()).rejects.toMatchObject({ message: PURCHASE_STATE_UNKNOWN_MESSAGE });
    expect(mocks.assertEventPurchasable).toHaveBeenCalledWith(
      expect.objectContaining({ resumingClaim: false })
    );
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });

  describe('without an idempotency key', () => {
    it('sells, under a fresh charge prefix', async () => {
      await buy({ idempotencyKey: null });
      expect(world.items).toHaveLength(1);
      const prefix = mocks.createMultiTx.mock.calls[0][0].externalTransactionIdPrefix as string;
      expect(prefix.startsWith(`item-purchase-v1-${BUYER_ID}-${SHOP_ITEM_ID}-`)).toBe(true);
      expect(world.items[0].sourceKey).toBe(prefix);
    });

    it('sells only one of two concurrent presses when one thing is left', async () => {
      world.contents = [hat(1)];
      const results = await Promise.allSettled([
        buy({ idempotencyKey: null }),
        buy({ idempotencyKey: null }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(mocks.createMultiTx).toHaveBeenCalledTimes(1);
      expect(world.items).toHaveLength(1);
    });

    // No key: nobody else shares this prefix, so a unique violation is this request's own failure
    // and its charge is refunded.
    it('refunds a grant that fails on a unique violation', async () => {
      const tx = makeTx(async () => undefined);
      dbMock.dbWrite.$transaction.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) =>
        claims.rollbackOnThrow(() =>
          fn({
            ...tx,
            item: {
              ...tx.item,
              create: async () => {
                throw p2002();
              },
            },
          })
        )
      );
      await expect(buy({ idempotencyKey: null })).rejects.toThrow('Failed to purchase box');
      expect(mocks.refundMultiTx).toHaveBeenCalledTimes(1);
    });
  });

  it('refunds and refuses when the grant fails', async () => {
    const tx = makeTx(async () => undefined);
    dbMock.dbWrite.$transaction.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) =>
      claims.rollbackOnThrow(() =>
        fn({
          ...tx,
          userCosmeticShopPurchases: {
            create: async () => {
              throw new Error('db down');
            },
          },
        })
      )
    );

    await expect(buy()).rejects.toThrow('Failed to purchase box');
    expect(mocks.refundMultiTx).toHaveBeenCalledWith(
      expect.objectContaining({ externalTransactionIdPrefix: txId(KEY_A) }),
      expect.anything()
    );
    expect(claims.rows.get(txId(KEY_A))?.status).toBe('refunded');
    expect(world.items).toHaveLength(0);
  });

  it('answers a refusal while resuming a pending claim as state unknown, not a 4xx', async () => {
    claims.rows.set(txId(KEY_A), {
      transactionId: txId(KEY_A),
      userId: BUYER_ID,
      shopItemId: SHOP_ITEM_ID,
      amount: PRICE,
      attempts: 1,
      status: 'pending',
    });
    mocks.listMultiTx.mockResolvedValue([{ amount: PRICE }]);

    await expect(buy({ mysteryBoxEnabled: false })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: PURCHASE_STATE_UNKNOWN_MESSAGE,
    });
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });
});

describe('getBoxPoolForUser', () => {
  const pool = (team?: string) =>
    getBoxPoolForUser(makeTx(async () => undefined) as never, {
      boxDefinitionId: BOX_ID,
      userId: BUYER_ID,
      team,
    });

  it('leaves out disabled contents, owned cosmetics and other teams’ cosmetics', async () => {
    world.contents = [
      hat(1, { team: 'red' }),
      hat(2, { team: 'blue' }),
      hat(3),
      hat(4, {}, { enabled: false }),
      hat(5, { team: 'red' }),
    ];
    world.owned = [{ userId: BUYER_ID, cosmeticId: 1005 }];

    expect((await pool('red')).map((e) => e.contentId)).toEqual([1, 3]);
  });

  it('gives a buyer with no team no team cosmetic', async () => {
    world.contents = [hat(1, { team: 'red' }), hat(2)];
    expect((await pool()).map((e) => e.contentId)).toEqual([2]);
  });
});

describe('the mystery box region block', () => {
  it('blocks nobody when the list is empty or absent', async () => {
    expect(isMysteryBoxBlockedIn('BE', await getMysteryBoxBlockedRegions())).toBe(false);
    expect(isMysteryBoxBlockedIn(null, [])).toBe(false);
  });

  it('reads the KeyValue row and matches country codes case-insensitively', async () => {
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue({ value: ['be', ' NL '] });
    const blocked = await getMysteryBoxBlockedRegions();
    expect(dbMock.dbRead.keyValue.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { key: MYSTERY_BOX_BLOCKED_REGIONS_KEY } })
    );
    expect(isMysteryBoxBlockedIn('BE', blocked)).toBe(true);
    expect(isMysteryBoxBlockedIn('nl', blocked)).toBe(true);
    expect(isMysteryBoxBlockedIn('US', blocked)).toBe(false);
  });

  it('blocks an unknown country whenever any country is blocked', () => {
    expect(isMysteryBoxBlockedIn(null, ['BE'])).toBe(true);
    // CDN placeholders, not countries.
    expect(isMysteryBoxBlockedIn('XX', ['BE'])).toBe(true);
    expect(isMysteryBoxBlockedIn('T1', ['BE'])).toBe(true);
    expect(isMysteryBoxBlockedIn('XX', [])).toBe(false);
  });

  it('refuses everywhere on a malformed list rather than nowhere', async () => {
    dbMock.dbRead.keyValue.findUnique.mockResolvedValue({ value: 'BE' });
    await expect(getMysteryBoxBlockedRegions()).rejects.toThrow('not available right now');
  });
});

describe("buying a creator's mystery pack", () => {
  const recordedMeta = () => {
    const call = dbMock.dbWrite.$executeRaw.mock.calls.find((c) =>
      (c[0] as TemplateStringsArray).join('?').includes('UserCosmeticShopPurchases')
    );
    const json = call?.slice(1).find((v) => typeof v === 'string' && v.startsWith('{'));
    return json ? JSON.parse(json as string) : undefined;
  };

  beforeEach(() => {
    dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue({ ...boxRow, sellerId: SELLER_ID });
  });

  it('pays the creator exactly their pool once the box is granted, and records it', async () => {
    await buy();

    expect(world.items).toHaveLength(1);
    expect(mocks.createTx).toHaveBeenCalledTimes(1);
    expect(mocks.createTx.mock.calls[0][0]).toMatchObject({
      fromAccountId: 0,
      toAccountId: SELLER_ID,
      toAccountType: 'yellow',
      // floor(500 * 0.7)
      amount: 350,
      externalTransactionId: `${txId(KEY_A)}:sell:${SELLER_ID}:yellow`,
    });
    expect(recordedMeta()).toEqual({
      payouts: [{ userId: SELLER_ID, amount: 350, color: 'yellow', transactionId: 'payout-tx' }],
      platformCut: 150,
    });
  });

  // A resumed claim can be charged under another domain's colour than this request's.
  it('pays in the colour the charge came from, not the request’s', async () => {
    mocks.createMultiTx.mockResolvedValue({
      ...legs(),
      transactionIds: [{ transactionId: 'tx-0', accountType: 'green', amount: PRICE }],
    });

    await buy();

    expect(mocks.createTx.mock.calls[0][0]).toMatchObject({
      toAccountType: 'green',
      externalTransactionId: `${txId(KEY_A)}:sell:${SELLER_ID}:green`,
    });
  });

  it('keeps the sale when the payout fails: the buyer is not refunded and keeps the box', async () => {
    mocks.createTx.mockRejectedValue(new Error('buzz down'));

    const result = await buy();

    expect(mocks.createTx).toHaveBeenCalled();
    expect(result).toMatchObject({ kind: 'box', boxItemIds: [expect.any(String)] });
    expect(mocks.refundMultiTx).not.toHaveBeenCalled();
    expect(recordedMeta()).toBeUndefined();
  }, 15_000);
});

describe('buying a platform mystery box', () => {
  it('pays nobody: no payout and no payout record', async () => {
    await buy();

    expect(world.items).toHaveLength(1);
    expect(mocks.createTx).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('buying the daily Blue Buzz box', () => {
  const blueTxId = (key: string) => `item-purchase-v1-blue-${BUYER_ID}-${SHOP_ITEM_ID}-${key}`;
  const blueListing = { ...listing, meta: { acceptsBlueBuzz: true } };
  const eventBox = { ...boxRow, params: { event: 'treefarm2026' } };
  const buyBlue = (key = KEY_A, opts: Parameters<typeof buy>[0] = {}) =>
    buy({ idempotencyKey: key, payWith: 'blue', ...opts });
  const blueLegs = () => ({
    ...legs(),
    transactionIds: [{ transactionId: 'tx-0', accountType: 'blue', amount: PRICE }],
  });
  const seedBlueClaim = (key: string, fields: { status: string; createdAt?: Date }) =>
    claims.rows.set(blueTxId(key), {
      transactionId: blueTxId(key),
      userId: BUYER_ID,
      shopItemId: SHOP_ITEM_ID,
      amount: PRICE,
      attempts: 1,
      ...fields,
    });
  const yesterday = () => new Date(Date.now() - 24 * 60 * 60 * 1000);

  beforeEach(() => {
    dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue(blueListing);
    dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue(eventBox);
    mocks.createMultiTx.mockResolvedValue(blueLegs());
  });

  it('charges the whole price to Blue alone, under the Blue claim prefix', async () => {
    await buyBlue();

    expect(world.items).toHaveLength(1);
    expect(mocks.createMultiTx).toHaveBeenCalledTimes(1);
    expect(mocks.createMultiTx.mock.calls[0][0]).toMatchObject({
      fromAccountTypes: ['blue'],
      amount: PRICE,
      externalTransactionIdPrefix: blueTxId(KEY_A),
    });
    expect(claims.rows.get(blueTxId(KEY_A))?.status).toBe('paid');
  });

  describe('once a UTC day', () => {
    it('refuses a second Blue box after one paid today', async () => {
      seedBlueClaim(KEY_B, { status: 'paid' });
      await expect(buyBlue()).rejects.toThrow('Come back tomorrow');
      expect(claims.rows.has(blueTxId(KEY_A))).toBe(false);
      expect(mocks.createMultiTx).not.toHaveBeenCalled();
    });

    it('refuses while another Blue box bought today is still pending', async () => {
      seedBlueClaim(KEY_B, { status: 'pending' });
      await expect(buyBlue()).rejects.toThrow('Come back tomorrow');
      expect(mocks.createMultiTx).not.toHaveBeenCalled();
    });

    // Its refund's outcome is unknown: the box may still be paid for.
    it('refuses while another Blue box bought today is being refunded', async () => {
      seedBlueClaim(KEY_B, { status: 'refunding' });
      await expect(buyBlue()).rejects.toThrow('Come back tomorrow');
      expect(mocks.createMultiTx).not.toHaveBeenCalled();
    });

    // Controls for the two above: the same claim, only from yesterday or refunded.
    it('sells after a Blue box bought yesterday', async () => {
      seedBlueClaim(KEY_B, { status: 'paid', createdAt: yesterday() });
      await buyBlue();
      expect(world.items).toHaveLength(1);
    });

    it('sells after a refunded Blue box today', async () => {
      seedBlueClaim(KEY_B, { status: 'refunded' });
      await buyBlue();
      expect(world.items).toHaveLength(1);
    });

    it('does not count a box bought with paid Buzz today', async () => {
      await buy({ idempotencyKey: KEY_B });
      mocks.createMultiTx.mockResolvedValue(blueLegs());
      await buyBlue();
      expect(world.items).toHaveLength(2);
    });

    it('sells only one of two concurrent Blue presses', async () => {
      const results = await Promise.allSettled([buyBlue(KEY_A), buyBlue(KEY_B)]);

      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      const refusal = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(String(refusal.reason)).toContain('Come back tomorrow');
      expect(mocks.createMultiTx).toHaveBeenCalledTimes(1);
      expect(world.items).toHaveLength(1);
    });

    // Control: the race above is decided by the Blue allowance, not by the box running out.
    it('sells both of a concurrent Blue press and a paid-Buzz press', async () => {
      const results = await Promise.allSettled([buyBlue(KEY_A), buy({ idempotencyKey: KEY_B })]);

      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect(world.items).toHaveLength(2);
    });

    // Paid already, so the allowance is not asked again: refusing would strand the charge.
    it('grants a retry of its own charged Blue claim', async () => {
      seedBlueClaim(KEY_A, { status: 'pending' });
      mocks.listMultiTx.mockResolvedValue([{ amount: PRICE }]);
      mocks.createMultiTx.mockResolvedValue({
        ...blueLegs(),
        transactionIds: blueLegs().transactionIds.map((l) => ({ ...l, duplicate: true })),
      });
      await buyBlue();
      expect(world.items).toHaveLength(1);
      expect(claims.rows.get(blueTxId(KEY_A))?.status).toBe('paid');
    });

    it('sells on a retry of its own uncharged Blue claim', async () => {
      seedBlueClaim(KEY_A, { status: 'pending' });
      await buyBlue();
      expect(world.items).toHaveLength(1);
    });
  });

  describe('refuses before any claim or charge', () => {
    const refused = async (p: Promise<unknown>, message: string) => {
      await expect(p).rejects.toThrow(message);
      nothingClaimedOrCharged();
    };

    it('a listing that does not opt in to Blue', () => {
      dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue(listing);
      return refused(buyBlue(), "can't be bought with Blue Buzz");
    });

    it('a pack listing, even one that opts in to Blue', () => {
      dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue({
        ...listing,
        meta: { acceptsBlueBuzz: true, pack: { size: 3, guaranteedTierIds: [2] } },
      });
      return refused(buyBlue(), "can't be bought with Blue Buzz");
    });

    it("a creator's box", () => {
      dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue({
        ...eventBox,
        sellerId: SELLER_ID,
      });
      return refused(buyBlue(), "can't be bought with Blue Buzz");
    });

    it('a box outside an event', () => {
      dbMock.dbWrite.itemDefinition.findUnique.mockResolvedValue(boxRow);
      return refused(buyBlue(), "can't be bought with Blue Buzz");
    });

    it('Blue first, split with paid Buzz', () =>
      refused(buy({ payWith: 'blue-first' }), "can't be bought with Blue Buzz"));

    it('a buyer who turned Mystery Boxes off', () =>
      refused(buyBlue(KEY_A, { mysteryBoxesHidden: true }), "You've turned off Mystery Boxes"));
  });

  it('refuses all-Blue for anything that is not a box', async () => {
    dbMock.dbRead.cosmeticShopItem.findUnique.mockResolvedValue({
      ...listing,
      itemDefinitionId: null,
      cosmeticId: 5,
      meta: { acceptsBlueBuzz: true },
      cosmetic: { type: 'Badge', createdById: null, data: {} },
    });
    await expect(buyBlue()).rejects.toThrow('does not accept Blue Buzz');
    expect(mocks.createMultiTx).not.toHaveBeenCalled();
  });
});
