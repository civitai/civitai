import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock, resetSharedMocks } from '~/__tests__/mocks';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import type * as Freshdesk from '~/server/integrations/freshdesk';
import type * as SubscriptionUtils from '~/server/utils/subscription.utils';

/**
 * The Knights gold shop sells the same perks-only month as `purchaseMembershipWithBuzz`, paid in gold. A retry of a
 * granted purchase has to answer `already`, never a refusal and never a second month.
 */

const { invalidateSubscriptionCaches, upsertContact, buzz } = vi.hoisted(() => ({
  invalidateSubscriptionCaches: vi.fn(),
  upsertContact: vi.fn(),
  buzz: {
    createBuzzTransaction: vi.fn(),
    resendBuzzTransaction: vi.fn(),
    getTransactionByExternalId: vi.fn(),
    refundTransaction: vi.fn(),
  },
}));
const { refundTransaction } = buzz;
vi.mock('~/server/services/buzz.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...buzz,
}));
vi.mock('~/server/integrations/freshdesk', async (importOriginal) => ({
  ...(await importOriginal<typeof Freshdesk>()),
  upsertContact,
}));
vi.mock('~/server/utils/subscription.utils', async (importOriginal) => ({
  ...(await importOriginal<typeof SubscriptionUtils>()),
  invalidateSubscriptionCaches,
}));

import {
  BuzzMembershipRefusedError,
  grantBuzzPurchaseMembership,
  purchaseMembershipWithBuzz,
} from '~/server/services/subscriptions.service';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { createFakeBuzzLedger } from './buzz-ledger.fake';

const USER_ID = 77;
const KEY = '00000000-0000-4000-8000-00000000000a';
const price = (over: Record<string, unknown> = {}, productOver: Record<string, unknown> = {}) => ({
  id: 'civitai-buzz-silver-monthly',
  interval: 'month',
  intervalCount: 1,
  unitAmount: 2500,
  product: {
    id: 'civitai-buzz-silver',
    name: 'Silver',
    metadata: { tier: 'silver', level: '2', buzzPurchase: true, monthlyBuzz: 0 },
    provider: 'Civitai',
    active: true,
    ...productOver,
  },
  ...over,
});

const goldPrice = () =>
  price(
    { id: 'civitai-buzz-gold-monthly', unitAmount: 5000 },
    {
      id: 'civitai-buzz-gold',
      name: 'Gold',
      metadata: { tier: 'gold', level: '3', buzzPurchase: true, monthlyBuzz: 0 },
    }
  );
/** Answers like the catalog: the price whose product tier the lookup asks for, if the lookup is the monthly Buzz one. */
const catalogLookup = async ({ where }: { where: Record<string, any> }) => {
  if (where.id) return where.id === 'p' ? price() : null;
  const tier = (where.product?.AND ?? []).find((c: any) => c.metadata?.path?.[0] === 'tier')
    ?.metadata?.equals;
  return tier === 'silver' ? price() : tier === 'gold' ? goldPrice() : null;
};

type Row = {
  id: string;
  metadata: { grantKeys?: string[]; [flag: string]: unknown };
  currentPeriodEnd: Date;
};
let row: Row | null;
let ledger: ReturnType<typeof createFakeBuzzLedger>;
const subscription = dbMock.dbWrite.customerSubscription;
// A client apart from `dbWrite`, so a call that should run inside the transaction cannot pass on the outer one.
let tx: {
  $queryRaw: ReturnType<typeof vi.fn>;
  $executeRaw: ReturnType<typeof vi.fn>;
  customerSubscription: typeof subscription;
  customerSubscriptionHistory: { findFirst: ReturnType<typeof vi.fn> };
};

