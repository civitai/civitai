import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import type Stripe from 'stripe';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

/**
 * A refunded card membership and the delivery jobs around it: the real SQL of both against PGlite,
 * with the database's clock set by the test.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { refundMembershipBadges } = await import(
  '~/server/services/membership-badge-refund.service'
);
const { deliverMembershipCosmetics } = await import('~/server/jobs/deliver-purchased-cosmetics');
const { annualBadgeGrantSql } = await import('~/server/jobs/deliver-annual-sub-buzz');
const { default: backfillHandler } = await import(
  '~/server/api-routes/admin/backfill-membership-badges'
);
const { usersSearchIndex } = await import('~/server/search-index/users.search-index');
const queueUpdate = vi.spyOn(usersSearchIndex, 'queueUpdate');

let db: PGlite;
const bridge = (kind: 'execute' | 'query') =>
  (async (first: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
    const sql = 'text' in first ? first : Prisma.sql(first, ...(values as never[]));
    const result = await db.query(sql.text, sql.values as unknown[]);
    return kind === 'execute' ? result.affectedRows ?? 0 : result.rows;
  }) as never;

const MEMBER = 1;
const OTHER_MEMBER = 2;
const DEC = { bronze: 121, silver: 122, gold: 123 };
const JAN = { bronze: 11, silver: 12, gold: 13 };
const FEB = { bronze: 21, silver: 22, gold: 23 };
const JAN_CODE_SILVER = 14;
const NAMEPLATE = 30;

beforeAll(async () => {
  db = new PGlite();
  const month = (ids: typeof DEC, start: string, end: string) =>
    Object.entries(ids)
      .map(
        ([tier, id]) =>
          `(${id}, '${tier}', 'card-${tier}', 'Badge', 'Membership', false, '${start}', '${end} 23:59:59')`
      )
      .join(', ');
  await db.exec(`
    CREATE TABLE clock (now timestamp(3) NOT NULL);
    INSERT INTO clock VALUES ('2027-01-01');
    CREATE FUNCTION db_now() RETURNS timestamp(3) LANGUAGE sql AS 'SELECT now FROM clock';
    CREATE TABLE "Product" (id text PRIMARY KEY, provider text NOT NULL, active boolean NOT NULL DEFAULT true, metadata jsonb NOT NULL);
    CREATE TABLE "Price" (id text PRIMARY KEY, "interval" text);
    CREATE TABLE "CustomerSubscription" (
      id text PRIMARY KEY, "userId" int NOT NULL, "productId" text NOT NULL, "priceId" text NOT NULL,
      status text NOT NULL, "currentPeriodStart" timestamp(3) NOT NULL,
      "currentPeriodEnd" timestamp(3) NOT NULL, "createdAt" timestamp(3) NOT NULL,
      "cancelAt" timestamp(3), "canceledAt" timestamp(3), "endedAt" timestamp(3)
    );
    CREATE TABLE "CustomerSubscriptionHistory" (
      "userId" int NOT NULL, "subscriptionId" text NOT NULL, "productId" text NOT NULL,
      "priceId" text NOT NULL, status text NOT NULL, "startedAt" timestamp(3) NOT NULL,
      "currentPeriodStart" timestamp(3) NOT NULL, "currentPeriodEnd" timestamp(3) NOT NULL,
      "endedAt" timestamp(3), "closedAt" timestamp(3), "closedReason" text,
      "createdAt" timestamp(3) NOT NULL
    );
    CREATE TABLE "Cosmetic" (
      id int PRIMARY KEY, name text NOT NULL, "productId" text, type text NOT NULL, source text NOT NULL,
      "permanentUnlock" boolean NOT NULL, "availableStart" timestamp(3), "availableEnd" timestamp(3)
    );
    CREATE TABLE "UserCosmetic" (
      "userId" int NOT NULL, "cosmeticId" int NOT NULL, "obtainedAt" timestamp(3),
      "claimKey" text NOT NULL DEFAULT 'claimed', "equippedAt" timestamp(3), "equippedToId" int,
      PRIMARY KEY ("userId", "cosmeticId", "claimKey")
    );
    CREATE TABLE "MembershipBadgeRefund" (
      "invoiceId" text PRIMARY KEY, "userId" int NOT NULL, "subscriptionId" text NOT NULL,
      "periodStart" timestamp(3) NOT NULL, "cosmeticIds" int[],
      "createdAt" timestamp(3) NOT NULL DEFAULT db_now()
    );
    INSERT INTO "Product" VALUES
      ('card-bronze', 'Stripe', true, '{"level": 1, "tier": "bronze", "monthlyBuzz": 1}'),
      ('card-silver', 'Stripe', true, '{"level": 2, "tier": "silver", "monthlyBuzz": 1}'),
      ('card-gold', 'Stripe', true, '{"level": 3, "tier": "gold", "monthlyBuzz": 1}'),
      ('code-silver', 'Civitai', true, '{"level": 2, "tier": "silver"}');
    INSERT INTO "Price" VALUES ('month', 'month'), ('year', 'year');
    INSERT INTO "Cosmetic" VALUES
      ${month(DEC, '2026-12-01', '2026-12-31')},
      ${month(JAN, '2027-01-01', '2027-01-31')},
      ${month(FEB, '2027-02-01', '2027-02-28')},
      (${JAN_CODE_SILVER}, 'code', 'code-silver', 'Badge', 'Membership', false, '2027-01-01', '2027-01-31 23:59:59'),
      (${NAMEPLATE}, 'Nameplate', 'card-bronze', 'NamePlate', 'Membership', false, NULL, NULL);
  `);
});

const setClock = (at: string) => db.exec(`UPDATE clock SET now = '${at}'`);
const give = (obtainedAt: string, ids: number[], userId = MEMBER) =>
  db.exec(
    `INSERT INTO "UserCosmetic" ("userId", "cosmeticId", "obtainedAt") VALUES ${ids
      .map((id) => `(${userId}, ${id}, '${obtainedAt}')`)
      .join(', ')}`
  );
const held = async (userId = MEMBER) =>
  (
    await db.query<{ id: number }>(
      `SELECT "cosmeticId" id FROM "UserCosmetic" WHERE "userId" = ${userId} ORDER BY 1`
    )
  ).rows.map((r) => r.id);

type Membership = {
  id: string;
  tier?: string;
  interval?: 'month' | 'year';
  start: string;
  end: string;
  startedAt?: string;
  status?: string;
  endedAt?: string;
  closedAt?: string;
  closedReason?: string;
  recordedAt?: string;
  product?: string;
};
const quote = (value?: string) => (value ? `'${value}'` : 'NULL');
/** A past or current membership as the history keeps it. */
const history = (m: Membership) =>
  db.exec(`INSERT INTO "CustomerSubscriptionHistory" VALUES (${MEMBER}, '${m.id}',
    '${m.product ?? `card-${m.tier}`}', '${m.interval ?? 'month'}', '${m.status ?? 'active'}',
    '${m.startedAt ?? m.start}', '${m.start}', '${m.end}', ${quote(m.endedAt)}, ${quote(
    m.closedAt
  )}, ${quote(m.closedReason)}, '${m.recordedAt ?? m.startedAt ?? m.start}')`);
