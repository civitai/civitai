import { Prisma } from '@prisma/client';
import type Stripe from 'stripe';
import { env } from '~/env/server';
import { dbRead, dbWrite } from '~/server/db/client';
import type { RemovedUserCosmetic } from '~/server/redis/caches';
import { refreshUserCosmeticCacheForRemoved, wornUserIds } from '~/server/redis/caches';
import { queueWornCosmeticsUpdate } from '~/server/search-index/users.search-index';

const idOf = (ref: string | { id: string } | null | undefined) =>
  typeof ref === 'string' ? ref : ref?.id;

/**
 * True when `cs`'s current period was refunded: it delivers no more dated badges. Keyed on the
 * period, so a renewal or a new purchase delivers again.
 */
export const isRefundedBadgePeriodSql = Prisma.sql`EXISTS (
  SELECT 1
  FROM "MembershipBadgeRefund" refund
  WHERE refund."subscriptionId" = cs.id
    AND refund."periodStart" = cs."currentPeriodStart"
)`;

/**
 * Takes off the badges of refunded periods (one invoice's, or all of them) and refreshes what the
 * site shows. Keeps a badge obtained before the period, or after the refund was recorded.
 *
 * Compared with when the row was written, not with Stripe's refund time: a delivery can land between
 * the two, and its badge has to come off as well.
 */
export async function removeRefundedMembershipBadges(invoiceId: string | null = null) {
  const removed = await dbWrite.$queryRaw<RemovedUserCosmetic[]>`
    DELETE FROM "UserCosmetic" uc
    USING "MembershipBadgeRefund" refund
    WHERE uc."userId" = refund."userId"
      AND uc."cosmeticId" = ANY(refund."cosmeticIds")
      AND uc."claimKey" = 'claimed'
      -- From the member's first refunded period: with two refunds, a badge the first one left because
      -- the other membership earned it too was obtained before the second period. The minute is for
      -- the clocks: Stripe's for the period, ours for obtainedAt.
      AND uc."obtainedAt" >= (
        SELECT MIN(r."periodStart")
        FROM "MembershipBadgeRefund" r
        WHERE r."userId" = refund."userId"
      ) - interval '1 minute'
      AND uc."obtainedAt" < refund."createdAt"
      AND (${invoiceId}::text IS NULL OR refund."invoiceId" = ${invoiceId}::text)
    RETURNING uc."userId", uc."equippedAt", uc."equippedToId"
  `;
  await refreshUserCosmeticCacheForRemoved(removed);
  await queueWornCosmeticsUpdate(wornUserIds(removed));
}

/**
 * Records that a card membership invoice was fully refunded and takes off the badges its period
 * delivered. Does nothing for an invoice that sold no membership period.
 *
 * The plan and period come from the invoice: the subscription may have renewed, changed plan or
 * been deleted since. Safe to repeat: the first run's time and badge ids are kept.
 */