beforeEach(() => {
  resetSharedMocks();
  vi.clearAllMocks();
  row = null;
  tx = {
    $queryRaw: vi.fn(async () => []),
    $executeRaw: vi.fn(async () => 0),
    customerSubscription: subscription,
    customerSubscriptionHistory: { findFirst: vi.fn(async () => null) },
  };
  dbMock.dbWrite.$transaction.mockImplementation((async (run: (client: unknown) => unknown) =>
    run(tx)) as never);
  dbMock.dbWrite.price.findFirst.mockImplementation(catalogLookup as never);
  ledger = createFakeBuzzLedger();
  for (const name of Object.keys(buzz) as (keyof typeof buzz)[])
    buzz[name].mockImplementation(ledger[name] as never);
  dbMock.dbWrite.user.findFirst.mockResolvedValue({
    id: USER_ID,
    username: 'knight',
    email: 'knight@example.com',
  } as never);
  upsertContact.mockResolvedValue(undefined);
  subscription.findUnique.mockImplementation((async () => row) as never);
  // a live membership blocks a second month, the way the real conflict query does
  subscription.findFirst.mockImplementation((async ({ where }: { where: Record<string, any> }) => {
    const [usedKey] = where.metadata?.array_contains ?? [];
    if (usedKey) return row?.metadata.grantKeys?.includes(usedKey) ? row : null;
    return row && row.currentPeriodEnd > new Date() ? row : null;
  }) as never);
  subscription.upsert.mockImplementation((async ({
    create,
    update,
  }: {
    create: Row;
    update: Row;
  }) => {
    row = { ...(row ? update : create), id: row?.id ?? create.id } as Row;
    return row;
  }) as never);
});