/** The live membership, with its history. */
const subscribe = async (m: Membership) => {
  await db.exec(`
    DELETE FROM "CustomerSubscription";
    INSERT INTO "CustomerSubscription" VALUES ('${m.id}', ${MEMBER}, 'card-${m.tier}',
      '${m.interval ?? 'month'}', '${m.status ?? 'active'}', '${m.start}', '${m.end}', '${
    m.startedAt ?? m.start
  }');
  `);
  await history(m);
};

const unix = (at: string) => new Date(at).getTime() / 1000;
const line = (m: Membership, over: object = {}) => ({
  proration: false,
  amount: 1000,
  period: { start: unix(m.start), end: unix(m.end) },
  price: { product: `card-${m.tier}`, recurring: { interval: m.interval ?? 'month' } },
  ...over,
});
/** Stripe's webhook for a full refund of `m`'s invoice, handled at `at` on the database's clock. */
const refund = async (
  m: Membership,
  at: string,
  { invoiceId = `in_${m.id}`, lines = [line(m)] as object[] } = {}
) => {
  await setClock(at);
  const invoice = { id: invoiceId, subscription: m.id, customer: 'cus_1', lines: { data: lines } };
  const stripe = { invoices: { retrieve: vi.fn().mockResolvedValue(invoice) } };
  await refundMembershipBadges({ stripe: stripe as unknown as Stripe, invoiceId });
};
const nightly = (at: string) =>
  deliverMembershipCosmetics({
    now: new Date(at),
    lastDelivered: new Date(new Date(at).getTime() - 86_400_000),
  });