export async function refundMembershipBadges({
  stripe,
  invoiceId,
}: {
  stripe: Stripe;
  invoiceId: string;
}) {
  const invoice = await stripe.invoices.retrieve(invoiceId);
  const subscriptionId = idOf(invoice.subscription);
  const customerId = idOf(invoice.customer);
  if (!subscriptionId || !customerId) return;

  // As in manageInvoicePaid: the plan that was paid for is the non-proration line.
  const lines = invoice.lines.data.filter((l) => !l.proration && l.amount > 0);
  const products = await dbRead.product.findMany({
    where: { id: { in: lines.flatMap((l) => idOf(l.price?.product) ?? []) } },
    select: { id: true, metadata: true },
  });
  const line = lines.find((l) =>
    products.some(
      (p) =>
        p.id === idOf(l.price?.product) &&
        !!(p.metadata as Record<string, unknown> | null)?.[env.TIER_METADATA_KEY]
    )
  );
  const user = await dbRead.user.findUnique({ where: { customerId }, select: { id: true } });
  if (!line || !user) return;

  const productId = idOf(line.price?.product);
  const yearly = line.price?.recurring?.interval === 'year';
  const periodStart = new Date(line.period.start * 1000);
  const periodEnd = new Date(line.period.end * 1000);

  // Before the removal, so a delivery that starts from here on already skips the period.
  await dbWrite.$executeRaw`
    INSERT INTO "MembershipBadgeRefund" ("invoiceId", "userId", "subscriptionId", "periodStart")
    VALUES (${invoiceId}, ${user.id}, ${subscriptionId}, ${periodStart}::timestamp)
    ON CONFLICT ("invoiceId") DO NOTHING
  `;

  // A monthly card delivers the badge of the month its period starts in, a yearly one also those of
  // the months after. Stored, so a repeat does not judge a later purchase.
  await dbWrite.$executeRaw`
    UPDATE "MembershipBadgeRefund" refund
    SET "cosmeticIds" = ARRAY(
      SELECT c.id
      FROM "Cosmetic" c
      JOIN "Product" badge ON badge.id = c."productId"
      JOIN "Product" paid ON paid.id = ${productId}
      WHERE c.source = 'Membership'
        AND c.type = 'Badge'
        AND badge.provider = paid.provider
        AND (
          badge.id = paid.id
          OR (badge.metadata->>'level')::int <= (paid.metadata->>'level')::int
        )
        AND c."availableEnd"::date >= refund."periodStart"::date
        AND c."availableStart"::date <= CASE
          WHEN ${yearly}::boolean
            THEN LEAST(refund."createdAt"::date, ${periodEnd}::timestamp::date - 1)
          ELSE refund."periodStart"::date
        END
        -- Also earned by another paid period, of this membership or another one. From the history:
        -- the live row forgets earlier plans.
        AND NOT EXISTS (
          SELECT 1
          FROM "CustomerSubscriptionHistory" other
          JOIN "Product" op ON op.id = other."productId"
          LEFT JOIN "Price" price ON price.id = other."priceId"
          CROSS JOIN LATERAL (
            SELECT CASE
              WHEN price."interval" = 'year' THEN interval '1 year'
              ELSE interval '1 month'
            END AS length
          ) plan
          -- The last period it started by the end of the badge's month.
          CROSS JOIN LATERAL (
            SELECT other."currentPeriodStart" - k * plan.length AS start, k
            FROM generate_series(0, 120) k
            WHERE (other."currentPeriodStart" - k * plan.length)::date <= c."availableEnd"::date
            ORDER BY k
            LIMIT 1
          ) period
          WHERE other."userId" = refund."userId"
            AND op.provider = badge.provider
            AND (
              op.id = badge.id
              OR (op.metadata->>'level')::int >= (badge.metadata->>'level')::int
            )
            -- Never paid: a declined first payment. The history closes it as canceled, within the
            -- day Stripe keeps it open.
            AND other.status NOT IN ('incomplete', 'incomplete_expired')
            AND NOT COALESCE(
              other."closedReason" IN ('removed', 'replaced')
                AND other."closedAt" < other."startedAt" + interval '1 day',
              false
            )
            AND other."startedAt"::date <= c."availableEnd"::date
            AND CASE
              -- Nothing is delivered on a membership's last day. A restarted one keeps the endedAt
              -- of its earlier run, so that only counts on an ended row, after its start.
              WHEN price."interval" = 'year' THEN LEAST(
                other."currentPeriodEnd",
                other."closedAt",
                CASE
                  WHEN other.status = 'canceled' AND other."endedAt" >= other."startedAt"
                    THEN other."endedAt"
                END
              )::date > c."availableStart"::date
              ELSE period.start::date >= c."availableStart"::date
            END
            -- Unless that period was refunded, which also rules out the one refunded now. Counted
            -- back from a later period, the date can be up to 3 days off after a short month.
            AND NOT EXISTS (
              SELECT 1
              FROM "MembershipBadgeRefund" r
              WHERE r."subscriptionId" = other."subscriptionId"
                AND (
                  r."periodStart" = period.start
                  OR (
                    period.k > 0
                    AND r."periodStart"::time = period.start::time
                    AND r."periodStart" BETWEEN period.start - interval '3 days'
                      AND period.start + interval '3 days'
                  )
                  -- Free days from a moderator move the renewal date, so the period counted back
                  -- is not one that was paid for. It is the refunded one if that began in the badge's
                  -- month, or for a yearly plan if the two overlap. Not for a row the history was
                  -- seeded with: its start is the subscription's, not the plan's.
                  OR (
                    r."periodStart" >= other."startedAt" - interval '1 minute'
                    AND r."periodStart" < other."currentPeriodStart"
                    AND other."createdAt" < other."startedAt" + interval '1 day'
                    AND r."periodStart"::date <= c."availableEnd"::date
                    AND CASE
                      WHEN price."interval" = 'year'
                        THEN r."periodStart" + plan.length - interval '3 days' > period.start
                          AND period.start + plan.length - interval '3 days' > r."periodStart"
                      ELSE r."periodStart"::date >= c."availableStart"::date
                    END
                  )
                )
            )
        )
    )
    WHERE refund."invoiceId" = ${invoiceId}
      AND refund."cosmeticIds" IS NULL
  `;

  await removeRefundedMembershipBadges(invoiceId);
}
