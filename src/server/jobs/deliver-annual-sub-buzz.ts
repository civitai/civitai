import { Prisma } from '@prisma/client';
import { chunk } from 'lodash-es';
import { dbWrite } from '~/server/db/client';
import { createJob } from './job';
import dayjs from '~/shared/utils/dayjs';
import { TransactionType } from '~/shared/constants/buzz.constants';
import { createBuzzTransactionMany } from '~/server/services/buzz.service';
import { isRefundedBadgePeriodSql } from '~/server/services/membership-badge-refund.service';

/**
 * The annual members whose monthly Buzz is due on `now`'s day (over `CustomerSubscription cs`,
 * `Price p`, `Product pr`). A period that started on the 29th-31st is due on the last day of a
 * shorter month, or those members would get nothing that month. The month is added to `createdAt`
 * rather than taken off `now`: Postgres clamps both to a month's end, and Feb 28 - 1 month is Jan 28,
 * which would skip a member created on Jan 29-31 in February. Compared by date: the job runs hourly
 * and a member has one due day, so a time-of-day test would skip one who joined late in the day.
 */
export function annualBuzzDueSql(now = Prisma.sql`NOW()`) {
  return Prisma.sql`
    LEAST(
      EXTRACT(day from "currentPeriodStart"),
      EXTRACT(day from date_trunc('month', ${now}) + INTERVAL '1 month' - INTERVAL '1 day')
    ) = EXTRACT(day from ${now})
    AND ("createdAt" + INTERVAL '1 month')::date <= (${now})::date
    AND status = 'active'
    AND "currentPeriodEnd"::date > (${now})::date
    AND p."interval" = 'year'
    AND pr.metadata->>'monthlyBuzz' IS NOT NULL
  `;
}

/**
 * Grants the badges of the annual members due on `now`'s day: their product's cosmetics, and those
 * of lower levels from the same provider, whose window holds `now`'s day. Compared by date, as in
 * deliverMonthlyCosmetics: windows open at a time of day, and every hourly run on a due day must
 * grant.
 */
export function annualBadgeGrantSql(now = Prisma.sql`NOW()`) {
  return Prisma.sql`
    with users_affected AS (
      SELECT
        "userId",
        COALESCE(pdl.id, pr.id) "productId",
        ${now} as "createdAt",
        ${isRefundedBadgePeriodSql} "refunded"
      FROM "CustomerSubscription" cs
      JOIN "Product" pr ON pr.id = cs."productId"
      JOIN "Price" p ON p.id =  cs."priceId"
      LEFT JOIN "Product" pdl
        ON pdl.active
          AND jsonb_typeof(pr.metadata->'level') != 'undefined'
          AND jsonb_typeof(pdl.metadata->'level') != 'undefined'
          AND (pdl.metadata->>'level')::int <= (pr.metadata->>'level')::int
          AND pdl.provider = pr.provider
      WHERE ${annualBuzzDueSql(now)}
    )
    INSERT INTO "UserCosmetic" ("userId", "cosmeticId", "obtainedAt", "claimKey")
    SELECT DISTINCT
      p."userId",
      c.id "cosmeticId",
      ${now},
      'claimed'
    FROM users_affected p
    JOIN "Cosmetic" c ON
      c."productId" = p."productId"
      AND (
        c."availableStart" IS NULL
        OR (p."createdAt"::date >= c."availableStart"::date AND NOT p."refunded")
      )
      AND (c."availableEnd" IS NULL OR p."createdAt"::date <= c."availableEnd"::date)
    ON CONFLICT ("userId", "cosmeticId", "claimKey") DO NOTHING;
  `;
}

export const deliverAnnualSubscriptionBuzz = createJob(
  'deliver-annual-subscription-buzz',
  '0 * * * *',
  async () => {
    const date = dayjs().format('YYYY-MM');
    const data = await dbWrite.$queryRaw<
      { userId: number; buzzAmount: number | string; productId: string; priceId: string }[]
    >`
      SELECT
        "userId",
        pr.metadata->>'monthlyBuzz' as "buzzAmount",
        pr.id as "productId",
        p.id as "priceId"
      FROM "CustomerSubscription" cs
      JOIN "Product" pr ON pr.id = cs."productId"
      JOIN "Price" p ON p.id =  cs."priceId"
      WHERE ${annualBuzzDueSql()}
    `;

    if (!data.length) return;

    const buzzTransactions = data
      .map((d) => {
        return {
          fromAccountId: 0,
          toAccountId: d.userId,
          type: TransactionType.Purchase,
          externalTransactionId: `annual-sub-payment-${date}:${d.userId}:${d.productId}`,
          amount: Number(d.buzzAmount), // assume a min of 3000.
          description: `Membership bonus`,
          details: {
            type: 'annual-subscription-payment',
            date: date,
            productId: d.productId,
          },
        };
      })
      .filter((d) => d.amount > 0);

    const batches = chunk(buzzTransactions, 100);
    for (const batch of batches) {
      await createBuzzTransactionMany(batch);
    }

    // Mark this as purchases to ensure these guys receive their cosmetics.
    await dbWrite.$executeRaw(annualBadgeGrantSql());
  }
);
