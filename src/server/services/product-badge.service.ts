import { randomUUID } from 'crypto';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { submitWorkflow } from '@civitai/orchestration-client';
import type { ConvertImageStepTemplate, ResizeTransform } from '@civitai/orchestration-client';
import { dbRead, dbWrite } from '~/server/db/client';
import { subscriptionProductMetadataSchema } from '~/server/schema/subscriptions.schema';
import type {
  GetBadgeHistoryInput,
  GetProductsWithBadgesInput,
  UpsertProductBadgeInput,
} from '~/server/schema/product-badge.schema';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import { queueCosmeticPerceptualHash } from '~/server/services/cosmetic-phash.service';
import { registerMediaLocation } from '~/server/services/storage-resolver';
import { getEdgeUrl } from '~/client-utils/edge-url';
import {
  ImageIngestionUrlBlockedError,
  isAllowedImageScanUrl,
  normalizeImageScanUrl,
} from '~/server/utils/image-scan-url';
import { getImageUploadBackend } from '~/utils/s3-utils';
import { CosmeticSource, CosmeticType, PaymentProvider } from '~/shared/utils/prisma/enums';
import { outboundFetch } from '~/server/utils/fetch-timeout';
import { startOfDay } from '~/utils/date-helpers';

const BADGE_TARGET_SIZE = 200;

/**
 * A monthly badge is live on a UTC day when that day lies within its window by date, the way the
 * delivery jobs compare it (`::date` in deliverMonthlyCosmetics and deliver-purchased-cosmetics).
 * Windows open at a time of day (07:00-11:00 UTC), so a timestamp compare misses the 1st until then.
 */
function liveDay(now: Date) {
  const today = startOfDay(now, { utc: true });
  return { today, tomorrow: new Date(today.getTime() + 86_400_000) };
}

function liveBadgeWhere(now: Date) {
  const { today, tomorrow } = liveDay(now);
  return {
    AND: [
      { OR: [{ availableStart: null }, { availableStart: { lt: tomorrow } }] },
      { OR: [{ availableEnd: null }, { availableEnd: { gte: today } }] },
    ],
  };
}

export function isBadgeLive(
  badge: { availableStart: Date | null; availableEnd: Date | null },
  now: Date
) {
  const { today, tomorrow } = liveDay(now);
  return (
    (!badge.availableStart || badge.availableStart < tomorrow) &&
    (!badge.availableEnd || badge.availableEnd >= today)
  );
}

export const getProductsWithBadges = async (input: GetProductsWithBadgesInput) => {
  const products = await dbRead.product.findMany({
    where: {
      active: true,
      ...(input.name ? { name: { contains: input.name, mode: 'insensitive' as const } } : {}),
      ...(input.provider ? { provider: input.provider as any } : {}),
    },
    select: {
      id: true,
      name: true,
      provider: true,
      metadata: true,
    },
    orderBy: [{ provider: 'asc' }, { name: 'asc' }],
  });

  const productIds = products.map((p) => p.id);
  const latestBadges = productIds.length
    ? await dbRead.cosmetic.findMany({
        where: {
          productId: { in: productIds },
          type: CosmeticType.Badge,
        },
        orderBy: { availableStart: 'desc' },
        select: {
          id: true,
          name: true,
          data: true,
          productId: true,
          availableStart: true,
          availableEnd: true,
        },
      })
    : [];

  // The current badge is the one live today; next year's badges are loaded ahead and must not win
  // on being newest. Between windows, the newest one already started.
  const now = new Date();
  const badgeByProduct = new Map<string, (typeof latestBadges)[number]>();
  for (const badge of latestBadges) {
    if (badge.productId && !badgeByProduct.has(badge.productId) && isBadgeLive(badge, now))
      badgeByProduct.set(badge.productId, badge);
  }
  for (const badge of latestBadges) {
    if (
      badge.productId &&
      !badgeByProduct.has(badge.productId) &&
      (!badge.availableStart || badge.availableStart <= now)
    )
      badgeByProduct.set(badge.productId, badge);
  }

  return products.map((product) => {
    const meta = subscriptionProductMetadataSchema.safeParse(product.metadata);
    const badge = badgeByProduct.get(product.id);
    const badgeData = badge?.data as { url?: string; animated?: boolean } | null;

    return {
      id: product.id,
      name: product.name,
      provider: product.provider,
      tier: meta.success ? meta.data.tier : undefined,
      badgeType: meta.success ? meta.data.badgeType : undefined,
      currentBadge: badge
        ? {
            id: badge.id,
            name: badge.name,
            url: badgeData?.url ?? null,
            animated: badgeData?.animated ?? false,
            availableStart: badge.availableStart,
            availableEnd: badge.availableEnd,
          }
        : null,
    };
  });
};

