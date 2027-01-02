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
      -- The period start is Stripe's clock and obtainedAt ours.
      AND uc."obtainedAt" >= refund."periodStart" - interval '1 minute'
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
        -- Also earned by another membership, or by another plan on this one. From the history: the
        -- live row forgets earlier plans.
        AND NOT EXISTS (
          SELECT 1
          FROM "CustomerSubscriptionHistory" other
          JOIN "Product" op ON op.id = other."productId"
          LEFT JOIN "Price" price ON price.id = other."priceId"
          WHERE other."userId" = refund."userId"
            AND other.status NOT IN ('incomplete', 'incomplete_expired')
            AND op.provider = badge.provider
            AND (
              op.id = badge.id
              OR (op.metadata->>'level')::int >= (badge.metadata->>'level')::int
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
              -- A monthly one starts a period in every month from its first to its current.
              ELSE other."currentPeriodStart"::date >= c."availableStart"::date
            END
            -- Unless that one was refunded for the badge's month too. This also rules out the
            -- refunded membership itself, whose row was just written.
            AND NOT EXISTS (
              SELECT 1
              FROM "MembershipBadgeRefund" r
              WHERE r."subscriptionId" = other."subscriptionId"
                AND (
                  r."periodStart" = other."currentPeriodStart"
                  OR r."periodStart" >= other."startedAt" - interval '1 minute'
                )
                AND r."periodStart"::date <= c."availableEnd"::date
                AND (
                  r."periodStart"::date >= c."availableStart"::date
                  OR (
                    price."interval" = 'year'
                    AND (r."periodStart" + interval '1 year')::date > c."availableStart"::date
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
