import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ErrorHandling from '~/server/utils/errorHandling';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { BuzzApiError } from '@civitai/buzz';
import { PGlite } from '@electric-sql/pglite';
import { TRPCError } from '@trpc/server';
import { getHTTPStatusCodeFromError } from '@trpc/server/http';
import { NotificationCategory } from '~/server/common/enums';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

type Row = {
  transactionId: string;
  externalTransactionId: string;
  accountType: string;
  accountId: number;
  amount: number;
};

// The Buzz service records a refund as `refund-<transactionId>` and refuses a second one, so a
// double refund shows up here as a thrown error AND as a second call, not as silent success.
const ledger = vi.hoisted(() => ({
  rows: new Map<string, Row[]>(),
  refunded: new Set<string>(),
  failNext: new Set<string>(),
  // Transactions filed under their external id: top-up charges, payouts and the refund legs sent.
  byExternalId: new Map<string, { date?: string; amount: number; details?: unknown }>(),
}));
const mocks = vi.hoisted(() => ({
  refundTransaction: vi.fn(),
  createBuzzTransaction: vi.fn(),
  revokeCosmeticsFromUsers: vi.fn(),
  createNotification: vi.fn(),
}));
// Raw SQL on "UserCosmetic" (sticker top-up holdings) goes to Postgres where a test provides one.
const holdingsDb = vi.hoisted(() => ({
  raw: null as null | {
    executeRaw: (...args: unknown[]) => Promise<number>;
    queryRaw: (...args: unknown[]) => Promise<unknown[]>;
  },
}));
const touchesHoldings = (sql: unknown) =>
  Array.isArray(sql) && (sql as string[]).join('').includes('"UserCosmetic"');
const locks = vi.hoisted(() => ({ held: new Set<string>(), calls: [] as unknown[] }));

vi.mock('~/server/services/buzz.service', () => ({
  getTransactionByExternalId: async (externalId: string) =>
    ledger.byExternalId.get(externalId) ??
    (ledger.refunded.has(externalId.replace(/^refund-/, '')) ? { amount: 1 } : null),
  getMultiAccountTransactionsByPrefix: async (prefix: string) =>
    ledger.rows.get(prefix) ??
    [...ledger.rows.entries()].flatMap(([key, rows]) => (key.startsWith(prefix) ? rows : [])),
  createBuzzTransaction: mocks.createBuzzTransaction,
  refundTransaction: mocks.refundTransaction,
  refundMultiAccountTransaction: vi.fn(),
}));
vi.mock('~/server/services/cosmetic.service', () => ({
  revokeCosmeticsFromUsers: mocks.revokeCosmeticsFromUsers,
}));
vi.mock('~/server/services/notification.service', () => ({
  createNotification: mocks.createNotification,
}));
// A real mutex: a pass-through would let two runs refund side by side and hide a double refund.
vi.mock('~/server/utils/distributed-lock', () => ({
  withDistributedLock: async (options: { key: string }, operation: () => Promise<unknown>) => {
    locks.calls.push(options);
    if (locks.held.has(options.key)) return null;
    locks.held.add(options.key);
    try {
      return await operation();
    } finally {
      locks.held.delete(options.key);
    }
  },
}));
vi.mock('~/server/utils/errorHandling', async (importOriginal) => {
  const actual = await importOriginal<typeof ErrorHandling>();
  return {
    ...actual,
    withRetries: (fn: () => Promise<unknown>, retries = 3) => actual.withRetries(fn, retries, 0),
  };
});

// The moderator endpoint's request plumbing, so the handler runs against the real service.
const session = vi.hoisted(() => ({ user: {} as Record<string, unknown> }));
vi.mock('~/server/auth/bearer-token', () => ({
  getSessionFromBearerToken: vi.fn(async () => null),
}));
vi.mock('~/server/auth/get-server-auth-session', () => ({
  getServerAuthSession: vi.fn(async () => session),
}));
vi.mock('~/server/clickhouse/client', () => ({
  Tracker: class {
    retoolAudit = vi.fn();
  },
}));
vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));
vi.mock('~/server/utils/endpoint-helpers', () => ({
  handleEndpointError: (
    res: { status: (n: number) => { json: (b: unknown) => unknown } },
    e: unknown
  ) =>
    res
      .status(e instanceof TRPCError ? getHTTPStatusCodeFromError(e) : 500)
      .json({ message: (e as Error).message }),
}));
vi.mock('~/server/services/moderator-grants', () => ({
  hasModeratorGrant: async () => true,
}));

const {
  refundPurchaseForModerator,
  refundShopPurchases,
  refundWithdrawnShopItem,
  sweepWithdrawnShopRefunds,
} = await import('../creator-shop-withdrawn-refund.service');
const { default: refundPurchaseEndpoint } = await import(
  '~/server/api-routes/mod/cosmetic/refund-purchase'
);

/** Sticker holdings, where top-up uses live (no purchase row). */
const HOLDINGS_TABLE = `CREATE TABLE "UserCosmetic" (
  "userId" int, "cosmeticId" int, "claimKey" text, remaining int, data jsonb,
  PRIMARY KEY ("userId", "cosmeticId", "claimKey")
)`;

const ITEM = 42;
const COSMETIC = 7;
const CREATOR = 11;
const MOD = 99;
const MARKED_AT = '2026-10-19T12:00:00.000Z';

type Purchase = {
  userId: number;
  buzzTransactionId: string;
  unitAmount: number;
  purchasedAt: Date;
  refunded: boolean;
  meta?: Record<string, unknown> | null;
  shopItemId?: number;
};
let purchases: Purchase[];
let itemMeta: Record<string, unknown>;

const marker = (trigger: 'reject' | 'archive') => ({
  trigger,
  clawback: trigger === 'reject',
  userId: MOD,
  at: MARKED_AT,
});

/** A sale since payouts were recorded: one buyer debit and one creator payout under the prefix. */
const sale = (userId: number, P: string, amount = 1000, day = 10): Purchase => {
  ledger.rows.set(P, [
    {
      transactionId: `${P}-debit`,
      externalTransactionId: `${P}-yellow`,
      accountType: 'yellow',
      accountId: userId,
      amount,
    },
    {
      transactionId: `${P}-payout`,
      externalTransactionId: `${P}:sell:${CREATOR}:yellow`,
      accountType: 'yellow',
      accountId: 0,
      amount: amount * 0.7,
    },
  ]);
  return {
    userId,
    buzzTransactionId: P,
    unitAmount: amount,
    purchasedAt: new Date(`2026-10-${day}T00:00:00.000Z`),
    refunded: false,
  };
};

beforeEach(() => {
  ledger.rows.clear();
  ledger.refunded.clear();
  ledger.failNext.clear();
  ledger.byExternalId.clear();
  holdingsDb.raw = null;
  locks.held.clear();
  locks.calls = [];
  Object.values(mocks).forEach((m) => m.mockReset());
  mocks.refundTransaction.mockImplementation(async (transactionId: string) => {
    // Yield, so concurrent runs interleave here rather than one finishing first.
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (ledger.failNext.delete(transactionId)) throw new Error('buzz 503');
    if (ledger.refunded.has(transactionId)) throw new Error('duplicate refund');
    ledger.refunded.add(transactionId);
    return { transactionId: `refund-${transactionId}` };
  });
  mocks.revokeCosmeticsFromUsers.mockImplementation(async ({ userIds }: { userIds: number[] }) => ({
    revoked: userIds.length,
  }));
  mocks.createNotification.mockResolvedValue(undefined);
  loggingMock.logToAxiom.mockResolvedValue(undefined);

  itemMeta = { purchases: 0, withdrawnRefund: marker('reject') };
  purchases = [sale(101, 'p-1'), sale(102, 'p-2')];

  const item = () => ({
    id: ITEM,
    title: 'Gilded Aurora',
    cosmeticId: COSMETIC,
    addedById: CREATOR,
    status: 'Rejected',
    meta: itemMeta,
    cosmetic: { createdById: CREATOR },
  });
  // Any other id is a second live item with the same cosmetic and creator.
  dbMock.dbWrite.cosmeticShopItem.findUnique
    .mockReset()
    .mockImplementation(async ({ where }: { where: { id: number } }) =>
      where.id === ITEM ? item() : { ...item(), id: where.id, meta: { purchases: 0 } }
    );
  dbMock.dbWrite.cosmeticShopItem.update
    .mockReset()
    .mockImplementation(async ({ data }: { data: { meta: Record<string, unknown> } }) => {
      itemMeta = data.meta;
      return item();
    });
  // The history append is one SQL statement whose values are the new entries and the cap; it
  // touches only `history`, so this applies it to the meta as it stands NOW.
  dbMock.dbWrite.$queryRaw
    .mockReset()
    .mockImplementation(async (sql: TemplateStringsArray, ...values: unknown[]) =>
      touchesHoldings(sql) && holdingsDb.raw ? holdingsDb.raw.queryRaw(sql, ...values) : []
    );
  dbMock.dbWrite.$executeRaw
    .mockReset()
    .mockImplementation(async (_sql: TemplateStringsArray, ...values: unknown[]) => {
      if (touchesHoldings(_sql))
        return holdingsDb.raw ? holdingsDb.raw.executeRaw(_sql, ...values) : 0;
      const [entries, cap] = values as [string, number];
      const history = [...((itemMeta.history as unknown[]) ?? []), ...JSON.parse(entries)];
      itemMeta = { ...itemMeta, history: history.slice(-cap) };
      return 1;
    });
  dbMock.dbWrite.userCosmeticShopPurchases.findMany.mockReset().mockImplementation(
    async ({
      where,
      orderBy,
    }: {
      where: {
        refunded?: boolean;
        userId?: { not: number };
        buzzTransactionId?: { in: string[] };
      };
      orderBy?: { purchasedAt: 'asc' };
    }) => {
      const rows = purchases
        .filter(
          (p) =>
            (where.refunded === undefined || p.refunded === where.refunded) &&
            (where.userId === undefined || p.userId !== where.userId.not) &&
            (where.buzzTransactionId === undefined ||
              where.buzzTransactionId.in.includes(p.buzzTransactionId))
        )
        .map((p) => ({ ...p, shopItemId: p.shopItemId ?? ITEM, meta: p.meta ?? null }));
      if (orderBy) rows.sort((a, b) => a.purchasedAt.getTime() - b.purchasedAt.getTime());
      return rows;
    }
  );
  dbMock.dbWrite.userCosmeticShopPurchases.update
    .mockReset()
    .mockImplementation(
      async ({
        where,
        data,
      }: {
        where: { buzzTransactionId: string };
        data: { meta: Record<string, unknown> };
      }) => {
        const row = purchases.find((p) => p.buzzTransactionId === where.buzzTransactionId)!;
        row.meta = data.meta;
        return row;
      }
    );
  dbMock.dbWrite.userCosmeticShopPurchases.updateMany
    .mockReset()
    .mockImplementation(
      async ({ where }: { where: { buzzTransactionId: string; refunded: boolean } }) => {
        const row = purchases.find(
          (p) => p.buzzTransactionId === where.buzzTransactionId && p.refunded === where.refunded
        );
        if (row) row.refunded = true;
        return { count: row ? 1 : 0 };
      }
    );
});

const refundedIds = () => mocks.refundTransaction.mock.calls.map(([id]) => id).sort();