export const getBadgeHistory = async ({ productId }: GetBadgeHistoryInput) => {
  const badges = await dbRead.cosmetic.findMany({
    where: {
      productId,
      type: CosmeticType.Badge,
    },
    orderBy: { availableStart: 'desc' },
    select: {
      id: true,
      name: true,
      data: true,
      availableStart: true,
      availableEnd: true,
      createdAt: true,
    },
  });

  return badges.map((badge) => {
    const badgeData = badge.data as { url?: string; animated?: boolean } | null;
    return {
      id: badge.id,
      name: badge.name,
      url: badgeData?.url ?? null,
      animated: badgeData?.animated ?? false,
      availableStart: badge.availableStart,
      availableEnd: badge.availableEnd,
      createdAt: badge.createdAt,
    };
  });
};

/**
 * Run an uploaded badge image through the orchestrator's convertImage workflow
 * to produce a 200x200 webp. Source must be square (1:1) — the orchestrator's
 * resize transform preserves aspect ratio. Returns the new Cloudflare image id.
 * If width/height are already 200x200 (or unknown and equal to the target),
 * the original id is returned unchanged.
 *
 * 🔴 THROWS `ImageIngestionUrlBlockedError` for a `url` off the image-scan allowlist — on
 * EVERY path, including the already-target-size one that returns the id unchanged. Callers
 * relying on "returned unchanged" must handle a rejection: the allowlist check deliberately
 * precedes that short-circuit, because `width`/`height` are caller input and a guard a
 * request field can step around is not a guard (see the note on the check itself).
 */