describe('grantBuzzPurchaseMembership', () => {
  it('grants one month in the Buzz-purchase slot, renewing never, and delivers the monthly badge', async () => {
    const result = await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-1',
    });

    expect(result.outcome).toBe('granted');
    expect(subscription.upsert).toHaveBeenCalledTimes(1);
    const { where, create } = subscription.upsert.mock.calls[0][0] as never as {
      where: unknown;
      create: Record<string, unknown>;
    };
    expect(where).toEqual({ userId_buzzType: { userId: USER_ID, buzzType: 'buzzPurchase' } });
    expect(create).toMatchObject({
      productId: 'civitai-buzz-silver',
      status: 'active',
      cancelAtPeriodEnd: true,
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
    expect(invalidateSubscriptionCaches).toHaveBeenCalledWith(USER_ID);
  });

  it('ends a 7-day grant seven days out and a grant without days one month out', async () => {
    const before = Date.now();
    const week = await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      days: 7,
      idempotencyKey: 'knights-shop:key-week',
    });
    const weekDays = (week.currentPeriodEnd.getTime() - before) / 86_400_000;
    expect(weekDays).toBeGreaterThan(6.99);
    expect(weekDays).toBeLessThan(7.01);

    row = null;
    const month = await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-month',
    });
    const monthDays = (month.currentPeriodEnd.getTime() - before) / 86_400_000;
    expect(monthDays).toBeGreaterThanOrEqual(28);
    expect(monthDays).toBeLessThanOrEqual(31.01);
  });

  it('still refuses a second grant while a 7-day membership is running', async () => {
    await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      days: 7,
      idempotencyKey: 'knights-shop:key-1',
    });
    await expect(
      grantBuzzPurchaseMembership({
        userId: USER_ID,
        tier: 'silver',
        days: 7,
        idempotencyKey: 'knights-shop:key-2',
      })
    ).rejects.toMatchObject({ reason: 'active-membership' });
  });

  it('answers already on a retry of the same key and grants no second month', async () => {
    const first = await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-1',
    });
    const again = await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-1',
    });

    expect(again.outcome).toBe('already');
    expect(again.currentPeriodEnd).toEqual(first.currentPeriodEnd);
    expect(subscription.upsert).toHaveBeenCalledTimes(1);
    expect(invalidateSubscriptionCaches).toHaveBeenCalledTimes(2);
  });

  it('answers already even when the product has since been withdrawn', async () => {
    await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-1',
    });
    dbMock.dbWrite.price.findFirst.mockResolvedValue(null as never);

    const again = await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-1',
    });
    expect(again.outcome).toBe('already');
  });

  it('answers already for a replay that lost the race inside the transaction', async () => {
    // the replay check outside the transaction saw nothing; the first caller commits before this one's lock
    subscription.findUnique
      .mockImplementationOnce((async () => null) as never)
      .mockImplementationOnce((async () => ({
        metadata: { grantKeys: ['knights-shop:key-1'] },
        currentPeriodEnd: new Date(Date.now() + 86_400_000),
      })) as never);

    const result = await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-1',
    });
    expect(result.outcome).toBe('already');
    expect(subscription.upsert).not.toHaveBeenCalled();
  });

  it('refuses a different key while a month is running, with a typed refusal', async () => {
    await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-1',
    });

    await expect(
      grantBuzzPurchaseMembership({
        userId: USER_ID,
        tier: 'silver',
        idempotencyKey: 'knights-shop:key-2',
      })
    ).rejects.toMatchObject({ name: 'BuzzMembershipRefusedError', reason: 'active-membership' });
    expect(subscription.upsert).toHaveBeenCalledTimes(1);
  });

  it('keeps earlier keys when a lapsed row is bought again, so an old retry still answers already', async () => {
    row = {
      id: 'old',
      metadata: { grantKeys: ['knights-shop:key-0'] },
      currentPeriodEnd: new Date(Date.now() - 86_400_000),
    };
    await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-1',
    });
    const old = await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-0',
    });
    expect(old.outcome).toBe('already');
  });

  it.each([
    ['no such product', null, 'unavailable'],
    ['a multi-month price', price({ intervalCount: 3 }), 'not-monthly'],
    ['a cash product', price({}, { provider: 'Stripe' }), 'unavailable'],
    [
      'a product that is not Buzz-purchasable',
      price({}, { metadata: { tier: 'silver' } }),
      'unavailable',
    ],
    [
      'a free tier',
      price({}, { metadata: { tier: 'free', buzzPurchase: true, monthlyBuzz: 0 } }),
      'unavailable',
    ],
    [
      'a founder tier',
      price({}, { metadata: { tier: 'founder', buzzPurchase: true, monthlyBuzz: 0 } }),
      'unavailable',
    ],
  ])('refuses %s as a final refusal', async (_name, found, reason) => {
    dbMock.dbWrite.price.findFirst.mockResolvedValue(found as never);

    const error = await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-1',
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BuzzMembershipRefusedError);
    expect((error as BuzzMembershipRefusedError).reason).toBe(reason);
    expect(subscription.upsert).not.toHaveBeenCalled();
  });

  it('keeps an infrastructure failure retryable: not a refusal, and the key is not recorded', async () => {
    subscription.upsert.mockRejectedValueOnce(new Error('connection reset'));

    const error = await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-1',
    }).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(BuzzMembershipRefusedError);
  });

  it('does not fail a committed grant when the support-desk sync fails', async () => {
    upsertContact.mockRejectedValue(new Error('freshdesk down'));
    const result = await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-1',
    });
    expect(result.outcome).toBe('granted');
  });
});

describe('the product a tier sells', () => {
  it('looks up the monthly Buzz-purchase product of the requested tier, so gold is not sold as silver', async () => {
    const result = await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'gold',
      idempotencyKey: 'knights-shop:key-1',
    });

    expect(result.outcome).toBe('granted');
    expect(dbMock.dbWrite.price.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          active: true,
          interval: 'month',
          intervalCount: 1,
          product: expect.objectContaining({
            active: true,
            provider: 'Civitai',
            AND: [
              { metadata: { path: ['buzzPurchase'], equals: true } },
              { metadata: { path: ['tier'], equals: 'gold' } },
            ],
          }),
        }),
      })
    );
    expect(subscription.upsert.mock.calls[0][0]).toMatchObject({
      create: { productId: 'civitai-buzz-gold', priceId: 'civitai-buzz-gold-monthly' },
    });
  });

  it('refuses a tier with no product rather than falling back to another', async () => {
    const error = await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'bronze',
      idempotencyKey: 'knights-shop:key-1',
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BuzzMembershipRefusedError);
    expect(subscription.upsert).not.toHaveBeenCalled();
  });
});