describe('refundWithdrawnShopItem after a rejection', () => {
  it('refunds every buyer, reverses the creator payouts and takes the cosmetic back', async () => {
    const result = await refundWithdrawnShopItem(ITEM);

    expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout', 'p-2-debit', 'p-2-payout']);
    expect(purchases.map((p) => p.refunded)).toEqual([true, true]);
    // One revoke per purchase, each scoped to that purchase's own grant.
    expect(mocks.revokeCosmeticsFromUsers.mock.calls).toEqual([
      [{ userIds: [101], cosmeticIds: [COSMETIC], claimKeys: ['p-1'] }],
      [{ userIds: [102], cosmeticIds: [COSMETIC], claimKeys: ['p-2'] }],
    ]);
    expect(mocks.createNotification.mock.calls).toEqual([
      [
        {
          type: 'cosmetic-shop-item-refunded',
          userId: 101,
          category: NotificationCategory.System,
          key: `cosmetic-shop-item-refunded:${ITEM}:101`,
          details: { title: 'Gilded Aurora' },
        },
      ],
      [
        {
          type: 'cosmetic-shop-item-refunded',
          userId: 102,
          category: NotificationCategory.System,
          key: `cosmetic-shop-item-refunded:${ITEM}:102`,
          details: { title: 'Gilded Aurora' },
        },
      ],
    ]);
    expect(result).toEqual({ purchases: 2, refunded: 2, failures: 0 });
  });

  // The key a takedown and a moderator's refund of the item also hold; the job never waits on it.
  it('runs under the item refund lock without waiting for it', async () => {
    await refundWithdrawnShopItem(ITEM);

    expect(locks.calls).toEqual([
      { key: `creator-shop-withdrawn-refund:${ITEM}`, ttl: 60, autoRenew: true, maxRetries: 0 },
    ]);
  });

  it('takes the cosmetic back before marking the purchase, so a run that dies between is retried', async () => {
    const order: string[] = [];
    mocks.revokeCosmeticsFromUsers.mockImplementation(async ({ claimKeys }) => {
      order.push(`revoke ${claimKeys[0]}`);
      return { revoked: 1 };
    });
    const mark = dbMock.dbWrite.userCosmeticShopPurchases.updateMany.getMockImplementation()!;
    dbMock.dbWrite.userCosmeticShopPurchases.updateMany.mockImplementation(async (args) => {
      order.push(`mark ${args.where.buzzTransactionId}`);
      return mark(args);
    });

    await refundWithdrawnShopItem(ITEM);

    expect(order).toEqual(['revoke p-1', 'mark p-1', 'revoke p-2', 'mark p-2']);
  });

  it('a notification that fails does not undo or stop the rest', async () => {
    mocks.createNotification.mockRejectedValue(new Error('notifications down'));

    const result = await refundWithdrawnShopItem(ITEM);

    expect(result).toEqual({ purchases: 2, refunded: 2, failures: 0 });
    expect((itemMeta.history as { kind: string }[]).at(-1)).toMatchObject({ kind: 'refunded' });
  });

  it('takes at most `limit` purchases, oldest first, and leaves the rest owed', async () => {
    purchases = [sale(101, 'p-new', 1000, 12), sale(102, 'p-old', 1000, 11)];

    const result = await refundWithdrawnShopItem(ITEM, { limit: 1 });

    expect(result).toEqual({ purchases: 1, refunded: 1, failures: 0 });
    expect(refundedIds()).toEqual(['p-old-debit', 'p-old-payout']);
    expect(purchases.map((p) => p.refunded)).toEqual([false, true]);
  });

  it('records the refund on the item history and in Axiom', async () => {
    await refundWithdrawnShopItem(ITEM);

    expect((itemMeta.history as { kind: string; note: string }[]).at(-1)).toMatchObject({
      kind: 'refunded',
      userId: MOD,
      note: '2 purchase(s), 2000 Buzz refunded; 1400 Buzz reversed from payouts',
    });
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'creator-shop-withdrawn-refund',
        message: 'Withdrawn refund finished',
        data: expect.objectContaining({ refunded: 2, refundedValue: 2000, clawedBack: 1400 }),
      })
    );
  });

  it("leaves out the creator's own purchase and anything bought after the verdict", async () => {
    purchases = [sale(CREATOR, 'own'), sale(101, 'p-1'), sale(102, 'late', 1000, 20)];

    await refundWithdrawnShopItem(ITEM);

    expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout']);
    expect(purchases.map((p) => p.refunded)).toEqual([false, true, false]);
  });
});

describe('refundWithdrawnShopItem after archiving a withheld item', () => {
  it('refunds the buyers and leaves the creator paid', async () => {
    itemMeta = { purchases: 0, withdrawnRefund: marker('archive') };

    await refundWithdrawnShopItem(ITEM);

    expect(refundedIds()).toEqual(['p-1-debit', 'p-2-debit']);
    expect(purchases.map((p) => p.refunded)).toEqual([true, true]);
  });

  describe('when the creator pays', () => {
    beforeEach(() => {
      itemMeta = { purchases: 0, withdrawnRefund: { ...marker('archive'), clawback: true } };
    });

    it('takes the payout back before refunding the buyer', async () => {
      await refundWithdrawnShopItem(ITEM);

      expect(mocks.refundTransaction.mock.calls.map(([id]) => id)).toEqual([
        'p-1-payout',
        'p-1-debit',
        'p-2-payout',
        'p-2-debit',
      ]);
    });

    // An archive is the creator's own act: a payout they've already spent must not leave the
    // platform refunding their buyers for them.
    it('refunds nobody whose payout will not come back, and leaves the purchase owed', async () => {
      mocks.refundTransaction.mockImplementation(async (transactionId: string) => {
        if (transactionId === 'p-1-payout') throw new Error('insufficient funds');
        ledger.refunded.add(transactionId);
      });

      const result = await refundWithdrawnShopItem(ITEM);

      expect(result).toEqual({ purchases: 2, refunded: 1, failures: 1 });
      expect(ledger.refunded.has('p-1-debit')).toBe(false);
      expect(purchases.map((p) => p.refunded)).toEqual([false, true]);
      expect(mocks.revokeCosmeticsFromUsers.mock.calls.map(([a]) => a.claimKeys)).toEqual([
        ['p-2'],
      ]);
    });
  });
});

describe('refundWithdrawnShopItem and a verdict landing mid-run', () => {
  it('stops at the next purchase once the marker is cleared', async () => {
    mocks.revokeCosmeticsFromUsers.mockImplementation(async () => {
      // An approval lands while the first purchase is being settled.
      const { withdrawnRefund: _cleared, ...rest } = itemMeta;
      itemMeta = { ...rest, displayApproved: true };
      return { revoked: 1 };
    });

    const result = await refundWithdrawnShopItem(ITEM);

    expect(result).toEqual({ purchases: 2, refunded: 1, failures: 0 });
    expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout']);
    expect(purchases.map((p) => p.refunded)).toEqual([true, false]);
  });

  it('records the refund without bringing back what the verdict cleared', async () => {
    mocks.revokeCosmeticsFromUsers.mockImplementation(async () => {
      const { withdrawnRefund: _cleared, ...rest } = itemMeta;
      itemMeta = { ...rest, displayApproved: true };
      return { revoked: 1 };
    });

    await refundWithdrawnShopItem(ITEM);

    expect(itemMeta.withdrawnRefund).toBeUndefined();
    expect(itemMeta.displayApproved).toBe(true);
    expect((itemMeta.history as { kind: string }[]).at(-1)).toMatchObject({ kind: 'refunded' });
    expect(dbMock.dbWrite.cosmeticShopItem.update).not.toHaveBeenCalled();
  });
});

describe('refundWithdrawnShopItem and a purchase already begun', () => {
  // Some of a purchase's legs reversed and the rest not: stopping there strands money on both
  // sides, so a begun purchase is finished on the terms it began under.
  it('finishes a purchase begun under a marker that has since been cleared', async () => {
    itemMeta = { purchases: 0, withdrawnRefund: { ...marker('archive'), clawback: true } };
    mocks.refundTransaction.mockImplementation(async (transactionId: string) => {
      if (transactionId === 'p-1-debit') throw new Error('buzz 503');
      ledger.refunded.add(transactionId);
    });
    await refundWithdrawnShopItem(ITEM, { limit: 1 });
    expect(ledger.refunded.has('p-1-payout')).toBe(true);
    expect(purchases.map((p) => p.refunded)).toEqual([false, false]);

    // The creator restores the item, which clears the marker.
    const { withdrawnRefund: _cleared, ...rest } = itemMeta;
    itemMeta = rest;
    mocks.refundTransaction.mockReset().mockImplementation(async (transactionId: string) => {
      ledger.refunded.add(transactionId);
    });
    const result = await refundWithdrawnShopItem(ITEM);

    expect(mocks.refundTransaction.mock.calls.map(([id]) => id)).toEqual(['p-1-debit']);
    expect(result).toEqual({ purchases: 1, refunded: 1, failures: 0 });
    // The purchase never begun stays with its buyer.
    expect(purchases.map((p) => p.refunded)).toEqual([true, false]);
    // Recorded under the terms it began with, though the item no longer carries them.
    expect((itemMeta.history as { kind: string; userId: number }[]).at(-1)).toMatchObject({
      kind: 'refunded',
      userId: MOD,
    });
  });

  it('finishes a begun purchase on a taken-down item and leaves the rest to the takedown', async () => {
    itemMeta = {
      purchases: 0,
      withdrawnRefund: marker('reject'),
      takedown: { reason: 'tos', moderatorId: MOD, at: MARKED_AT },
    };
    purchases[0].meta = { withdrawnRefund: marker('reject') };

    const result = await refundWithdrawnShopItem(ITEM);

    expect(result).toEqual({ purchases: 1, refunded: 1, failures: 0 });
    expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout']);
    expect(purchases.map((p) => p.refunded)).toEqual([true, false]);
  });

  it('reverses the payouts of a purchase stamped without clawback once the item is taken down', async () => {
    const noClawback = { ...marker('archive'), clawback: false };
    itemMeta = {
      purchases: 0,
      withdrawnRefund: noClawback,
      takedown: { reason: 'tos', moderatorId: MOD, at: MARKED_AT },
    };
    purchases[0].meta = { withdrawnRefund: noClawback };

    await refundWithdrawnShopItem(ITEM);

    expect(mocks.refundTransaction.mock.calls.map(([id]) => id)).toEqual([
      'p-1-debit',
      'p-1-payout',
    ]);
  });

  it('stops beginning purchases once a takedown lands mid-run', async () => {
    mocks.revokeCosmeticsFromUsers.mockImplementation(async () => {
      itemMeta = { ...itemMeta, takedown: { reason: 'tos', moderatorId: MOD, at: MARKED_AT } };
      return { revoked: 1 };
    });

    const result = await refundWithdrawnShopItem(ITEM);

    expect(result).toEqual({ purchases: 2, refunded: 1, failures: 0 });
    expect(purchases[1].meta ?? null).toBeNull();
  });

  it('keeps what the purchase row already recorded when it stamps the terms', async () => {
    const payouts = [
      { userId: CREATOR, amount: 700, color: 'yellow', transactionId: 'p-1-payout' },
    ];
    purchases[0].meta = { payouts, platformCut: 300 };

    await refundWithdrawnShopItem(ITEM);

    expect(purchases[0].meta).toEqual({
      payouts,
      platformCut: 300,
      withdrawnRefund: marker('reject'),
    });
  });

  it('stamps the terms on a purchase before moving any of its money', async () => {
    const seen: unknown[] = [];
    mocks.refundTransaction.mockImplementation(async (transactionId: string) => {
      seen.push(purchases.find((p) => transactionId.startsWith(p.buzzTransactionId))?.meta);
      ledger.refunded.add(transactionId);
    });

    await refundWithdrawnShopItem(ITEM);

    expect(seen).toHaveLength(4);
    for (const meta of seen) expect(meta).toEqual({ withdrawnRefund: marker('reject') });
  });
});