export const resizeBadgeImage = async ({
  url,
  width,
  height,
}: {
  url: string;
  width?: number;
  height?: number;
}): Promise<string> => {
  // 🔴 Same SSRF boundary as `createImageIngestionRequest`: this hands the orchestrator a
  // caller-supplied URL it fetches from inside our network. The rung here is
  // `moderatorProcedure` (product-badge.router), so this is the narrowest of the funnels —
  // it is gated anyway, because "only moderators can reach it" is an argument about the
  // CURRENT router and not a property of this function.
  //
  // This THROWS rather than returning the url unchanged: returning it would hand an
  // un-resized, un-validated url straight into `upsertProductBadge`'s cosmetic `data.url`,
  // where the phash sweep would then replay it on a schedule.
  //
  // 🔴 IT MUST PRECEDE THE TARGET-SIZE SHORT-CIRCUIT BELOW, and for a while it did not.
  // `width`/`height` are CALLER INPUT (`product-badge.schema.ts` — both plain optional
  // positive ints), so `{ badgeUrl: 'https://evil.example/x.png', sourceWidth: 200,
  // sourceHeight: 200 }` took the early return and handed the url straight back — landing it
  // in `upsertProductBadge`'s cosmetic `data.url` and the phash sweep, i.e. EXACTLY the
  // outcome the paragraph above says this throw exists to prevent. A guard a request field
  // can step around is not a guard.
  if (!isAllowedImageScanUrl(url)) throw new ImageIngestionUrlBlockedError(url);

  // Already the target size ⇒ nothing to re-encode, so skip the orchestrator round-trip and
  // return the (now validated) url. This is a COST short-circuit, never a security one.
  if (width === BADGE_TARGET_SIZE && height === BADGE_TARGET_SIZE) return url;

  // The `url.startsWith('http') ? url : getEdgeUrl(url, …)` ternary this replaces was a
  // no-op (getEdgeUrl forwards a passthrough src on exactly that predicate) and a fourth
  // open-coded spelling of it. Submit the NORMALIZED form so the host validated above is
  // the host a downstream RFC-3986 client resolves.
  const sourceUrl = getEdgeUrl(normalizeImageScanUrl(url), { type: 'image' });

  const { data, error, response } = await submitWorkflow({
    client: internalOrchestratorClient,
    query: { wait: 30 },
    body: {
      tags: ['badge-resize'],
      currencies: [],
      steps: [
        {
          $type: 'convertImage',
          input: {
            image: sourceUrl,
            transforms: [{ type: 'resize', targetWidth: BADGE_TARGET_SIZE } as ResizeTransform],
            output: {
              format: 'webp',
              quality: 100,
              lossless: true,
              hideMetadata: false,
            },
          },
        } as ConvertImageStepTemplate,
      ],
    },
  });

  if (!data) {
    const message =
      typeof error === 'string' ? error : (error as any)?.detail ?? response?.statusText;
    throw new Error(`Badge resize failed: ${message ?? 'unknown error'}`);
  }

  // The orchestrator may return before the step finishes when wait=30 isn't
  // enough (e.g. animated sources). Treat anything other than `succeeded` as a
  // failure rather than reading garbage off `step.output`.
  const workflowStatus = (data as any)?.status as string | undefined;
  const step = (data.steps ?? [])[0] as any;
  const stepStatus = step?.status as string | undefined;
  if (workflowStatus && workflowStatus !== 'succeeded') {
    throw new Error(
      `Badge resize workflow did not complete (status: ${workflowStatus}${
        stepStatus ? `, step: ${stepStatus}` : ''
      })`
    );
  }
  if (stepStatus && stepStatus !== 'succeeded') {
    throw new Error(`Badge resize step did not complete (status: ${stepStatus})`);
  }
  const blobUrl: string | undefined = step?.output?.blob?.url;
  if (!blobUrl) throw new Error('Badge resize did not return an output blob');

  const blobResponse = await outboundFetch(blobUrl, { timeoutMs: 60_000 });
  if (!blobResponse.ok) {
    throw new Error(`Failed to download resized badge: ${blobResponse.status}`);
  }

  const buffer = Buffer.from(await blobResponse.arrayBuffer());
  const s3Key = randomUUID();
  const { s3, bucket, backend } = await getImageUploadBackend();
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: s3Key,
      Body: buffer,
      ContentType: blobResponse.headers.get('content-type') || 'image/webp',
    })
  );
  registerMediaLocation(s3Key, backend, buffer.length);

  return s3Key;
};

export const upsertProductBadge = async (input: UpsertProductBadgeInput) => {
  const {
    id,
    name,
    badgeUrl,
    animated,
    productIds,
    availableStart,
    availableEnd,
    sourceWidth,
    sourceHeight,
  } = input;

  if (availableEnd <= availableStart) {
    throw new Error('Available end date must be after start date');
  }

  // On edit, fetch the existing cosmetic up-front so we can skip the orchestrator
  // workflow when the badge image hasn't actually changed — otherwise saving
  // unrelated metadata (name, dates) would re-encode and re-upload the same
  // image, churning the stored UUID on every save.
  const existing = id
    ? await dbRead.cosmetic.findUnique({
        where: { id },
        select: { id: true, productId: true, data: true },
      })
    : null;
  if (id && !existing) throw new Error('Cosmetic not found');

  const existingUrl = (existing?.data as { url?: string } | null)?.url;
  const isUnchangedUrl = !!existingUrl && existingUrl === badgeUrl;
  // Normalize badge dimensions to 200x200 so the live UI stays consistent.
  // The convertImage workflow preserves all frames for animated sources by
  // default (maxFrames is unset), so animated badges flow through the same path.
  const resolvedBadgeUrl = isUnchangedUrl
    ? existingUrl
    : await resizeBadgeImage({
        url: badgeUrl,
        width: sourceWidth,
        height: sourceHeight,
      });

  const results = [];

  if (id) {
    const updated = await dbWrite.cosmetic.update({
      where: { id },
      data: {
        name,
        data: { url: resolvedBadgeUrl, animated },
        availableStart,
        availableEnd,
      },
    });

    if (!isUnchangedUrl) {
      queueCosmeticPerceptualHash({ id: updated.id, url: resolvedBadgeUrl });
    }
    results.push(updated);
  } else {
    // Create one cosmetic per product
    for (const productId of productIds) {
      const cosmetic = await dbWrite.cosmetic.create({
        data: {
          name,
          type: CosmeticType.Badge,
          source: CosmeticSource.Membership,
          permanentUnlock: true,
          data: { url: resolvedBadgeUrl, animated },
          productId,
          availableStart,
          availableEnd,
        },
      });

      queueCosmeticPerceptualHash({ id: cosmetic.id, url: resolvedBadgeUrl });
      results.push(cosmetic);
    }
  }

  // Sync each affected product's metadata.badge to the currently-active badge
  // cosmetic. Future-dated badges do NOT overwrite the live badge — they're
  // promoted on the UTC day their window opens by syncActiveBadgeMetadata via the
  // daily cron (see prepaid-membership-jobs).
  await syncActiveBadgeMetadata({ productIds });

  return results;
};