describe('a Buzz purchase and a gold grant share one slot', () => {
  const lapse = () => {
    if (row) row.currentPeriodEnd = new Date(Date.now() - 86_400_000);
  };

  it('keeps only the gold grant keys through a Buzz purchase, so the old key still answers already', async () => {
    await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-K',
    });
    lapse();
    Object.assign(row!.metadata, { renewalEmailSent: true });
    await purchaseMembershipWithBuzz({
      userId: USER_ID,
      priceId: 'p',
      buzzType: 'green',
      idempotencyKey: KEY,
    });
    expect(row?.metadata).toEqual({
      grantKeys: [
        'knights-shop:key-K',
        `buzz-membership:${USER_ID}:civitai-buzz-silver-monthly:green:${KEY}`,
      ],
    });
    lapse();

    const retry = await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-K',
    });
    expect(retry.outcome).toBe('already');
    expect(subscription.upsert).toHaveBeenCalledTimes(2);
  });

  it('takes the user row lock for a keyless call too, before the conflict check', async () => {
    const queries: string[] = [];
    tx.$queryRaw.mockImplementation((async (strings: TemplateStringsArray) => {
      queries.push(strings.join('?'));
      return [];
    }) as never);
    subscription.findFirst.mockImplementation((async ({ where }: { where: object }) => {
      if (!('buzzType' in where)) queries.push('conflict-check');
      return null;
    }) as never);

    await grantBuzzPurchaseMembership({ userId: USER_ID, tier: 'silver' });
    await purchaseMembershipWithBuzz({
      userId: USER_ID,
      priceId: 'p',
      buzzType: 'green',
      idempotencyKey: KEY,
    });

    expect(queries).toHaveLength(4);
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
    for (const at of [0, 2]) {
      expect(queries[at]).toContain('FOR UPDATE');
      expect(queries[at + 1]).toBe('conflict-check');
    }
  });

  it('does not refund a purchase that was granted', async () => {
    await purchaseMembershipWithBuzz({
      userId: USER_ID,
      priceId: 'p',
      buzzType: 'green',
      idempotencyKey: KEY,
    });

    expect(subscription.upsert).toHaveBeenCalledTimes(1);
    expect(refundTransaction).not.toHaveBeenCalled();
  });

  it('carries only the stored keys into a new month, not other flags on the lapsed row', async () => {
    row = {
      id: 'old',
      metadata: { grantKeys: ['knights-shop:key-0'], renewalEmailSent: true },
      currentPeriodEnd: new Date(Date.now() - 86_400_000),
    };
    await grantBuzzPurchaseMembership({
      userId: USER_ID,
      tier: 'silver',
      idempotencyKey: 'knights-shop:key-1',
    });

    expect(row?.metadata).toEqual({ grantKeys: ['knights-shop:key-0', 'knights-shop:key-1'] });
  });

  it('leaves a keyless month with no flags from the lapsed row either', async () => {
    row = {
      id: 'old',
      metadata: { renewalEmailSent: true },
      currentPeriodEnd: new Date(Date.now() - 86_400_000),
    };
    await grantBuzzPurchaseMembership({ userId: USER_ID, tier: 'silver' });

    expect(row?.metadata).toEqual({});
  });

  it('refunds the Buzz when the commit finds a concurrent membership', async () => {
    subscription.findFirst.mockImplementation((async ({ where }: { where: object }) =>
      'buzzType' in where ? null : { id: 'other' }) as never);

    await expect(
      purchaseMembershipWithBuzz({
        userId: USER_ID,
        priceId: 'p',
        buzzType: 'green',
        idempotencyKey: KEY,
      })
    ).rejects.toMatchObject({ name: 'BuzzMembershipRefusedError', reason: 'active-membership' });
    expect(refundTransaction).toHaveBeenCalledTimes(1);
    expect(ledger.refunds()).toHaveLength(1);
    expect(subscription.upsert).not.toHaveBeenCalled();
  });
});