const silver: Membership = {
  id: 'sub_silver',
  tier: 'silver',
  start: '2027-01-05T10:00:00Z',
  end: '2027-02-05T10:00:00Z',
};

beforeEach(async () => {
  vi.clearAllMocks();
  queueUpdate.mockResolvedValue(undefined);
  await db.exec(`TRUNCATE "CustomerSubscription", "CustomerSubscriptionHistory", "UserCosmetic",
    "MembershipBadgeRefund"`);
  dbMock.dbWrite.$executeRaw.mockImplementation(bridge('execute'));
  dbMock.dbWrite.$queryRaw.mockImplementation(bridge('query'));
  dbMock.dbRead.$queryRaw.mockImplementation(bridge('query'));
  dbMock.dbRead.user.findUnique.mockResolvedValue({ id: MEMBER } as never);
  dbMock.dbRead.product.findMany.mockImplementation(
    (async (args: { where: { id: { in: string[] } } }) =>
      (await db.query(`SELECT id, metadata FROM "Product" WHERE id = ANY($1)`, [args.where.id.in]))
        .rows) as never
  );
});

describe('a refunded monthly card membership', () => {
  it('loses the badges of its period and nothing else, and the nightly run keeps them off', async () => {
    await give('2026-12-05T23:00:00Z', [DEC.bronze, DEC.silver]);
    await subscribe(silver);
    await nightly('2027-01-05T23:00:00Z');
    await give('2027-01-06T00:00:00Z', [JAN.gold, JAN_CODE_SILVER]);
    await give('2027-01-05T23:00:00Z', [JAN.silver], OTHER_MEMBER);

    await refund(silver, '2027-01-10T12:00:00Z');
    const kept = [JAN.gold, JAN_CODE_SILVER, NAMEPLATE, DEC.bronze, DEC.silver];
    expect(await held()).toEqual(kept);
    expect(await held(OTHER_MEMBER)).toEqual([JAN.silver]);

    await nightly('2027-01-10T23:00:00Z');
    expect(await held()).toEqual(kept);
  });

  // Support's case: the January badge came from a code.
  it('keeps the next month’s badge when a December 20th period is refunded', async () => {
    const december = { ...silver, start: '2026-12-20T10:00:00Z', end: '2027-01-20T10:00:00Z' };
    await subscribe(december);
    await give('2026-12-20T23:00:00Z', [DEC.bronze, DEC.silver]);
    await give('2027-01-01T01:00:00Z', [JAN.silver, JAN_CODE_SILVER]);
    await refund(december, '2027-01-10T12:00:00Z');
    expect(await held()).toEqual([JAN.silver, JAN_CODE_SILVER]);
  });

  // Keep the cut-off at the time the row is written. Stripe's refund time would leave this badge on.
  it('takes off a badge delivered between the refund and the webhook', async () => {
    await subscribe(silver);
    // Refunded at 22:59:50.
    await nightly('2027-01-10T23:00:00Z');
    expect(await held()).toContain(JAN.silver);
    await refund(silver, '2027-01-10T23:00:05Z');
    expect(await held()).toEqual([NAMEPLATE]);
  });

  it('takes off a badge that a running delivery put back after the webhook', async () => {
    await subscribe(silver);
    await refund(silver, '2027-01-10T23:00:05Z');
    await give('2027-01-10T23:00:00Z', [JAN.silver]);
    await nightly('2027-01-11T23:00:00Z');
    expect(await held()).toEqual([NAMEPLATE]);
  });

  it('gets the badge again with a new purchase, also when the refund event repeats', async () => {
    await subscribe(silver);
    await nightly('2027-01-05T23:00:00Z');
    await refund(silver, '2027-01-10T12:00:00Z');
    await subscribe({ ...silver, id: 'sub_new', start: '2027-01-12T10:00:00Z' });
    await nightly('2027-01-12T23:00:00Z');
    await refund(silver, '2027-01-13T12:00:00Z');
    await nightly('2027-01-13T23:00:00Z');
    expect(await held()).toEqual([JAN.bronze, JAN.silver, NAMEPLATE]);
    // The new purchase does not rewrite what the refund took.
    const { rows } = await db.query(`SELECT "cosmeticIds" FROM "MembershipBadgeRefund"`);
    expect(rows).toEqual([{ cosmeticIds: expect.arrayContaining([JAN.bronze, JAN.silver]) }]);
  });

  it('keeps a badge of that month obtained before the period', async () => {
    await give('2027-01-02T23:00:00Z', [JAN.bronze]);
    await subscribe(silver);
    await give('2027-01-05T23:00:00Z', [JAN.silver]);
    await refund(silver, '2027-01-10T12:00:00Z');
    expect(await held()).toEqual([JAN.bronze]);
  });

  it('is skipped by the admin backfill, except for the nameplate', async () => {
    // From the 1st: the backfill waits for the renewal day, by the real clock.
    const running = { ...silver, start: '2027-01-01T00:00:00Z', end: '2099-01-01T00:00:00Z' };
    await subscribe(running);
    await refund(running, '2027-01-10T12:00:00Z');
    const backfill = async () => {
      const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
      await backfillHandler(
        {
          method: 'GET',
          headers: {},
          query: {
            token: 'test-webhook-token',
            cosmeticId: `${JAN.silver},${NAMEPLATE}`,
            execute: 'true',
          },
        } as never,
        res as never
      );
      expect(res.status).toHaveBeenCalledWith(200);
      return held();
    };
    expect(await backfill()).toEqual([NAMEPLATE]);
    await db.exec(`TRUNCATE "MembershipBadgeRefund"`);
    expect(await backfill()).toEqual([JAN.silver, NAMEPLATE]);
  });

  it('loses the badge again when that new purchase is refunded too', async () => {
    await history({ ...silver, status: 'canceled', endedAt: '2027-01-10', closedAt: '2027-01-12' });
    await refund(silver, '2027-01-10T12:00:00Z');
    const again = { ...silver, id: 'sub_new', start: '2027-01-12T10:00:00Z' };
    await subscribe(again);
    await nightly('2027-01-12T23:00:00Z');
    await refund(again, '2027-01-14T12:00:00Z');
    await nightly('2027-01-14T23:00:00Z');
    expect(await held()).toEqual([NAMEPLATE]);
  });

  it('keeps the badges up to the tier another card membership earned them with', async () => {
    await history({
      id: 'sub_bronze',
      tier: 'bronze',
      startedAt: '2026-11-08T10:00:00Z',
      start: '2027-01-08T10:00:00Z',
      end: '2027-02-08T10:00:00Z',
    });
    await subscribe(silver);
    await give('2027-01-05T23:00:00Z', [JAN.bronze, JAN.silver]);
    await refund(silver, '2027-01-10T12:00:00Z');
    expect(await held()).toEqual([JAN.bronze]);
  });

  it('does not keep them for one whose last period began the month before', async () => {
    await history({
      id: 'sub_old',
      tier: 'silver',
      start: '2026-12-20T10:00:00Z',
      end: '2027-01-20T10:00:00Z',
    });
    await subscribe(silver);
    await give('2027-01-05T23:00:00Z', [JAN.silver]);
    await refund(silver, '2027-01-10T12:00:00Z');
    expect(await held()).toEqual([]);
  });

  it('keeps them for the higher plan the same subscription moved to', async () => {
    await history({ ...silver, status: 'canceled', endedAt: '2027-01-08', closedAt: '2027-01-08' });
    await subscribe({
      ...silver,
      tier: 'gold',
      start: '2027-01-08T10:00:00Z',
      end: '2027-02-08T10:00:00Z',
    });
    await give('2027-01-05T23:00:00Z', [JAN.bronze, JAN.silver]);
    await give('2027-01-08T23:00:00Z', [JAN.gold]);
    await refund(silver, '2027-01-10T12:00:00Z');
    expect(await held()).toEqual([JAN.bronze, JAN.silver, JAN.gold]);
  });

  const closed = (m: Membership, at: string, closedReason = 'plan-changed') =>
    history({ ...m, status: 'canceled', endedAt: at, closedAt: at, closedReason });
  const gold = (start: string, over: Partial<Membership> = {}): Membership => ({
    ...silver,
    tier: 'gold',
    start,
    end: '2027-02-08T14:00:00Z',
    ...over,
  });

  it('keeps the badges of the paid plan when an upgrade on the same day is refunded', async () => {
    await closed(silver, '2027-01-05T14:00:00Z');
    const upgrade = gold('2027-01-05T14:00:00Z');
    await subscribe(upgrade);
    await nightly('2027-01-05T23:00:00Z');
    await refund(upgrade, '2027-01-10T12:00:00Z');
    expect(await held()).toEqual([JAN.bronze, JAN.silver, NAMEPLATE]);
  });

  it.each(['old plan first', 'new plan first'])(
    'loses every badge when both plans of a month are refunded, %s',
    async (order) => {
      await closed(silver, '2027-01-08T14:00:00Z');
      const upgrade = gold('2027-01-08T14:00:00Z');
      await subscribe(upgrade);
      await give('2027-01-05T23:00:00Z', [JAN.bronze, JAN.silver]);
      await give('2027-01-08T23:00:00Z', [JAN.gold]);
      const refunds = [
        () => refund(silver, '2027-01-10T12:00:00Z', { invoiceId: 'in_old' }),
        () => refund(upgrade, '2027-01-10T12:05:00Z', { invoiceId: 'in_new' }),
      ];
      for (const run of order === 'old plan first' ? refunds : refunds.reverse()) await run();
      expect(await held()).toEqual([]);
    }
  );

  it('loses them when an earlier attempt to subscribe was declined', async () => {
    const declined = { ...silver, id: 'sub_declined', start: '2027-01-05T09:50:00Z' };
    await closed(declined, '2027-01-05T09:55:00Z', 'removed');
    await subscribe(silver);
    await nightly('2027-01-05T23:00:00Z');
    await refund(silver, '2027-01-10T12:00:00Z');
    expect(await held()).toEqual([NAMEPLATE]);
  });

  it('loses them after a downgrade that has renewed since', async () => {
    const paid = gold('2027-01-05T10:00:00Z');
    await closed(paid, '2027-01-20T10:00:00Z');
    await subscribe({
      ...silver,
      startedAt: '2027-01-20T10:00:00Z',
      start: '2027-02-05T10:00:00Z',
      end: '2027-03-05T10:00:00Z',
    });
    await give('2027-01-05T23:00:00Z', [JAN.bronze, JAN.silver, JAN.gold]);
    await give('2027-02-05T23:00:00Z', [FEB.bronze, FEB.silver]);
    await refund(paid, '2027-02-10T12:00:00Z');
    expect(await held()).toEqual([FEB.bronze, FEB.silver]);
  });

  // The history starts a changed plan when our webhook handled it, here three minutes late.
  it('loses them for a plan that started on the 31st and has renewed since', async () => {
    const paid = gold('2027-01-31T10:00:00Z');
    await closed({ ...silver, start: '2026-12-31T09:00:00Z' }, '2027-01-31T10:03:00Z');
    await subscribe({
      ...paid,
      startedAt: '2027-01-31T10:03:00Z',
      start: '2027-02-28T10:00:00Z',
      end: '2027-03-31T10:00:00Z',
    });
    await give('2027-01-31T23:00:00Z', [JAN.bronze, JAN.silver, JAN.gold]);
    await refund(paid, '2027-03-01T12:00:00Z');
    expect(await held()).toEqual([]);
  });

  // membership-extend.service.ts moves the renewal date, so no period lines up with the paid one.
  // The free days are a Stripe trial, and delivery skips those: that is what keeps the badges off.
  it('loses them during free days from a moderator, and the nightly run keeps them off', async () => {
    const free = { start: '2027-01-12T09:00:00Z', end: '2027-02-15T10:00:00Z' };
    await subscribe({ ...silver, ...free, startedAt: silver.start, status: 'trialing' });
    await give('2027-01-05T23:00:00Z', [JAN.bronze, JAN.silver]);
    await refund(silver, '2027-01-14T12:00:00Z');
    await nightly('2027-01-14T23:00:00Z');
    expect(await held()).toEqual([]);
  });

  it('loses them once free days have ended, and keeps those of the renewal', async () => {
    const renewal = { start: '2027-02-15T10:00:00Z', end: '2027-03-15T10:00:00Z' };
    await subscribe({ ...silver, ...renewal, startedAt: silver.start });
    await give('2027-01-05T23:00:00Z', [JAN.bronze, JAN.silver]);
    await refund(silver, '2027-02-16T12:00:00Z');
    await nightly('2027-02-16T23:00:00Z');
    expect(await held()).toEqual([FEB.bronze, FEB.silver, NAMEPLATE]);
  });

  it('keeps the badge of a paid month when a later month with free days is refunded', async () => {
    const bronze: Membership = { ...silver, tier: 'bronze', start: '2027-01-01T10:00:00Z' };
    const paid = gold('2027-01-06T10:00:00Z');
    await closed(bronze, paid.start);
    await subscribe({
      ...paid,
      startedAt: paid.start,
      start: '2027-02-20T09:00:00Z',
      end: '2027-03-16T10:00:00Z',
      status: 'trialing',
    });
    await give('2027-01-01T23:00:00Z', [JAN.bronze]);
    const february = gold('2027-02-06T10:00:00Z', { end: '2027-03-06T10:00:00Z' });
    await refund(february, '2027-02-21T12:00:00Z', { invoiceId: 'in_february' });
    await refund(bronze, '2027-02-21T12:05:00Z', { invoiceId: 'in_bronze' });
    expect(await held()).toEqual([JAN.bronze]);
  });

  it('goes by the plan line of the invoice, not by prorations', async () => {
    await subscribe(silver);
    await give('2027-01-05T23:00:00Z', [JAN.bronze, JAN.silver, JAN.gold]);
    await refund(silver, '2027-01-10T12:00:00Z', {
      lines: [line({ ...silver, tier: 'gold' }, { proration: true }), line(silver)],
    });
    expect(await held()).toEqual([JAN.gold]);
  });

  it('touches nothing for an invoice without a membership period', async () => {
    await subscribe(silver);
    await give('2027-01-05T23:00:00Z', [JAN.silver]);
    await refund(silver, '2027-01-10T12:00:00Z', { lines: [line(silver, { proration: true })] });
    expect(await held()).toEqual([JAN.silver]);
  });

  it('refreshes what the site shows when a removed badge was worn', async () => {
    await subscribe(silver);
    await give('2027-01-05T23:00:00Z', [JAN.silver]);
    await db.exec(`UPDATE "UserCosmetic" SET "equippedAt" = '2027-01-06'`);
    await refund(silver, '2027-01-10T12:00:00Z');
    expect(queueUpdate).toHaveBeenCalledWith([expect.objectContaining({ id: MEMBER })]);
  });
});