/**
 * For each given product (or all subscription products if omitted), set
 * Product.metadata.badge / badgeType to the badge cosmetic live today (UTC
 * date, as delivery grants it). Leaves metadata untouched when no badge is
 * active for a product so we don't blank out the live UI.
 */
export const syncActiveBadgeMetadata = async ({
  productIds,
}: {
  productIds?: string[];
} = {}) => {
  const activeBadges = await dbRead.cosmetic.findMany({
    where: {
      type: CosmeticType.Badge,
      productId: productIds ? { in: productIds } : { not: null },
      ...liveBadgeWhere(new Date()),
    },
    orderBy: { availableStart: 'desc' },
    select: { id: true, data: true, productId: true },
  });

  // Take the most recently-started active badge per product
  const byProduct = new Map<string, (typeof activeBadges)[number]>();
  for (const badge of activeBadges) {
    if (badge.productId && !byProduct.has(badge.productId)) {
      byProduct.set(badge.productId, badge);
    }
  }

  // Batch-fetch every product's metadata in one query (the daily cron runs
  // without `productIds`, so a per-product findUnique would be N+1).
  const productIdsToCheck = Array.from(byProduct.keys());
  const products = productIdsToCheck.length
    ? await dbRead.product.findMany({
        where: { id: { in: productIdsToCheck } },
        select: { id: true, metadata: true },
      })
    : [];

  // The Buzz catalog owns no badge cosmetics: its plan card shows the badge of the cash
  // product it was seeded from (civitai-<tier>, see seed-buzz-membership-products.sql), so
  // it follows that product's sync.
  const tierOf = (metadata: unknown) => (metadata as { tier?: string } | null)?.tier;
  const sourceTierOf = (p: (typeof products)[number]) => {
    const tier = tierOf(p.metadata);
    return p.id === `civitai-${tier}` ? tier : undefined;
  };
  const buzzVariants = products.some(sourceTierOf)
    ? (
        await dbRead.product.findMany({
          where: { provider: PaymentProvider.Civitai },
          select: { id: true, metadata: true },
        })
      ).filter((p) => {
        // Read inline: ~/shared/utils/buzz-membership pulls Buzz constants into this graph.
        const buzzPurchase = (p.metadata as { buzzPurchase?: unknown } | null)?.buzzPurchase;
        return buzzPurchase === true || buzzPurchase === 'true';
      })
    : [];

  const targets = products.flatMap((product) => {
    const badge = byProduct.get(product.id);
    if (!badge) return [];
    const tier = sourceTierOf(product);
    const variants = tier ? buzzVariants.filter((v) => tierOf(v.metadata) === tier) : [];
    return [product, ...variants].map((target) => ({ target, badge }));
  });

  let synced = 0;
  for (const { target, badge } of targets) {
    const productId = target.id;
    const badgeData = badge.data as { url?: string; animated?: boolean } | null;
    if (!badgeData?.url) continue;

    const existingMeta = (target.metadata as Record<string, unknown>) ?? {};
    const nextBadgeType = badgeData.animated ? 'animated' : 'static';

    if (existingMeta.badge === badgeData.url && existingMeta.badgeType === nextBadgeType) {
      continue;
    }

    await dbWrite.product.update({
      where: { id: productId },
      data: {
        metadata: {
          ...existingMeta,
          badge: badgeData.url,
          badgeType: nextBadgeType,
        },
      },
    });
    synced++;
  }

  return { synced };
};