// Runs the sweep's own query, so which items it picks up is the statement's answer, not a fake's.
describe('sweepWithdrawnShopRefunds, run against Postgres', () => {
  let db: PGlite;
  const picked: number[] = [];

  beforeEach(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE TABLE "Cosmetic" (id int PRIMARY KEY, "createdById" int);
      CREATE TABLE "CosmeticShopItem" (
        id int PRIMARY KEY, "cosmeticId" int, "addedById" int, meta jsonb, status text DEFAULT 'Rejected'
      );
      CREATE TABLE "CosmeticShopItemCosmetic" ("shopItemId" int, "cosmeticId" int);
      ${HOLDINGS_TABLE};
      CREATE TABLE "UserCosmeticShopPurchases" (
        "buzzTransactionId" text PRIMARY KEY, "shopItemId" int, "userId" int,
        refunded boolean, "purchasedAt" timestamp(3), meta jsonb
      );
      INSERT INTO "Cosmetic" VALUES (7, ${CREATOR});
    `);
    dbMock.dbRead.$queryRaw.mockImplementation(pgliteRaw(db).queryRaw as never);
    // Each item the sweep picks up is read once; nothing else is needed to know which.
    picked.length = 0;
    dbMock.dbWrite.cosmeticShopItem.findUnique.mockImplementation(
      async ({ where }: { where: { id: number } }) => {
        picked.push(where.id);
        return null;
      }
    );
  });

  const item = (id: number, meta: Record<string, unknown>) =>
    db.query(`INSERT INTO "CosmeticShopItem" VALUES ($1, 7, ${CREATOR}, $2)`, [
      id,
      JSON.stringify(meta),
    ]);
  const purchase = (
    P: string,
    shopItemId: number,
    { userId = 101, refunded = false, day = 10, meta = null as unknown }
  ) =>
    db.query(`INSERT INTO "UserCosmeticShopPurchases" VALUES ($1, $2, $3, $4, $5, $6)`, [
      P,
      shopItemId,
      userId,
      refunded,
      `2026-10-${day}T00:00:00.000Z`,
      meta === null ? null : JSON.stringify(meta),
    ]);
  const stamped = { withdrawnRefund: marker('reject') };

  it('picks up what is owed, and only that', async () => {
    // Owed under the item's marker.
    await item(1, { withdrawnRefund: marker('reject') });
    await purchase('a', 1, {});
    // Marker cleared, one purchase begun under it: still owed.
    await item(2, { purchases: 0 });
    await purchase('b', 2, { meta: stamped });
    // Marker cleared, nothing begun: not owed.
    await item(3, { purchases: 0 });
    await purchase('c', 3, {});
    // Taken down, but one purchase already begun here: this path finishes it.
    await item(4, { withdrawnRefund: marker('reject'), takedown: { reason: 'r' } });
    await purchase('d', 4, { meta: stamped });
    // Taken down, nothing begun: the takedown settles it.
    await item(6, { withdrawnRefund: marker('reject'), takedown: { reason: 'r' } });
    await purchase('f', 6, {});
    // Bought after the verdict, the creator's own, or already refunded: not owed.
    await item(5, { withdrawnRefund: marker('reject') });
    await purchase('e1', 5, { day: 20 });
    await purchase('e2', 5, { userId: CREATOR });
    await purchase('e3', 5, { refunded: true });
    // The stamp stays on a purchase once it is finished; that is not owed either.
    await purchase('e4', 5, { refunded: true, meta: stamped });
    await purchase('e5', 5, { userId: CREATOR, meta: stamped });

    // Sticker top-ups (no purchase row): a holding frozen for item 7 and not settled is owed; so is
    // an unfrozen one under item 8's marker, unless another listing still sells the sticker and its buyer still holds it (9).
    await db.exec(`
      INSERT INTO "Cosmetic" VALUES (70, ${CREATOR}), (80, ${CREATOR}), (90, ${CREATOR});
      INSERT INTO "CosmeticShopItem" (id, "cosmeticId", "addedById", meta) VALUES
        (7, 70, ${CREATOR}, '{"purchases": 0}'),
        (8, 80, ${CREATOR}, '{"withdrawnRefund": {"at": "${MARKED_AT}"}}'),
        (9, 90, ${CREATOR}, '{"withdrawnRefund": {"at": "${MARKED_AT}"}}'),
        (10, NULL, ${CREATOR}, '{}');
      UPDATE "CosmeticShopItem" SET status = 'Published' WHERE id = 10;
      INSERT INTO "CosmeticShopItemCosmetic" VALUES (10, 90);
      INSERT INTO "UserCosmetic" VALUES
        (101, 70, 'sticker-topup', 0, '{"topUpRefund": {"shopItemId": 7, "unspent": 2}}'),
        (101, 80, 'sticker-topup', 3, NULL),
        (101, 90, 'sticker-topup', 3, NULL),
        (101, 90, 'pack-10', NULL, NULL),
        (${CREATOR}, 70, 'sticker-topup', 3, NULL);
    `);

    await sweepWithdrawnShopRefunds();

    expect(picked.sort((a, b) => a - b)).toEqual([1, 2, 4, 7, 8]);
  });

  it('picks up top-ups a pack takedown froze, and a buyer top-up a takedown left unfrozen', async () => {
    await db.exec(`
      INSERT INTO "Cosmetic" VALUES (110, ${CREATOR}), (120, ${CREATOR}), (130, ${CREATOR});
      INSERT INTO "CosmeticShopItem" (id, "cosmeticId", "addedById", meta) VALUES
        (11, NULL, ${CREATOR}, '{"takedown": {"reason": "r"}}'),
        (12, 120, ${CREATOR}, '{"takedown": {"reason": "r"}}'),
        (13, 130, ${CREATOR}, '{"takedown": {"reason": "r"}}');
      INSERT INTO "CosmeticShopItemCosmetic" VALUES (11, 110);
      INSERT INTO "UserCosmetic" VALUES
        (101, 110, 'sticker-topup', 0, '{"topUpRefund": {"shopItemId": 11, "unspent": 2}}'),
        (102, 120, 'sticker-topup', 3, NULL),
        (${CREATOR}, 130, 'sticker-topup', 3, NULL);
    `);

    await sweepWithdrawnShopRefunds();

    // 13 holds only the creator's own top-up, which is never a sale.
    expect(picked.sort((a, b) => a - b)).toEqual([11, 12]);
  });

  it('picks up an orphan top-up a run left unfrozen while a pack still sells the sticker', async () => {
    await db.exec(`
      INSERT INTO "Cosmetic" VALUES (210, ${CREATOR}), (230, ${CREATOR});
      INSERT INTO "CosmeticShopItem" (id, "cosmeticId", "addedById", meta, status) VALUES
        (21, 210, ${CREATOR}, '{"withdrawnRefund": {"at": "2026-10-01T00:00:00.000Z"}}', 'Rejected'),
        (22, NULL, ${CREATOR}, NULL, 'Published'),
        (23, 230, ${CREATOR}, '{"withdrawnRefund": {"at": "2026-10-01T00:00:00.000Z"}}', 'Rejected'),
        (24, NULL, ${CREATOR}, NULL, 'Published');
      INSERT INTO "CosmeticShopItemCosmetic" VALUES (22, 210), (24, 230);
      INSERT INTO "UserCosmetic" VALUES
        (101, 210, 'sticker-topup', 3, NULL),
        (102, 230, 'sticker-topup', 3, NULL),
        (102, 230, 'gift', NULL, NULL);
    `);

    await sweepWithdrawnShopRefunds();

    // 23's only buyer still holds the sticker as a gift, so their top-up is not owed.
    expect(picked).toEqual([21]);
  });

  it('takes the newest withdrawn stickers first when more top-ups are owed than it takes', async () => {
    await db.exec(`
      INSERT INTO "Cosmetic" VALUES (70, ${CREATOR}), (80, ${CREATOR});
      INSERT INTO "CosmeticShopItem" (id, "cosmeticId", "addedById", meta) VALUES
        (7, 70, ${CREATOR}, '{"withdrawnRefund": {"at": "2026-10-01T00:00:00.000Z"}}'),
        (8, 80, ${CREATOR}, '{"withdrawnRefund": {"at": "2026-10-20T00:00:00.000Z"}}');
      INSERT INTO "UserCosmetic" VALUES
        (101, 70, 'sticker-topup', 0, '{"topUpRefund": {"shopItemId": 7, "unspent": 2}}'),
        (102, 70, 'sticker-topup', 0, '{"topUpRefund": {"shopItemId": 7, "unspent": 1}}'),
        (101, 80, 'sticker-topup', 3, NULL);
    `);

    await sweepWithdrawnShopRefunds({ limit: 1 });

    expect(picked).toEqual([8]);
  });
});

// Pins the top-up refund policy in docs/features/creator-shop.md (Takedown, step 4): refund the uses
// still held, in the colours paid; spent uses stay paid; the creator gives back only the payout on
// the refunded uses.
describe('refundWithdrawnShopItem and sticker top-ups', () => {
  let db: PGlite;
  const TOPUP = 'sticker-topup';
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const sent = () =>
    mocks.createBuzzTransaction.mock.calls.map(([t]) => ({
      from: t.fromAccountId,
      to: t.toAccountId,
      colour: t.toAccountType ?? t.fromAccountType,
      amount: t.amount,
    }));
  const refundLegsOnLedger = () =>
    [...ledger.byExternalId.keys()].filter((id) => id.startsWith('sticker-topup-refund:'));
  const holding = async (userId: number) =>
    (
      await db.query<{ remaining: number; data: Record<string, unknown> | null }>(
        `SELECT remaining, data FROM "UserCosmetic" WHERE "userId" = $1 AND "claimKey" = '${TOPUP}'`,
        [userId]
      )
    ).rows[0];
  const hold = (userId: number, remaining: number) =>
    db.query(`INSERT INTO "UserCosmetic" VALUES ($1, ${COSMETIC}, '${TOPUP}', $2, NULL)`, [
      userId,
      remaining,
    ]);

  /** One top-up charge on the ledger: the buyer's debit per colour and the creator's payouts. */
  const topUp = (
    buyer: number,
    n: number,
    {
      debits,
      payouts = [],
      quantity,
      day = 5,
      at,
      recordedOn = 'charge' as 'charge' | 'payout' | 'nowhere',
    }: {
      debits: [string, number][];
      payouts?: [string, number][];
      quantity: number;
      day?: number;
      at?: string;
      recordedOn?: 'charge' | 'payout' | 'nowhere';
    }
  ) => {
    const P = `${TOPUP}-${buyer}-${COSMETIC}-${uuid(n)}`;
    const date = at ?? `2026-10-${String(day).padStart(2, '0')}T00:00:00.000Z`;
    ledger.rows.set(P, [
      ...debits.map(([colour, amount]) => ({
        transactionId: `${P}-tx-${colour}`,
        externalTransactionId: `${P}-${colour}`,
        accountType: colour,
        accountId: buyer,
        amount,
      })),
      ...payouts.map(([colour, amount]) => ({
        transactionId: `${P}-payout-${colour}`,
        externalTransactionId: `${P}:sell:${CREATOR}:${colour}`,
        accountType: colour,
        accountId: 0,
        amount,
      })),
    ]);
    const paid = debits.reduce((sum, [, amount]) => sum + amount, 0);
    ledger.byExternalId.set(`${P}-${debits[0][0]}`, {
      date,
      amount: paid,
      details: recordedOn === 'charge' ? { quantity } : {},
    });
    for (const [colour, amount] of payouts)
      ledger.byExternalId.set(`${P}:sell:${CREATOR}:${colour}`, {
        date,
        amount,
        details: recordedOn === 'payout' ? { quantity } : {},
      });
    return P;
  };

  beforeEach(async () => {
    db = new PGlite();
    await db.exec(HOLDINGS_TABLE);
    holdingsDb.raw = pgliteRaw(db) as never;
    purchases = [];
    mocks.createBuzzTransaction.mockImplementation(async (t: { externalTransactionId: string }) => {
      if (ledger.failNext.delete(t.externalTransactionId)) throw new Error('buzz 503');
      if (ledger.byExternalId.has(t.externalTransactionId)) throw new Error('duplicate');
      ledger.byExternalId.set(t.externalTransactionId, { amount: 1 });
      return { transactionId: t.externalTransactionId };
    });
    mocks.revokeCosmeticsFromUsers.mockImplementation(
      async ({ userIds, claimKeys }: { userIds: number[]; claimKeys: string[] }) => {
        if (!claimKeys.includes(TOPUP)) return { revoked: userIds.length };
        const { affectedRows } = await db.query(
          `DELETE FROM "UserCosmetic" WHERE "userId" = ANY($1) AND "claimKey" = '${TOPUP}'`,
          [userIds]
        );
        return { revoked: affectedRows ?? 0 };
      }
    );
    dbMock.dbWrite.cosmeticShopItem.findFirst.mockReset().mockResolvedValue(null);
  });

  it('refunds the base purchase and the unspent top-up uses, and keeps what was spent', async () => {
    purchases = [sale(101, 'p-1')];
    const P = topUp(101, 1, { debits: [['yellow', 100]], payouts: [['yellow', 70]], quantity: 5 });
    await hold(101, 3); // 5 bought, 2 spent
    await hold(CREATOR, 4); // the creator's own top-ups are not a sale

    await refundWithdrawnShopItem(ITEM);

    expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout']);
    expect(sent()).toEqual([
      { from: 0, to: 101, colour: 'yellow', amount: 60 },
      { from: CREATOR, to: 0, colour: 'yellow', amount: 42 },
    ]);
    expect(mocks.createBuzzTransaction.mock.calls.map(([t]) => t.externalTransactionId)).toEqual([
      `sticker-topup-refund:${P}-yellow`,
      `sticker-topup-refund:${P}:sell:${CREATOR}:yellow`,
    ]);
    expect(await holding(101)).toBeUndefined();
    expect(await holding(CREATOR)).toMatchObject({ remaining: 4, data: null });
    expect(mocks.createNotification).toHaveBeenCalledTimes(1);
    const history = itemMeta.history as { note: string }[];
    expect(history.at(-1)!.note).toBe(
      '1 purchase(s), 1000 Buzz refunded; 1 top-up holding(s), 60 Buzz refunded; 742 Buzz reversed from payouts'
    );
  });

  it('pays exactly uses x price across colours, and the payout share on those uses', async () => {
    // 3 uses at 10, 2 unspent: 20 back across 11 blue / 19 yellow, 14 of the 21 paid out.
    topUp(101, 1, {
      debits: [
        ['blue', 11],
        ['yellow', 19],
      ],
      payouts: [
        ['blue', 7],
        ['yellow', 14],
      ],
      quantity: 3,
    });
    await hold(101, 2);

    await refundWithdrawnShopItem(ITEM);

    expect(sent()).toEqual([
      { from: 0, to: 101, colour: 'blue', amount: 7 },
      { from: 0, to: 101, colour: 'yellow', amount: 13 },
      { from: CREATOR, to: 0, colour: 'blue', amount: 5 },
      { from: CREATOR, to: 0, colour: 'yellow', amount: 9 },
    ]);
  });

  it('refunds the newest top-ups first, skipping one already refunded because its grant failed', async () => {
    topUp(101, 1, { debits: [['yellow', 20]], quantity: 2, day: 1 });
    topUp(101, 2, { debits: [['blue', 30]], quantity: 2, day: 2 });
    const failed = topUp(101, 3, { debits: [['green', 40]], quantity: 4, day: 3 });
    ledger.refunded.add(`${failed}-tx-green`);
    await hold(101, 3);

    await refundWithdrawnShopItem(ITEM);

    expect(sent()).toEqual([
      { from: 0, to: 101, colour: 'blue', amount: 30 },
      { from: 0, to: 101, colour: 'yellow', amount: 10 },
    ]);
  });

  it('takes the quantity from the payout when the charge predates recording it', async () => {
    topUp(101, 1, {
      debits: [['yellow', 50]],
      payouts: [['yellow', 35]],
      quantity: 5,
      recordedOn: 'payout',
    });
    await hold(101, 1);

    await refundWithdrawnShopItem(ITEM);

    expect(sent()).toEqual([
      { from: 0, to: 101, colour: 'yellow', amount: 10 },
      { from: CREATOR, to: 0, colour: 'yellow', amount: 7 },
    ]);
  });

  it('pays the count frozen by the first run when a retry finds the holding changed', async () => {
    topUp(101, 1, { debits: [['yellow', 100]], payouts: [['yellow', 70]], quantity: 5 });
    await hold(101, 3);
    const working = mocks.createBuzzTransaction.getMockImplementation()!;
    mocks.createBuzzTransaction.mockRejectedValue(new Error('buzz 503'));

    const first = await refundWithdrawnShopItem(ITEM);
    mocks.createBuzzTransaction.mockReset().mockImplementation(working);

    expect(first!.failures).toBe(1);
    expect(refundLegsOnLedger()).toEqual([]);
    // Frozen: nothing left to spend, the count kept for the retry.
    expect(await holding(101)).toMatchObject({
      remaining: 0,
      data: { topUpRefund: { unspent: 3 } },
    });

    await db.query(`UPDATE "UserCosmetic" SET remaining = 5 WHERE "userId" = 101`);
    await refundWithdrawnShopItem(ITEM);
    await refundWithdrawnShopItem(ITEM);

    expect(sent()).toEqual([
      { from: 0, to: 101, colour: 'yellow', amount: 60 },
      { from: CREATOR, to: 0, colour: 'yellow', amount: 42 },
    ]);
    expect(await holding(101)).toBeUndefined();
  });

  it('reports a top-up it cannot price as a failed refund, every run, and moves no money', async () => {
    topUp(101, 1, { debits: [['yellow', 100]], quantity: 5, recordedOn: 'nowhere' });
    await hold(101, 3);
    loggingMock.logToAxiom.mockClear();

    const result = await refundWithdrawnShopItem(ITEM);
    await refundWithdrawnShopItem(ITEM);

    expect(result!.failures).toBe(1);
    expect(sent()).toEqual([]);
    expect(await holding(101)).toMatchObject({
      remaining: 0,
      data: { topUpRefund: { unspent: 3 } },
    });
    const errors = loggingMock.logToAxiom.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.level === 'error')
      .map((entry) => [entry.message, entry.data.failures?.length ?? entry.data.error]);
    expect(errors).toEqual([
      ['Top-up refund failed', expect.stringContaining('quantity not recorded')],
      ['Withdrawn refund finished', 1],
      ['Top-up refund failed', expect.stringContaining('quantity not recorded')],
      ['Withdrawn refund finished', 1],
    ]);
  });

  it('does not need the quantity of an older top-up the unspent uses never reach', async () => {
    topUp(101, 1, { debits: [['yellow', 100]], quantity: 5, day: 1, recordedOn: 'nowhere' });
    topUp(101, 2, { debits: [['yellow', 40]], quantity: 4, day: 2 });
    await hold(101, 3);

    await refundWithdrawnShopItem(ITEM);

    expect(sent()).toEqual([{ from: 0, to: 101, colour: 'yellow', amount: 30 }]);
    expect(await holding(101)).toBeUndefined();
  });

  it('finishes a refund whose first leg landed and second failed, paying each leg once', async () => {
    const P = topUp(101, 1, {
      debits: [
        ['blue', 40],
        ['yellow', 60],
      ],
      quantity: 5,
    });
    await hold(101, 5);
    const working = mocks.createBuzzTransaction.getMockImplementation()!;
    mocks.createBuzzTransaction.mockImplementation(async (t: { externalTransactionId: string }) => {
      if (t.externalTransactionId.endsWith('-yellow')) throw new Error('buzz 503');
      return working(t);
    });

    expect((await refundWithdrawnShopItem(ITEM))!.failures).toBe(1);
    mocks.createBuzzTransaction.mockImplementation(working);
    await refundWithdrawnShopItem(ITEM);

    // The blue leg is sent once, never again; the yellow leg until it lands.
    const sends = mocks.createBuzzTransaction.mock.calls.map(([t]) => [
      t.externalTransactionId.endsWith('-blue') ? '-blue' : 'other',
      t.amount,
    ]);
    expect(sends.filter(([leg]) => leg === '-blue')).toEqual([['-blue', 40]]);
    expect(sends.filter(([leg]) => leg !== '-blue').every(([, amount]) => amount === 60)).toBe(
      true
    );
    expect(refundLegsOnLedger().sort()).toEqual([
      `sticker-topup-refund:${P}-blue`,
      `sticker-topup-refund:${P}-yellow`,
    ]);
    expect(await holding(101)).toBeUndefined();
  });

  it('refunds the buyer first once the item is taken down, even on a plan stamped under archive', async () => {
    itemMeta = { purchases: 0, withdrawnRefund: { ...marker('archive'), clawback: true } };
    const P = topUp(101, 1, { debits: [['yellow', 100]], payouts: [['yellow', 70]], quantity: 5 });
    await hold(101, 3);
    const working = mocks.createBuzzTransaction.getMockImplementation()!;
    // The archive run dies at its first clawback with the plan already stamped.
    let planned: unknown;
    mocks.createBuzzTransaction.mockImplementation(async (t: { externalTransactionId: string }) => {
      if (t.externalTransactionId.includes(':sell:')) {
        planned ??= (await holding(101))?.data;
        throw new Error('insufficient funds');
      }
      return working(t);
    });
    await refundWithdrawnShopItem(ITEM);
    expect(planned).toMatchObject({ topUpRefund: { trigger: 'archive', plan: expect.anything() } });
    await db.query(
      `UPDATE "UserCosmetic" SET remaining = 0, data = $1 WHERE "userId" = 101 AND "claimKey" = '${TOPUP}'`,
      [JSON.stringify(planned)]
    );

    itemMeta = { ...itemMeta, takedown: { reason: 'tos', moderatorId: MOD, at: MARKED_AT } };
    await refundWithdrawnShopItem(ITEM);

    expect(refundLegsOnLedger()).toContain(`sticker-topup-refund:${P}-yellow`);
    expect((await holding(101))?.remaining ?? 0).toBe(0);
  });

  it('on archive without clawback, refunds the buyer and leaves the creator paid', async () => {
    itemMeta = { purchases: 0, withdrawnRefund: marker('archive') };
    topUp(101, 1, { debits: [['yellow', 100]], payouts: [['yellow', 70]], quantity: 5 });
    await hold(101, 3);

    await refundWithdrawnShopItem(ITEM);

    expect(sent()).toEqual([{ from: 0, to: 101, colour: 'yellow', amount: 60 }]);
  });

  it('on archive with clawback, refunds nothing and keeps the uses until the creator has paid back', async () => {
    itemMeta = { purchases: 0, withdrawnRefund: { ...marker('archive'), clawback: true } };
    const P = topUp(101, 1, { debits: [['yellow', 100]], payouts: [['yellow', 70]], quantity: 5 });
    await hold(101, 3);
    const working = mocks.createBuzzTransaction.getMockImplementation()!;
    mocks.createBuzzTransaction.mockImplementation(async (t: { externalTransactionId: string }) => {
      if (t.externalTransactionId.includes(':sell:')) throw new Error('insufficient funds');
      return working(t);
    });

    expect((await refundWithdrawnShopItem(ITEM))!.failures).toBe(1);
    expect(refundLegsOnLedger()).toEqual([]);
    // Usable again, as a purchase keeps its cosmetic, until the creator pays.
    expect(await holding(101)).toMatchObject({ remaining: 3, data: {} });

    // Spent one meanwhile: the next run refunds what is left then.
    await db.query(`UPDATE "UserCosmetic" SET remaining = 2 WHERE "userId" = 101`);
    mocks.createBuzzTransaction.mockImplementation(working);
    await refundWithdrawnShopItem(ITEM);

    expect(refundLegsOnLedger()).toEqual([
      `sticker-topup-refund:${P}:sell:${CREATOR}:yellow`,
      `sticker-topup-refund:${P}-yellow`,
    ]);
    expect(sent().slice(-2)).toEqual([
      { from: CREATOR, to: 0, colour: 'yellow', amount: 28 },
      { from: 0, to: 101, colour: 'yellow', amount: 40 },
    ]);
    expect(await holding(101)).toBeUndefined();
  });

  it('waits for a top-up bought moments before the withdrawal to settle before planning', async () => {
    const P = topUp(101, 1, { debits: [['yellow', 100]], quantity: 5, day: 1 });
    // Debited just now: its payout, or a refused grant's whole refund, may still be landing.
    const fresh = topUp(101, 2, {
      debits: [['yellow', 40]],
      quantity: 4,
      at: new Date().toISOString(),
    });
    await hold(101, 3);

    expect((await refundWithdrawnShopItem(ITEM))!.failures).toBe(1);
    expect(sent()).toEqual([]);
    expect(await holding(101)).toMatchObject({
      remaining: 0,
      data: { topUpRefund: { unspent: 3 } },
    });

    // Its grant was refused by the freeze and the charge refunded whole: no uses came of it.
    ledger.refunded.add(`${fresh}-tx-yellow`);
    ledger.byExternalId.get(`${fresh}-yellow`)!.date = '2026-10-02T00:00:00.000Z';
    await refundWithdrawnShopItem(ITEM);

    expect(sent()).toEqual([{ from: 0, to: 101, colour: 'yellow', amount: 60 }]);
    expect(mocks.createBuzzTransaction.mock.calls[0][0].externalTransactionId).toBe(
      `sticker-topup-refund:${P}-yellow`
    );
  });

  it('leaves top-ups alone while another listing still sells the sticker', async () => {
    topUp(101, 1, { debits: [['yellow', 100]], quantity: 5 });
    await hold(101, 3);
    // Still holds the sticker another way, so the top-up still tops something up.
    await db.query(`INSERT INTO "UserCosmetic" VALUES (101, ${COSMETIC}, 'gift', NULL, NULL)`);
    dbMock.dbWrite.cosmeticShopItem.findFirst.mockResolvedValue({ id: 77 });

    await refundWithdrawnShopItem(ITEM);

    expect(sent()).toEqual([]);
    expect(await holding(101)).toMatchObject({ remaining: 3, data: null });
  });

  it('refunds a top-up the refund left with nothing to top up, while a pack still sells the sticker', async () => {
    purchases = [sale(101, 'p-1'), sale(102, 'p-2')];
    const P = topUp(101, 1, { debits: [['yellow', 100]], payouts: [['yellow', 70]], quantity: 5 });
    topUp(102, 2, { debits: [['yellow', 100]], quantity: 5 });
    await hold(101, 3);
    await hold(102, 3);
    // 102 also holds it as a gift: their top-up still has a sticker to top up.
    await db.query(`INSERT INTO "UserCosmetic" VALUES (102, ${COSMETIC}, 'gift', NULL, NULL)`);
    dbMock.dbWrite.cosmeticShopItem.findFirst.mockResolvedValue({ id: 77 });

    await refundWithdrawnShopItem(ITEM);

    expect(mocks.createBuzzTransaction.mock.calls.map(([t]) => t.externalTransactionId)).toEqual([
      `sticker-topup-refund:${P}-yellow`,
      `sticker-topup-refund:${P}:sell:${CREATOR}:yellow`,
    ]);
    expect(sent()).toEqual([
      { from: 0, to: 101, colour: 'yellow', amount: 60 },
      { from: CREATOR, to: 0, colour: 'yellow', amount: 42 },
    ]);
    expect(await holding(101)).toBeUndefined();
    expect(await holding(102)).toMatchObject({ remaining: 3, data: null });
  });

  describe('a moderator refund with includeTopUps', () => {
    const manual = (opts: { includeTopUps?: boolean; dryRun?: boolean } = {}) =>
      refundShopPurchases({
        buzzTransactionIds: ['p-1'],
        clawback: true,
        dryRun: false,
        reason: 'chargeback',
        moderatorId: MOD,
        ...opts,
      });
    let P: string;
    beforeEach(async () => {
      itemMeta = { purchases: 0 };
      // Still on sale: the option refunds the buyer's top-ups regardless.
      dbMock.dbWrite.cosmeticShopItem.findFirst.mockResolvedValue({ id: ITEM });
      purchases = [sale(101, 'p-1')];
      P = topUp(101, 1, { debits: [['yellow', 100]], payouts: [['yellow', 70]], quantity: 5 });
      await hold(101, 3);
      topUp(102, 2, { debits: [['yellow', 100]], quantity: 5 });
      await hold(102, 3);
    });

    it("refunds the named buyer's unspent uses with the purchase, once", async () => {
      const result = await manual({ includeTopUps: true });

      expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout']);
      expect(sent()).toEqual([
        { from: 0, to: 101, colour: 'yellow', amount: 60 },
        { from: CREATOR, to: 0, colour: 'yellow', amount: 42 },
      ]);
      expect(result.results[0].topUp).toEqual({ uses: 3, refunded: 60, clawedBack: 42 });
      expect(result.totals).toMatchObject({ topUpRefundedValue: 60, topUpClawedBack: 42 });
      expect(await holding(101)).toBeUndefined();
      // Another buyer of the same sticker is not part of this refund.
      expect(await holding(102)).toMatchObject({ remaining: 3, data: null });

      await manual({ includeTopUps: true });
      expect(mocks.createBuzzTransaction).toHaveBeenCalledTimes(2);
    });

    it('tells the buyer about a top-up refunded after its purchase was', async () => {
      await manual();
      mocks.createNotification.mockClear();

      const result = await manual({ includeTopUps: true });

      expect(result.results[0]).toMatchObject({
        status: 'skipped-already-refunded',
        topUp: { refunded: 60 },
      });
      expect(mocks.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'cosmetic-shop-purchase-refunded', userId: 101 })
      );
    });

    it('leaves top-ups alone by default', async () => {
      await manual();

      expect(sent()).toEqual([]);
      expect(await holding(101)).toMatchObject({ remaining: 3, data: null });
    });

    it('a dry run shows the top-up legs and moves nothing', async () => {
      const result = await manual({ includeTopUps: true, dryRun: true });

      expect(result.results[0].topUp).toEqual({
        uses: 3,
        legs: [
          expect.objectContaining({ id: `sticker-topup-refund:${P}-yellow`, amount: 60 }),
          expect.objectContaining({
            id: `sticker-topup-refund:${P}:sell:${CREATOR}:yellow`,
            amount: 42,
          }),
        ],
      });
      expect(sent()).toEqual([]);
      expect(await holding(101)).toMatchObject({ remaining: 3, data: null });
    });

    it("leaves a top-up another listing froze to that listing's refund, and says so", async () => {
      await db.query(
        `UPDATE "UserCosmetic" SET remaining = 0, data = $1 WHERE "userId" = 101 AND "claimKey" = '${TOPUP}'`,
        [JSON.stringify({ topUpRefund: { shopItemId: ITEM + 1, unspent: 3 } })]
      );

      const frozenBy = { uses: 0, error: `frozen by listing ${ITEM + 1}; its refund settles it` };
      expect((await manual({ includeTopUps: true, dryRun: true })).results[0].topUp).toEqual(
        frozenBy
      );
      expect((await manual({ includeTopUps: true })).results[0].topUp).toEqual(frozenBy);
      expect(sent()).toEqual([]);
    });

    it('refuses a top-up this listing already stamped on other clawback terms, in the dry run and the real run', async () => {
      // The job froze it without clawback; this call asks for clawback.
      await db.query(
        `UPDATE "UserCosmetic" SET remaining = 0, data = $1 WHERE "userId" = 101 AND "claimKey" = '${TOPUP}'`,
        [
          JSON.stringify({
            topUpRefund: {
              trigger: 'archive',
              clawback: false,
              userId: CREATOR,
              at: '2026-11-01T00:00:00.000Z',
              shopItemId: ITEM,
              unspent: 3,
            },
          }),
        ]
      );

      const refused = { uses: 0, error: 'a refund already began with clawback false' };
      const planned = await manual({ includeTopUps: true, dryRun: true });
      expect(planned.results[0].topUp).toEqual(refused);

      const result = await manual({ includeTopUps: true });
      expect(result.results[0].topUp).toEqual(refused);
      expect(sent()).toEqual([]);
      expect(await holding(101)).toMatchObject({
        remaining: 0,
        data: { topUpRefund: expect.objectContaining({ clawback: false, unspent: 3 }) },
      });

      // On the stamp's own terms it is paid as stamped: the buyer refund, no reversal.
      await refundShopPurchases({
        buzzTransactionIds: ['p-1'],
        clawback: false,
        dryRun: false,
        reason: 'chargeback',
        moderatorId: MOD,
        includeTopUps: true,
      });
      expect(sent()).toEqual([{ from: 0, to: 101, colour: 'yellow', amount: 60 }]);
    });

    it('refunds the top-up when a purchase refunded without it is named again', async () => {
      await manual();
      expect(sent()).toEqual([]);

      const planned = await manual({ includeTopUps: true, dryRun: true });
      expect(planned.results[0]).toMatchObject({
        status: 'skipped-already-refunded',
        topUp: { uses: 3, legs: [expect.anything(), expect.anything()] },
      });
      expect(sent()).toEqual([]);

      const result = await manual({ includeTopUps: true });
      expect(result.results[0]).toMatchObject({
        status: 'skipped-already-refunded',
        topUp: { uses: 3, refunded: 60, clawedBack: 42 },
      });
      expect(sent()).toEqual([
        { from: 0, to: 101, colour: 'yellow', amount: 60 },
        { from: CREATOR, to: 0, colour: 'yellow', amount: 42 },
      ]);
      expect(await holding(101)).toBeUndefined();
    });

    it('leaves a top-up whose refund cannot be planned in use, unfrozen, and reports it', async () => {
      // More unspent uses than the ledger sold: no plan can price them.
      await db.query(
        `UPDATE "UserCosmetic" SET remaining = 50 WHERE "userId" = 101 AND "claimKey" = '${TOPUP}'`
      );

      const result = await manual({ includeTopUps: true });

      expect(result.results[0]).toMatchObject({ status: 'refunded', topUp: { uses: 0 } });
      expect(result.results[0].topUp?.error).toBeTruthy();
      expect(sent()).toEqual([]);
      expect(await holding(101)).toMatchObject({ remaining: 50, data: null });
    });

    it("leaves the buyer's uses unchanged when planning their top-up refund throws", async () => {
      const read = ledger.rows.get.bind(ledger.rows);
      const down = vi.spyOn(ledger.rows, 'get').mockImplementation((prefix: string) => {
        if (prefix.startsWith(TOPUP)) throw new Error('ledger unreachable');
        return read(prefix);
      });
      try {
        const result = await manual({ includeTopUps: true });

        expect(result.results[0].topUp).toEqual({ uses: 0, error: 'ledger unreachable' });
        expect(sent()).toEqual([]);
        expect(await holding(101)).toMatchObject({ remaining: 3, data: null });
      } finally {
        down.mockRestore();
      }
    });

    it("gives the buyer's uses back when planning throws after the holding was frozen", async () => {
      const read = ledger.rows.get.bind(ledger.rows);
      let topUpReads = 0;
      // The pre-freeze check reads the ledger; the plan after the freeze finds it gone.
      const down = vi.spyOn(ledger.rows, 'get').mockImplementation((prefix: string) => {
        if (prefix.startsWith(TOPUP) && ++topUpReads > 1) throw new Error('ledger unreachable');
        return read(prefix);
      });
      try {
        const result = await manual({ includeTopUps: true });

        expect(topUpReads).toBeGreaterThan(1);
        expect(result.results[0].topUp).toMatchObject({ uses: 0, error: expect.any(String) });
        expect(sent()).toEqual([]);
        expect(await holding(101)).toMatchObject({ remaining: 3, data: {} });
      } finally {
        down.mockRestore();
      }
    });

    it('reports a top-up it could not refund and leaves it frozen, with the purchase refunded', async () => {
      const send = mocks.createBuzzTransaction.getMockImplementation()!;
      mocks.createBuzzTransaction.mockImplementation(
        async (t: { externalTransactionId?: string }) => {
          if (t.externalTransactionId?.startsWith('sticker-topup-refund:'))
            throw new Error('buzz down');
          return send(t);
        }
      );

      const result = await manual({ includeTopUps: true });

      expect(result.results[0]).toMatchObject({
        status: 'refunded',
        topUp: { error: expect.stringContaining('buzz down') },
      });
      expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout']);
      expect(await holding(101)).toMatchObject({
        remaining: 0,
        data: { topUpRefund: expect.objectContaining({ shopItemId: ITEM, unspent: 3 }) },
      });
    });
  });
});

describe('refundWithdrawnShopItem edge cases', () => {
  it('counts and notifies only purchases this run marked', async () => {
    const mark = dbMock.dbWrite.userCosmeticShopPurchases.updateMany.getMockImplementation()!;
    dbMock.dbWrite.userCosmeticShopPurchases.updateMany.mockImplementation(async (args) =>
      // Another path marked p-1 between this run's read and its write.
      args.where.buzzTransactionId === 'p-1' ? { count: 0 } : mark(args)
    );

    const result = await refundWithdrawnShopItem(ITEM);

    expect(result).toEqual({ purchases: 2, refunded: 1, failures: 0 });
    expect(mocks.createNotification.mock.calls.map(([n]) => n.userId)).toEqual([102]);
    expect((itemMeta.history as { note: string }[]).at(-1)!.note).toBe(
      '1 purchase(s), 1000 Buzz refunded; 700 Buzz reversed from payouts'
    );
  });

  it('marks a free purchase without asking Buzz to reverse a charge that never happened', async () => {
    const charge = '7d9e2b1c-0000-4000-8000-000000000001';
    purchases = [
      {
        userId: 101,
        buzzTransactionId: charge,
        unitAmount: 0,
        purchasedAt: new Date('2026-10-10T00:00:00.000Z'),
        refunded: false,
      },
    ];

    await refundWithdrawnShopItem(ITEM);

    expect(mocks.refundTransaction).not.toHaveBeenCalled();
    expect(purchases[0].refunded).toBe(true);
  });

  it('notifies a buyer with two purchases once', async () => {
    purchases = [sale(101, 'p-1'), sale(101, 'p-2')];

    await refundWithdrawnShopItem(ITEM);

    expect(mocks.createNotification).toHaveBeenCalledTimes(1);
    expect(purchases.map((p) => p.refunded)).toEqual([true, true]);
  });

  it('leaves a purchase owed when its ledger cannot be read', async () => {
    const charge = '7d9e2b1c-0000-4000-8000-000000000002';
    purchases = [
      {
        userId: 101,
        buzzTransactionId: charge,
        unitAmount: 1000,
        purchasedAt: new Date('2026-10-10T00:00:00.000Z'),
        refunded: false,
      },
    ];
    const list = vi.spyOn(ledger.rows, 'get').mockImplementation(() => {
      throw new Error('buzz 503');
    });

    const result = await refundWithdrawnShopItem(ITEM);
    list.mockRestore();

    // Read as an empty ledger, the legacy fallback would invent a debit and refund it.
    expect(result).toEqual({ purchases: 1, refunded: 0, failures: 1 });
    expect(mocks.refundTransaction).not.toHaveBeenCalled();
    expect(purchases[0].refunded).toBe(false);
  });
});

describe('refundWithdrawnShopItem refunds once', () => {
  it('two verdicts landing together refund each transaction once', async () => {
    const [a, b] = await Promise.all([
      refundWithdrawnShopItem(ITEM),
      refundWithdrawnShopItem(ITEM),
    ]);

    expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout', 'p-2-debit', 'p-2-payout']);
    expect([a, b].filter((r) => r === null)).toHaveLength(1);
    expect(mocks.revokeCosmeticsFromUsers).toHaveBeenCalledTimes(2);
    expect(mocks.createNotification).toHaveBeenCalledTimes(2);
  });

  it('a second run after the first finished refunds nothing', async () => {
    await refundWithdrawnShopItem(ITEM);
    mocks.refundTransaction.mockClear();
    mocks.revokeCosmeticsFromUsers.mockClear();

    expect(await refundWithdrawnShopItem(ITEM)).toEqual({ purchases: 0, refunded: 0, failures: 0 });
    expect(mocks.refundTransaction).not.toHaveBeenCalled();
    expect(mocks.revokeCosmeticsFromUsers).not.toHaveBeenCalled();
  });

  it('a retry after a failed buyer refund skips what already landed and finishes the rest', async () => {
    // Paid in two colours, the second debit failing every attempt: the buyer is still owed when
    // the run stops.
    ledger.rows.get('p-1')![0].amount = 600;
    ledger.rows.get('p-1')!.splice(1, 0, {
      transactionId: 'p-1-debit-blue',
      externalTransactionId: 'p-1-blue',
      accountType: 'blue',
      accountId: 101,
      amount: 400,
    });
    mocks.refundTransaction.mockImplementation(async (transactionId: string) => {
      if (transactionId === 'p-1-debit-blue') throw new Error('buzz 503');
      ledger.refunded.add(transactionId);
    });

    const first = await refundWithdrawnShopItem(ITEM);

    expect(first).toEqual({ purchases: 2, refunded: 1, failures: 1 });
    expect(purchases.map((p) => p.refunded)).toEqual([false, true]);
    // The payout is not touched before the buyer is whole, and nothing is taken from them.
    expect(ledger.refunded.has('p-1-payout')).toBe(false);
    expect(mocks.revokeCosmeticsFromUsers.mock.calls.map(([a]) => a.claimKeys)).toEqual([['p-2']]);

    mocks.refundTransaction.mockReset().mockImplementation(async (transactionId: string) => {
      ledger.refunded.add(transactionId);
    });
    const second = await refundWithdrawnShopItem(ITEM);

    expect(second).toEqual({ purchases: 1, refunded: 1, failures: 0 });
    expect(mocks.refundTransaction.mock.calls.map(([id]) => id)).toEqual([
      'p-1-debit-blue',
      'p-1-payout',
    ]);
  });

  it('a payout that will not come back settles the buyer and is logged for a person', async () => {
    mocks.refundTransaction.mockImplementation(async (transactionId: string) => {
      if (transactionId === 'p-1-payout') throw new Error('insufficient funds');
      ledger.refunded.add(transactionId);
    });

    const result = await refundWithdrawnShopItem(ITEM);

    expect(result).toEqual({ purchases: 2, refunded: 2, failures: 0 });
    expect(purchases.map((p) => p.refunded)).toEqual([true, true]);
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'error',
        message: 'Payout clawback failed',
        data: expect.objectContaining({
          buzzTransactionId: 'p-1',
          transactionId: 'p-1-payout',
          amount: 700,
        }),
      })
    );
    expect((itemMeta.history as { note: string }[]).at(-1)!.note).toBe(
      '2 purchase(s), 2000 Buzz refunded; 700 Buzz reversed from payouts'
    );
  });
});

describe('refundWithdrawnShopItem refuses what it was not written for', () => {
  it('stops a purchase with an unexpected transaction under its prefix', async () => {
    ledger.rows.get('p-1')!.push({
      transactionId: 'stray',
      externalTransactionId: 'p-1:tip',
      accountType: 'yellow',
      accountId: 5,
      amount: 10,
    });

    const result = await refundWithdrawnShopItem(ITEM);

    expect(refundedIds()).toEqual(['p-2-debit', 'p-2-payout']);
    expect(result).toEqual({ purchases: 2, refunded: 1, failures: 1 });
  });

  it('stops a purchase whose debits do not add up to the price', async () => {
    purchases[0].unitAmount = 1200;

    await refundWithdrawnShopItem(ITEM);

    expect(refundedIds()).toEqual(['p-2-debit', 'p-2-payout']);
  });

  it.each([
    ['no marker', { purchases: 0 }],
    [
      'a takedown',
      {
        purchases: 0,
        withdrawnRefund: { trigger: 'reject', clawback: true, userId: MOD, at: MARKED_AT },
        takedown: { reason: 'tos', moderatorId: MOD, at: MARKED_AT },
      },
    ],
  ])('does nothing for an item with %s', async (_, meta) => {
    itemMeta = meta;

    await refundWithdrawnShopItem(ITEM);

    expect(mocks.refundTransaction).not.toHaveBeenCalled();
    expect(purchases.map((p) => p.refunded)).toEqual([false, false]);
  });
});

describe('refundWithdrawnShopItem on a sale from before payouts were recorded', () => {
  it("refunds the buyer's charge and its payout by the charge's own id", async () => {
    const charge = '0f4bedbd-bc23-4ee0-a5f7-89d7b23f3c99';
    ledger.rows.set(charge, [
      {
        transactionId: 'legacy-payout',
        externalTransactionId: charge,
        accountType: 'yellow',
        accountId: 0,
        amount: 700,
      },
    ]);
    purchases = [
      {
        userId: 101,
        buzzTransactionId: charge,
        unitAmount: 1000,
        purchasedAt: new Date('2026-07-01T00:00:00.000Z'),
        refunded: false,
      },
    ];

    await refundWithdrawnShopItem(ITEM);

    expect(refundedIds()).toEqual([charge, 'legacy-payout']);
  });
});

describe('sweepWithdrawnShopRefunds', () => {
  it('runs the refund for every item the query returns', async () => {
    // Owed purchases, then owed top-ups (none).
    dbMock.dbRead.$queryRaw.mockResolvedValueOnce([{ id: ITEM }]).mockResolvedValueOnce([]);

    const result = await sweepWithdrawnShopRefunds();

    expect(result).toEqual({ items: 1, refunded: 2, failures: 0, busy: 0 });
    expect(purchases.map((p) => p.refunded)).toEqual([true, true]);
  });
});

// The fake above applies the append in JS; this runs the real statement, so a wrong cap, order,
// path or WHERE shows up here.
describe('the history append, run against Postgres', () => {
  let db: PGlite;
  const OTHER_ITEM = 43;
  const stored = async (id: number) =>
    (
      await db.query<{ meta: Record<string, unknown> }>(
        'SELECT meta FROM "CosmeticShopItem" WHERE id = $1',
        [id]
      )
    ).rows[0].meta;
  const seed = async (id: number, meta: Record<string, unknown>) =>
    db.query('INSERT INTO "CosmeticShopItem" (id, meta) VALUES ($1, $2)', [
      id,
      JSON.stringify(meta),
    ]);
  const entry = (n: number) => ({ at: 'then', userId: CREATOR, kind: 'edited', note: String(n) });

  beforeEach(async () => {
    db = new PGlite();
    await db.exec('CREATE TABLE "CosmeticShopItem" (id int PRIMARY KEY, meta jsonb)');
    await db.exec(HOLDINGS_TABLE);
    dbMock.dbWrite.$executeRaw.mockImplementation(pgliteRaw(db).executeRaw as never);
  });

  it('appends one entry and leaves every other key, and every other item, alone', async () => {
    const before = { ...itemMeta, displayApproved: false, history: [entry(0), entry(1)] };
    await seed(ITEM, before);
    await seed(OTHER_ITEM, { purchases: 3, history: [entry(9)] });

    await refundWithdrawnShopItem(ITEM);

    const after = await stored(ITEM);
    const { history, ...rest } = after;
    const { history: _old, ...restBefore } = before;
    expect(rest).toEqual(restBefore);
    expect(history).toEqual([
      entry(0),
      entry(1),
      expect.objectContaining({ kind: 'refunded', userId: MOD }),
    ]);
    expect(await stored(OTHER_ITEM)).toEqual({ purchases: 3, history: [entry(9)] });
  });

  it('keeps the newest entries at the cap, dropping the oldest', async () => {
    await seed(ITEM, { ...itemMeta, history: Array.from({ length: 25 }, (_, i) => entry(i)) });

    await refundWithdrawnShopItem(ITEM);

    const { history } = (await stored(ITEM)) as { history: { note?: string; kind: string }[] };
    expect(history).toHaveLength(25);
    expect(history[0].note).toBe('1');
    expect(history.at(-2)!.note).toBe('24');
    expect(history.at(-1)!.kind).toBe('refunded');
  });

  it('starts a history on an item that has none', async () => {
    await seed(ITEM, { purchases: 0 });

    await refundWithdrawnShopItem(ITEM);

    expect(await stored(ITEM)).toEqual({
      purchases: 0,
      history: [expect.objectContaining({ kind: 'refunded' })],
    });
  });
});

describe('money, as the ledger keeps it', () => {
  // The ledger exempts refunds from its own balance check, so reversing a payout the creator has
  // already spent takes them negative. This models exactly that and nothing more: the point is that
  // this code reverses every leg without a balance precondition of its own.
  it('leaves a creator who spent the payouts negative by exactly what was reversed', async () => {
    const balances = new Map<number, number>([
      [CREATOR, 0],
      [101, 0],
      [102, 0],
    ]);
    mocks.refundTransaction.mockImplementation(async (transactionId: string) => {
      const row = [...ledger.rows.values()].flat().find((r) => r.transactionId === transactionId)!;
      if (row.externalTransactionId.includes(':sell:'))
        balances.set(CREATOR, balances.get(CREATOR)! - row.amount);
      else balances.set(row.accountId, balances.get(row.accountId)! + row.amount);
      ledger.refunded.add(transactionId);
    });
    itemMeta = { purchases: 0, withdrawnRefund: { ...marker('archive'), clawback: true } };

    await refundWithdrawnShopItem(ITEM);

    expect(Object.fromEntries(balances)).toEqual({ [CREATOR]: -1400, 101: 1000, 102: 1000 });
  });
});

describe('each leg is refunded once', () => {
  it('skips a leg whose refund is already on the ledger', async () => {
    ledger.refunded.add('p-1-debit');
    ledger.refunded.add('p-1-payout');

    await refundWithdrawnShopItem(ITEM);

    expect(refundedIds()).toEqual(['p-2-debit', 'p-2-payout']);
    expect(purchases.map((p) => p.refunded)).toEqual([true, true]);
  });

  // A refund that landed but whose response was lost comes back as a 409 on the retry.
  it('counts a 409 as done when the refund is on the ledger, and as a failure when it is not', async () => {
    mocks.refundTransaction.mockImplementation(async (transactionId: string) => {
      if (transactionId === 'p-1-debit') {
        ledger.refunded.add(transactionId);
        throw new BuzzApiError(409, 'Conflict');
      }
      if (transactionId === 'p-2-debit') throw new BuzzApiError(409, 'Conflict');
      ledger.refunded.add(transactionId);
    });

    const result = await refundWithdrawnShopItem(ITEM);

    expect(result).toEqual({ purchases: 2, refunded: 1, failures: 1 });
    expect(purchases.map((p) => p.refunded)).toEqual([true, false]);
  });
});

describe('refundShopPurchases', () => {
  const refund = (
    buzzTransactionIds: string[],
    {
      clawback = true,
      dryRun = false,
      includeTopUps,
    }: { clawback?: boolean; dryRun?: boolean; includeTopUps?: boolean } = {}
  ) =>
    refundShopPurchases({
      buzzTransactionIds,
      clawback,
      dryRun,
      includeTopUps,
      reason: 'chargeback',
      moderatorId: MOD,
    });

  const TAKEN_DOWN = 'the item was taken down; the takedown refunds its purchases';

  beforeEach(() => {
    itemMeta = { purchases: 0 };
    // An `onLedgerRead` hook that never fired must not reach the next test.
    delete (ledger.rows as { get?: unknown }).get;
  });

  it('a dry run reports what the real run would do with each purchase', async () => {
    purchases = [
      sale(101, 'p-1'),
      sale(102, 'p-2'),
      { ...sale(103, 'p-3'), refunded: true },
      sale(CREATOR, 'own'),
      { ...sale(104, 'free', 0), unitAmount: 0 },
    ];
    purchases[1].unitAmount = 1200;

    const result = await refund(['p-1', 'p-2', 'p-3', 'own', 'free'], {
      clawback: false,
      dryRun: true,
    });

    expect(
      result.results.map(({ buzzTransactionId, status, error, legs }) => ({
        buzzTransactionId,
        status,
        error,
        legs: legs?.map((l) => l.transactionId),
      }))
    ).toEqual([
      { buzzTransactionId: 'p-1', status: 'planned', error: undefined, legs: ['p-1-debit'] },
      {
        buzzTransactionId: 'p-2',
        status: 'failed',
        error: 'debits 1000 do not match the price 1200',
        legs: undefined,
      },
      {
        buzzTransactionId: 'p-3',
        status: 'skipped-already-refunded',
        error: undefined,
        legs: undefined,
      },
      {
        buzzTransactionId: 'own',
        status: 'failed',
        error: "the creator's own purchase is not a sale",
        legs: undefined,
      },
      { buzzTransactionId: 'free', status: 'planned', error: undefined, legs: [] },
    ]);
    expect(mocks.refundTransaction).not.toHaveBeenCalled();
  });

  it('a dry run refuses a taken-down item, as the real run does', async () => {
    itemMeta = { purchases: 0, takedown: { reason: 'tos', moderatorId: MOD, at: MARKED_AT } };

    const result = await refund(['p-1'], { dryRun: true });

    expect(result.results[0]).toMatchObject({ status: 'failed', error: TAKEN_DOWN });
  });

  it('a dry run moves nothing and lists the legs it would reverse', async () => {
    ledger.refunded.add('p-1-payout');

    const result = await refund(['p-1'], { dryRun: true });

    expect(result.results).toEqual([
      {
        buzzTransactionId: 'p-1',
        userId: 101,
        shopItemId: ITEM,
        status: 'planned',
        legs: [
          {
            kind: 'debit',
            transactionId: 'p-1-debit',
            accountId: 101,
            amount: 1000,
            alreadyRefunded: false,
          },
          {
            kind: 'payout',
            transactionId: 'p-1-payout',
            accountId: 0,
            amount: 700,
            alreadyRefunded: true,
          },
        ],
      },
    ]);
    expect(mocks.refundTransaction).not.toHaveBeenCalled();
    expect(mocks.revokeCosmeticsFromUsers).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.userCosmeticShopPurchases.update).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.userCosmeticShopPurchases.updateMany).not.toHaveBeenCalled();
    expect(purchases.map((p) => p.refunded)).toEqual([false, false]);
  });

  it('refunds only the named purchase, reverses its payout and takes the cosmetic back', async () => {
    const result = await refund(['p-1']);

    expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout']);
    expect(purchases.map((p) => p.refunded)).toEqual([true, false]);
    expect(mocks.revokeCosmeticsFromUsers.mock.calls).toEqual([
      [{ userIds: [101], cosmeticIds: [COSMETIC], claimKeys: ['p-1'] }],
    ]);
    expect(result.totals).toEqual({
      planned: 0,
      refunded: 1,
      skipped: 0,
      failed: 0,
      refundedValue: 1000,
      clawedBack: 700,
      topUpRefundedValue: 0,
      topUpClawedBack: 0,
    });
    expect(mocks.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'cosmetic-shop-purchase-refunded', userId: 101 })
    );
    const entry = (itemMeta.history as { kind: string; userId: number; note: string }[]).at(-1)!;
    expect(entry).toMatchObject({ kind: 'refunded', userId: MOD });
    // The creator can read the history; the reason may describe the buyer.
    expect(entry.note).not.toContain('chargeback');
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'creator-shop-purchase-refund',
        data: expect.objectContaining({ moderatorId: MOD, reason: 'chargeback' }),
      })
    );
  });

  it('leaves the creator paid without clawback', async () => {
    await refund(['p-1'], { clawback: false });

    expect(refundedIds()).toEqual(['p-1-debit']);
    expect(purchases[0].refunded).toBe(true);
  });

  it('refunds once when called twice', async () => {
    await refund(['p-1', 'p-2']);
    const again = await refund(['p-1', 'p-2']);

    expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout', 'p-2-debit', 'p-2-payout']);
    expect(again.results.map((r) => r.status)).toEqual([
      'skipped-already-refunded',
      'skipped-already-refunded',
    ]);
  });

  it('reports each purchase on its own in a mixed call', async () => {
    purchases = [sale(CREATOR, 'own'), sale(101, 'p-1'), sale(102, 'p-2')];
    purchases[2].meta = { withdrawnRefund: { ...marker('reject'), clawback: false } };

    const result = await refund(['own', 'p-1', 'p-2', 'missing']);

    expect(
      result.results.map(({ buzzTransactionId, status, error }) => ({
        buzzTransactionId,
        status,
        error,
      }))
    ).toEqual([
      {
        buzzTransactionId: 'own',
        status: 'failed',
        error: "the creator's own purchase is not a sale",
      },
      { buzzTransactionId: 'p-1', status: 'refunded', error: undefined },
      {
        buzzTransactionId: 'p-2',
        status: 'failed',
        error: 'a refund already began with clawback false',
      },
      { buzzTransactionId: 'missing', status: 'failed', error: 'purchase not found' },
    ]);
    expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout']);
  });

  it('refuses purchases on a taken-down item, which the takedown refunds', async () => {
    itemMeta = { purchases: 0, takedown: { reason: 'tos', moderatorId: MOD, at: MARKED_AT } };

    const result = await refund(['p-1']);

    expect(result.results[0]).toMatchObject({ status: 'failed', error: TAKEN_DOWN });
    expect(mocks.refundTransaction).not.toHaveBeenCalled();
    expect(purchases[0].meta ?? null).toBeNull();
  });

  it('stops stamping purchases once a takedown lands mid-call', async () => {
    mocks.revokeCosmeticsFromUsers.mockImplementation(async () => {
      itemMeta = { ...itemMeta, takedown: { reason: 'tos', moderatorId: MOD, at: MARKED_AT } };
      return { revoked: 1 };
    });

    const result = await refund(['p-1', 'p-2']);

    expect(result.results.map((r) => [r.status, r.error])).toEqual([
      ['refunded', undefined],
      ['failed', TAKEN_DOWN],
    ]);
    expect(purchases[1].meta ?? null).toBeNull();
  });

  it('moves nothing while another refund of the item holds the lock', async () => {
    locks.held.add(`creator-shop-withdrawn-refund:${ITEM}`);

    const result = await refund(['p-1']);

    expect(result.results[0]).toMatchObject({
      status: 'failed',
      error: 'another refund of this item is running; try again',
    });
    expect(mocks.refundTransaction).not.toHaveBeenCalled();
    expect(purchases[0].refunded).toBe(false);
  });

  it('refunds the purchases of another item while one item is busy', async () => {
    const OTHER = 43;
    purchases = [sale(101, 'p-1'), { ...sale(102, 'q-1'), shopItemId: OTHER }];
    // The busy item comes second, so marking it busy must not touch what the first one refunded.
    locks.held.add(`creator-shop-withdrawn-refund:${OTHER}`);

    const result = await refund(['p-1', 'q-1']);

    expect(result.results.map((r) => [r.buzzTransactionId, r.shopItemId, r.status])).toEqual([
      ['p-1', ITEM, 'refunded'],
      ['q-1', OTHER, 'failed'],
    ]);
    expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout']);
    expect(dbMock.dbWrite.$executeRaw.mock.calls.map((call) => call.at(-1))).toEqual([ITEM]);
    expect(mocks.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 101,
        key: expect.stringMatching(new RegExp(`^cosmetic-shop-purchase-refunded:${ITEM}:101:`)),
      })
    );
  });

  it('skips a purchase another run refunded between the first read and the lock', async () => {
    const read = dbMock.dbWrite.userCosmeticShopPurchases.findMany.getMockImplementation()!;
    let reads = 0;
    dbMock.dbWrite.userCosmeticShopPurchases.findMany.mockImplementation(async (args) => {
      if (++reads === 2) purchases[0].refunded = true;
      return read(args);
    });

    const result = await refund(['p-1']);

    expect(result.results[0].status).toBe('skipped-already-refunded');
    expect(mocks.refundTransaction).not.toHaveBeenCalled();
  });

  it('takes each purchase once when it is named twice', async () => {
    const result = await refund(['p-1', 'p-1']);

    expect(result.results).toHaveLength(1);
    expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout']);
  });

  it('records what moved when a later purchase throws', async () => {
    const working = mocks.refundTransaction.getMockImplementation()!;
    mocks.refundTransaction.mockImplementation(async (transactionId: string) => {
      if (transactionId === 'p-1-payout') throw new Error('creator account locked');
      return working(transactionId);
    });
    mocks.revokeCosmeticsFromUsers.mockImplementation(async ({ userIds }) => {
      if (userIds[0] === 102) throw new Error('db down');
      return { revoked: 1 };
    });
    loggingMock.logToAxiom.mockClear();

    const result = await refund(['p-1', 'p-2']);

    expect(result.results.map((r) => [r.status, r.error])).toEqual([
      ['refunded', undefined],
      ['failed', 'db down'],
    ]);
    expect(result.results[0].payoutFailures).toEqual([
      expect.objectContaining({ transactionId: 'p-1-payout', error: 'creator account locked' }),
    ]);
    const logged = loggingMock.logToAxiom.mock.calls
      .map(([entry]) => entry)
      .filter((entry) => entry.name === 'creator-shop-purchase-refund')
      .map((entry) => entry.message);
    expect(logged).toEqual(['Payout clawback failed', 'Purchase refund finished']);
    expect(mocks.createNotification).toHaveBeenCalledTimes(1);
  });

  it('leaves a purchase the ledger refuses unstamped, so the job does not retry it', async () => {
    purchases[0].unitAmount = 1200;

    const result = await refund(['p-1']);

    expect(result.results[0]).toMatchObject({
      status: 'failed',
      error: 'debits 1000 do not match the price 1200',
    });
    expect(purchases[0].meta ?? null).toBeNull();
    // With no marker on the item, only a stamp would put the purchase in front of the job.
    expect(await refundWithdrawnShopItem(ITEM)).toEqual({ purchases: 0, refunded: 0, failures: 0 });
    expect(mocks.refundTransaction).not.toHaveBeenCalled();
  });

  /** Runs `during` the next time the purchase ledger is read, then reads it as usual. */
  const onLedgerRead = (during: () => void) => {
    const rows = ledger.rows;
    const read = rows.get.bind(rows);
    rows.get = (key: string) => {
      delete (rows as { get?: unknown }).get;
      during();
      return read(key);
    };
  };

  it('leaves a purchase unstamped when the ledger read fails, and a second call refunds it', async () => {
    onLedgerRead(() => {
      throw new Error('buzz 503');
    });

    const first = await refund(['p-1']);

    expect(first.results[0]).toMatchObject({ status: 'failed', error: 'buzz 503' });
    expect(purchases[0].meta ?? null).toBeNull();

    const second = await refund(['p-1']);

    expect(second.results[0].status).toBe('refunded');
    expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout']);
  });

  it('leaves the purchase to a takedown that lands during the ledger read', async () => {
    onLedgerRead(() => {
      itemMeta = { ...itemMeta, takedown: { reason: 'tos', moderatorId: MOD, at: MARKED_AT } };
    });

    const result = await refund(['p-1']);

    expect(result.results[0]).toMatchObject({ status: 'failed', error: TAKEN_DOWN });
    expect(purchases[0].meta ?? null).toBeNull();
    expect(mocks.refundTransaction).not.toHaveBeenCalled();
  });

  it('reverses the payouts when a takedown lands just after the stamp', async () => {
    const stamp = dbMock.dbWrite.userCosmeticShopPurchases.update.getMockImplementation()!;
    dbMock.dbWrite.userCosmeticShopPurchases.update.mockImplementation(async (args) => {
      const row = await stamp(args);
      itemMeta = { ...itemMeta, takedown: { reason: 'tos', moderatorId: MOD, at: MARKED_AT } };
      return row;
    });

    const result = await refund(['p-1'], { clawback: false });

    expect(result.results[0].status).toBe('refunded');
    expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout']);
  });

  it('leaves a part-done purchase stamped, and the job finishes it', async () => {
    const working = mocks.refundTransaction.getMockImplementation()!;
    mocks.refundTransaction.mockImplementation(async (transactionId: string) => {
      if (transactionId === 'p-1-debit') throw new Error('buzz 503');
      return working(transactionId);
    });

    const first = await refund(['p-1']);
    mocks.refundTransaction.mockImplementation(working);

    expect(first.results[0]).toMatchObject({ status: 'failed' });
    expect(purchases[0].meta).toEqual({
      withdrawnRefund: expect.objectContaining({ trigger: 'manual', clawback: true, userId: MOD }),
    });

    const swept = await refundWithdrawnShopItem(ITEM);

    expect(swept).toEqual({ purchases: 1, refunded: 1, failures: 0 });
    expect(purchases.map((p) => p.refunded)).toEqual([true, false]);
    expect(ledger.refunded).toEqual(new Set(['p-1-debit', 'p-1-payout']));
  });
});

describe('refundPurchaseForModerator', () => {
  const refund = (buzzTransactionId: string, { userId = 101, clawback = true } = {}) =>
    refundPurchaseForModerator({ userId, buzzTransactionId, clawback, moderatorId: MOD });

  beforeEach(() => {
    itemMeta = { purchases: 0 };
  });

  it("refuses another user's purchase and moves nothing", async () => {
    await expect(refund('p-1', { userId: 102 })).resolves.toEqual({
      error: 'That purchase does not belong to this user.',
    });
    expect(mocks.refundTransaction).not.toHaveBeenCalled();
    expect(purchases[0].refunded).toBe(false);
  });

  it("with clawback, returns the buyer's Buzz and reverses the creator's payout", async () => {
    await expect(refund('p-1')).resolves.toEqual({
      refunded: 1000,
      clawedBack: 700,
      payoutFailures: 0,
    });
    expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout']);
    expect(purchases[0].refunded).toBe(true);
  });

  it("without clawback, returns the buyer's Buzz and leaves the payout", async () => {
    await expect(refund('p-1', { clawback: false })).resolves.toEqual({
      refunded: 1000,
      clawedBack: 0,
      payoutFailures: 0,
    });
    expect(refundedIds()).toEqual(['p-1-debit']);
  });

  it('refuses a second refund', async () => {
    await refund('p-1');
    await expect(refund('p-1')).resolves.toEqual({ error: 'That purchase is already refunded.' });
    expect(refundedIds()).toEqual(['p-1-debit', 'p-1-payout']);
  });

  it('counts a payout it could not reverse', async () => {
    mocks.refundTransaction.mockImplementation(async (transactionId: string) => {
      if (transactionId === 'p-1-payout') throw new Error('buzz 503');
      ledger.refunded.add(transactionId);
      return { transactionId: `refund-${transactionId}` };
    });

    await expect(refund('p-1')).resolves.toEqual({
      refunded: 1000,
      clawedBack: 0,
      payoutFailures: 1,
    });
  });

  describe('through the moderator endpoint', () => {
    type Handler = typeof refundPurchaseEndpoint;
    const call = async (body: Record<string, unknown>) => {
      const req = {
        method: 'POST',
        headers: {},
        body,
        query: {},
      } as unknown as Parameters<Handler>[0];
      let status = 200;
      let payload: unknown;
      const res = {
        status(code: number) {
          status = code;
          return res;
        },
        json(responseBody: unknown) {
          payload = responseBody;
          return res;
        },
        setHeader: vi.fn(),
        end() {
          return res;
        },
      } as unknown as Parameters<Handler>[1];
      await refundPurchaseEndpoint(req, res);
      return { status, body: payload };
    };

    beforeEach(() => {
      session.user = { id: MOD, isModerator: true, permissions: [], bannedAt: null };
      redisMock.sysRedis.multi.mockImplementation(() => ({
        set: vi.fn().mockReturnThis(),
        incr: vi.fn().mockReturnThis(),
        exec: vi.fn().mockResolvedValue(['OK', 1]),
      }));
      redisMock.sysRedis.ttl.mockResolvedValue(60);
    });

    it("answers 400 with the refusal for another user's purchase", async () => {
      const { status, body } = await call({
        userId: 102,
        buzzTransactionId: 'p-1',
        clawback: true,
      });

      expect(status).toBe(400);
      expect(body).toMatchObject({ message: 'That purchase does not belong to this user.' });
      expect(mocks.refundTransaction).not.toHaveBeenCalled();
    });

    it('answers refunded with the amounts when the refund goes through', async () => {
      const { status, body } = await call({
        userId: 101,
        buzzTransactionId: 'p-1',
        clawback: true,
      });

      expect(status).toBe(200);
      expect(body).toMatchObject({ status: 'refunded', refunded: 1000, clawedBack: 700 });
    });
  });

  it('reports a ledger it cannot reverse as a failed refund', async () => {
    purchases[0].unitAmount = 1200;
    await expect(refund('p-1')).resolves.toEqual({
      error: 'Refund failed: debits 1000 do not match the price 1200',
    });
    expect(mocks.refundTransaction).not.toHaveBeenCalled();
  });
});