describe('a refunded yearly card membership', () => {
  const yearly: Membership = {
    id: 'sub_year',
    tier: 'silver',
    interval: 'year',
    start: '2026-12-10T10:00:00Z',
    end: '2027-12-10T10:00:00Z',
  };

  it('loses every month from its start, and gets none later', async () => {
    await subscribe(yearly);
    await give('2026-12-10T23:00:00Z', [DEC.bronze, DEC.silver]);
    const grant = async (at: string) => {
      const sql = annualBadgeGrantSql(Prisma.sql`${at}::timestamp`);
      await db.query(sql.text, sql.values);
    };
    await grant('2027-01-10 10:00');
    expect(await held()).toEqual([JAN.bronze, JAN.silver, NAMEPLATE, DEC.bronze, DEC.silver]);

    await refund(yearly, '2027-01-15T12:00:00Z');
    expect(await held()).toEqual([NAMEPLATE]);

    await grant('2027-02-10 10:00');
    expect(await held()).toEqual([NAMEPLATE]);
  });

  it('loses every badge when the year and its upgrade are both refunded, old plan first', async () => {
    const upgrade: Membership = { ...yearly, tier: 'gold', start: '2027-01-20T14:00:00Z' };
    await history({
      ...yearly,
      status: 'canceled',
      endedAt: upgrade.start,
      closedAt: upgrade.start,
      closedReason: 'plan-changed',
    });
    await subscribe({ ...upgrade, end: '2028-01-20T14:00:00Z' });
    await give('2026-12-10T23:00:00Z', [DEC.bronze, DEC.silver]);
    await give('2027-01-10T10:00:00Z', [JAN.bronze, JAN.silver]);
    await give('2027-01-20T23:00:00Z', [JAN.gold]);
    await refund(yearly, '2027-01-25T12:00:00Z', { invoiceId: 'in_old' });
    await refund(upgrade, '2027-01-25T12:05:00Z', { invoiceId: 'in_new' });
    expect(await held()).toEqual([]);
  });

  // The history table was seeded with each subscription's start, also where the plan had changed.
  it('keeps the badges a paid upgrade earned before the history was kept', async () => {
    const upgrade: Membership = { ...yearly, tier: 'gold', start: '2026-12-20T14:00:00Z' };
    await subscribe({ ...upgrade, startedAt: yearly.start, recordedAt: '2027-01-02T00:00:00Z' });
    await give('2026-12-10T23:00:00Z', [DEC.bronze, DEC.silver]);
    await refund(yearly, '2027-01-15T12:00:00Z');
    expect(await held()).toEqual([DEC.bronze, DEC.silver]);
  });

  it('keeps the badge of the month the next paid year began in', async () => {
    const renewed = { ...yearly, start: '2027-12-10T10:00:00Z', end: '2028-12-10T10:00:00Z' };
    await db.exec(`INSERT INTO "Cosmetic" VALUES (40, 'Dec 27', 'card-silver', 'Badge', 'Membership',
      false, '2027-12-01', '2027-12-31 23:59:59')`);
    await subscribe({ ...renewed, startedAt: yearly.start });
    await give('2027-11-10T10:00:00Z', [JAN.silver]);
    await give('2027-12-10T23:00:00Z', [40]);
    await refund(yearly, '2027-12-12T12:00:00Z');
    expect(await held()).toEqual([40]);
  });
});