/**
 * One purchase, one charge, one month: the real tables and history trigger, and a ledger that answers a known
 * external id with the transaction it holds and moves nothing.
 */
describe('a Buzz purchase under its payment key', () => {
  const MIGRATION = resolve(
    __dirname,
    '../../../../packages/civitai-db-schema/prisma/migrations/20261122120000_customer_subscription_history/migration.sql'
  );
  let h: Awaited<ReturnType<typeof startPglitePrisma>>;
  let failNextGrant: boolean;

  beforeAll(async () => {
    h = await startPglitePrisma(`
      CREATE TYPE "PaymentProvider" AS ENUM ('Stripe', 'Paddle', 'Civitai');
      CREATE TABLE "User" (id int PRIMARY KEY);
      CREATE TABLE "Product" (id text PRIMARY KEY, name text, description text, provider "PaymentProvider", active boolean, metadata jsonb);
      CREATE TABLE "Price" (id text PRIMARY KEY, "productId" text, active boolean, currency text, "unitAmount" int, interval text, "intervalCount" int);
      CREATE TABLE "CustomerSubscription" (
        id text PRIMARY KEY, "userId" int NOT NULL, metadata jsonb NOT NULL, status text NOT NULL,
        "priceId" text NOT NULL, "productId" text NOT NULL, "cancelAtPeriodEnd" boolean NOT NULL,
        "cancelAt" timestamp(3), "canceledAt" timestamp(3), "currentPeriodStart" timestamp(3) NOT NULL,
        "currentPeriodEnd" timestamp(3) NOT NULL, "createdAt" timestamp(3) NOT NULL, "endedAt" timestamp(3),
        "updatedAt" timestamp(3), "buzzType" text NOT NULL, UNIQUE ("userId", "buzzType")
      );
      CREATE TABLE "Cosmetic" (id int PRIMARY KEY, "productId" text, "availableStart" timestamp(3), "availableEnd" timestamp(3), type text);
      CREATE TABLE "UserCosmetic" ("userId" int, "cosmeticId" int, "obtainedAt" timestamp(3), "claimKey" text, PRIMARY KEY ("userId", "cosmeticId", "claimKey"));
      INSERT INTO "User" VALUES (${USER_ID});
      INSERT INTO "Product" VALUES ('silver', 'Silver', NULL, 'Civitai', true, '{"tier": "silver", "level": 2, "buzzPurchase": true}');
      INSERT INTO "Price" VALUES ('p', 'silver', true, 'usd', 2500, 'month', 1);
    `);
    await h.pg.exec(readFileSync(MIGRATION, 'utf8'));
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });

  beforeEach(async () => {
    await h.pg.exec(`TRUNCATE "CustomerSubscription", "CustomerSubscriptionHistory"`);
    failNextGrant = false;

    const { dbWrite } = dbMock;
    const { customerSubscription, customerSubscriptionHistory } = h.prisma;
    dbWrite.price.findFirst.mockImplementation(((q: never) =>
      h.prisma.price.findFirst(q)) as never);
    subscription.findFirst.mockImplementation(((q: never) =>
      customerSubscription.findFirst(q)) as never);
    subscription.findMany.mockImplementation(((q: never) =>
      customerSubscription.findMany(q)) as never);
    dbWrite.customerSubscriptionHistory.findFirst.mockImplementation(((q: never) =>
      customerSubscriptionHistory.findFirst(q)) as never);
    dbWrite.$transaction.mockImplementation(((run: (db: unknown) => unknown, options: never) =>
      h.prisma.$transaction(
        async (db) => run(failNextGrant ? failingUpsert(db) : db),
        options
      )) as never);
  });

  /** The transaction client with a membership write that fails once. */
  const failingUpsert = (db: object) =>
    new Proxy(db, {
      get: (target, prop) => {
        const value = Reflect.get(target, prop);
        if (prop !== 'customerSubscription') return value;
        return new Proxy(value, {
          get: (model, method) => {
            if (method !== 'upsert' || !failNextGrant) return Reflect.get(model, method);
            failNextGrant = false;
            return async () => {
              throw new Error('membership write failed');
            };
          },
        });
      },
    });

  let keys = 0;
  const newKey = () => `00000000-0000-4000-8000-${String(++keys).padStart(12, '0')}`;
  const buy = (idempotencyKey?: string) =>
    purchaseMembershipWithBuzz({
      userId: USER_ID,
      priceId: 'p',
      buzzType: 'green',
      idempotencyKey,
    });
  const running = async () =>
    (
      await h.pg.query(
        `SELECT 1 FROM "CustomerSubscription" WHERE status = 'active' AND "currentPeriodEnd" > now()`
      )
    ).rows.length;
  const money = () => ({ charges: ledger.charges().length, refunds: ledger.refunds().length });
  const end = () =>
    h.pg.exec(
      `UPDATE "CustomerSubscription" SET status = 'canceled', "canceledAt" = now(), "endedAt" = now()`
    );
  const refundLast = () => ledger.refundTransaction(ledger.charges().at(-1)!.transactionId);

  it('charges each purchase on its own, two on one day included', async () => {
    await buy(newKey());
    await refundLast();
    await end();

    await buy(newKey());

    expect(money()).toEqual({ charges: 2, refunds: 1 });
    expect(await running()).toBe(1);
  });

  it('answers a resend with the membership it bought, and charges once', async () => {
    const key = newKey();
    const first = await buy(key);
    const again = await buy(key);

    expect(again.currentPeriodEnd).toEqual(first.currentPeriodEnd);
    expect(money()).toEqual({ charges: 1, refunds: 0 });
  });

  it('charges once and refunds nothing when one purchase is sent twice at once', async () => {
    const key = newKey();
    ledger.queueFault('hang');
    const slow = buy(key);
    await vi.waitFor(() => expect(ledger.isHung()).toBe(true));
    await buy(key);
    ledger.releaseHung();
    await slow;

    expect(money()).toEqual({ charges: 1, refunds: 0 });
    expect(await running()).toBe(1);
  });

  it('leaves one charge standing when two purchases race', async () => {
    ledger.queueFault('hang');
    const slow = buy(newKey());
    const refused = expect(slow).rejects.toThrow('You already have an active membership');
    await vi.waitFor(() => expect(ledger.isHung()).toBe(true));
    await buy(newKey());
    ledger.releaseHung();
    await refused;

    expect(money()).toEqual({ charges: 2, refunds: 1 });
    expect(await running()).toBe(1);
  });

  it('charges and grants nothing without a key, and says to refresh', async () => {
    const answers = await Promise.allSettled([buy(), buy()]);

    for (const answer of answers)
      expect(answer).toMatchObject({
        status: 'rejected',
        reason: {
          code: 'BAD_REQUEST',
          message: "This page is out of date. Refresh it and try again. You haven't been charged.",
        },
      });
    expect(money()).toEqual({ charges: 0, refunds: 0 });
    expect(await running()).toBe(0);
  });

  // The browser drops its key on a 4xx, so only a refusal that settled the charge may be one (PR #13174).
  it('answers a 400 for an active membership, and for no other refusal or failure', async () => {
    const { subscriptionsRouter } = await import('~/server/routers/subscriptions.router');
    const caller = subscriptionsRouter.createCaller({
      user: { id: USER_ID },
      acceptableOrigin: true,
      tokenScope: TokenScope.Full,
      apiKeyId: null,
      req: { headers: {} },
      res: { setHeader: () => undefined },
      cache: { edgeTTL: 0 },
      features: { isGreen: true, buzzMemberships: true },
    } as never);
    const purchase = () => caller.purchaseWithBuzz({ priceId: 'p', idempotencyKey: newKey() });

    await purchase();
    await expect(purchase()).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('You already have an active membership'),
    });

    await end();
    failNextGrant = true;
    await expect(purchase()).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

    await h.pg.exec(`UPDATE "Product" SET active = false`);
    try {
      await expect(purchase()).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    } finally {
      await h.pg.exec(`UPDATE "Product" SET active = true`);
    }
  });

  it('refunds a failed grant once, and charges the next purchase on its own', async () => {
    const key = newKey();
    failNextGrant = true;
    await expect(buy(key)).rejects.toThrow('membership write failed');
    expect(money()).toEqual({ charges: 1, refunds: 1 });

    await expect(buy(key)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await running()).toBe(0);
    expect(refundTransaction).toHaveBeenCalledTimes(1);

    await buy(newKey());
    expect(money()).toEqual({ charges: 2, refunds: 1 });
    expect(await running()).toBe(1);
  });

  it('refunds a charge that granted nothing when its retry finds another membership running', async () => {
    const key = newKey();
    dbMock.dbWrite.$transaction.mockRejectedValueOnce(new Error('no connection'));
    await expect(buy(key)).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(money()).toEqual({ charges: 1, refunds: 0 });
    await buy(newKey());

    await expect(buy(key)).rejects.toThrow('You already have an active membership');

    expect(money()).toEqual({ charges: 2, refunds: 1 });
    expect(await running()).toBe(1);
  });

  it('tries the refund of a failed grant again when Buzz does not answer', async () => {
    failNextGrant = true;
    buzz.refundTransaction
      .mockRejectedValueOnce(new Error('buzz down'))
      .mockRejectedValueOnce(new Error('buzz down'));

    await expect(buy(newKey())).rejects.toThrow('membership write failed');

    expect(money()).toEqual({ charges: 1, refunds: 1 });
  });

  it('refuses a used key while a newer purchase is running', async () => {
    const old = newKey();
    await buy(old);
    await end();
    await buy(newKey());

    await expect(buy(old)).rejects.toThrow('already used for an earlier membership');
    expect(money()).toEqual({ charges: 2, refunds: 0 });
  });

  // Decision: a used key stays used, so the history rows are read as well as the live row. Do not drop that lookup (PR #13174).
  it('refuses a used key after 20 newer purchases', async () => {
    const old = newKey();
    await buy(old);
    for (let i = 0; i < 20; i++) {
      await h.pg.exec(
        `UPDATE "CustomerSubscription" SET "currentPeriodStart" = now() - interval '40 days', "currentPeriodEnd" = now() - interval '10 days'`
      );
      await buy(newKey());
    }
    await end();
    const { rows } = await h.pg.query<{ metadata: { grantKeys: string[] } }>(
      `SELECT metadata FROM "CustomerSubscription"`
    );
    expect(rows[0].metadata.grantKeys.some((k) => k.endsWith(old))).toBe(false);

    await expect(buy(old)).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(await running()).toBe(0);
    expect(money()).toEqual({ charges: 21, refunds: 0 });
  });

  it('refuses a used key after the membership row was deleted', async () => {
    const old = newKey();
    await buy(old);
    await h.pg.exec(`DELETE FROM "CustomerSubscription"`);

    await expect(buy(old)).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(await running()).toBe(0);
    expect(money()).toEqual({ charges: 1, refunds: 0 });
  });
});
