// Generates remix-visibility/: Node's answer to `placement.getRemixGalleryVisibility`, and the statements
// it sends, for the rows each fixture's primary and replica hold (DESIGN.md §25).
//
// What is real Node code and what is transcribed:
//   - real: msgpackr's module-level `pack` (the hosts cache entries), the repo's `superjson` and `devalue`
//     (the two response formats, devalue-body.mjs).
//   - transcribed: the statements (the Kysely reads of packages/civitai-db-queries as Kysely compiles
//     them; readHostImage and galleryHasEntries with the fragments they use, from remix-gallery.service.ts
//     and image-visibility.ts) and the value getRemixGalleryVisibility assembles (resolvePlacementSpaceFor,
//     getPlacementConfig, placementPriceRange, getCapTierViaKysely).
//
// Both transcriptions are checked against the running Node code in CI:
// src/server/services/__tests__/remix-gallery-visibility.feed-go-golden.test.ts runs the real service over
// each fixture's rows and requires the statements it sends (normalised, on the pool named) and the value
// it returns (superjson and devalue bytes) to equal the fixture's. internal/server/remixvisibility_golden_test.go
// requires feed-go's to equal them too, except the statements marked `nodeOnly` (the reserved free-slot
// counts, which Node reads for every caller and shows to one: feed-go reads them only for that one).
//
//   TZ=UTC GOLDEN_NODE_MODULES=<clone>/node_modules node apps/feed-go/testdata/golden/gen-remix-visibility.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep, packMarked } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'remix-visibility');
const superjson = (await importDep('superjson')).default;

class B {
  args = [];
  arg(v) {
    this.args.push(v);
    return `$${this.args.length}`;
  }
}
const SURFACE = 'remixGallery';
const TARGET_TYPE = 'image';
const NSFW_FLAG = 60;
const MINOR_MAX = 2;
const DEFAULT_RULE = 'atOrBelow';
const HOSTS_KEY = 'packed:caches:remix-gallery-hosts';
const CACHED_AT = '2026-12-03T11:00:00.000Z';

// ---- the Kysely statements ----------------------------------------------------------------------

const targetStatement = (id) => ({
  sql: `select "Image"."id", "Image"."userId", "Image"."postId", "Image"."type", "User"."username" from "Image" left join "User" on "User"."id" = "Image"."userId" where "Image"."id" = $1`,
  args: [id],
});
function spacesStatement(levels) {
  const b = new B();
  const s = b.arg(SURFACE);
  const ors = levels
    .map(([type, id]) => `("entityType" = ${b.arg(type)} and "entityId" = ${b.arg(id)})`)
    .join(' or ');
  return {
    sql: `select "entityType", "mode", "price", "freeSlots", "settings" from "PlacementSpace" where "surface" = ${s} and (${ors})`,
    args: b.args,
  };
}
const configStatement = () => ({
  sql: `select "KeyValue"."key", "KeyValue"."value" from "KeyValue" where "KeyValue"."key" = $1`,
  args: ['placement:config'],
});
const scoreStatement = (id) => ({
  sql: `select floor((meta -> 'scores' ->> 'total')::numeric)::int as "score" from "User" where "id" = $1`,
  args: [id],
});
const subscriptionsStatement = (id) => ({
  sql: `select "s"."id", "s"."status", "s"."cancelAtPeriodEnd", "s"."cancelAt", "s"."canceledAt", "s"."currentPeriodStart", "s"."currentPeriodEnd", "s"."createdAt", "s"."endedAt", "s"."metadata", "s"."buzzType", "product"."id" as "productId", "product"."name" as "productName", "product"."description" as "productDescription", "product"."metadata" as "productMetadata", "product"."provider" as "productProvider", "product"."active" as "productActive", "price"."id" as "priceId", "price"."unitAmount" as "priceUnitAmount", "price"."interval" as "priceInterval", "price"."intervalCount" as "priceIntervalCount", "price"."currency" as "priceCurrency", "price"."active" as "priceActive" from "CustomerSubscription" as "s" inner join "Product" as "product" on "product"."id" = "s"."productId" inner join "Price" as "price" on "price"."id" = "s"."priceId" where "s"."userId" = $1 and "s"."status" not in ($2, $3, $4, $5)`,
  args: [id, 'canceled', 'incomplete_expired', 'past_due', 'unpaid'],
});
function reservedStatement(id, waiver) {
  const base = `select count(*) as "count" from "Placement" where "surface" = $1 and "targetType" = $2 and "targetId" = $3 and "free" = $4 and "status" in ($5, $6)`;
  const args = [SURFACE, TARGET_TYPE, id, true, 'pending', 'approved'];
  return waiver
    ? { sql: `${base} and "data"->>$7 = $8`, args: [...args, 'waiver', waiver] }
    : { sql: base, args };
}
const pendingStatement = (id, viewerId) => ({
  sql: `select "Placement"."id", "Placement"."amount", "Placement"."free", "Placement"."data", "Placement"."createdAt", "Placement"."expiresAt" from "Placement" where "Placement"."surface" = $1 and "Placement"."targetType" = $2 and "Placement"."targetId" = $3 and "Placement"."placerId" = $4 and "Placement"."status" = $5 order by "Placement"."createdAt" asc limit $6`,
  args: [SURFACE, TARGET_TYPE, id, viewerId, 'pending', 10],
});

// ---- the Prisma.sql statements ------------------------------------------------------------------

const hostIsMinor = (alias) => {
  const t = `"${alias}"`;
  return `((${t}.minor OR ${t}."acceptableMinor" OR ${t}."needsReview" = 'minor') IS TRUE)`;
};
const imageNotRestricted = (b) =>
  `((i."nsfwLevel" & ${b.arg(NSFW_FLAG)}) = 0 OR NOT i."modelRestricted")`;
const ingestion = (b, v) => `${b.arg(v)}::"ImageIngestionStatus"`;
const imageReviewed = (b, alias) => {
  const t = `"${alias}"`;
  return `(
    ${t}."ingestion" = ${ingestion(b, 'Scanned')}
    OR (
      ${t}."nsfwLevelLocked" = TRUE
      AND ${t}."ingestion" NOT IN (${ingestion(b, 'Blocked')}, ${ingestion(b, 'NotFound')})
      AND NOT (
        ${t}."ingestion" = ${ingestion(b, 'Error')}
        AND (
          COALESCE(${t}."metadata"->>'nsfwLevelReason', '') = ${b.arg('Knights Vote')}
          OR (
  COALESCE(${t}."scanJobs"->'error'->>'failureClass', '') = ${b.arg('permanent')}
  OR COALESCE(${t}."scanJobs"->'lastFailure'->>'failureClass', '') = ${b.arg('permanent')}
  OR COALESCE(${t}."scanJobs"->'permanentFailure' = 'true'::jsonb, FALSE)
)
        )
      )
    )
  )`;
};
const hasBlockMarker = (b, alias) => {
  const t = `"${alias}"`;
  return `(
    ${t}."ingestion" = ${ingestion(b, 'Blocked')}
    OR ${t}."nsfwLevel" = ${b.arg(32)}
    OR ${t}."blockedFor" IS NOT NULL
  )`;
};
const hostIsShowable = (b) => `((
    "i"."needsReview" IS NULL
    AND ${imageReviewed(b, 'i')}
    AND NOT ${hasBlockMarker(b, 'i')}
    AND NOT "i"."tosViolation"
    AND "i"."nsfwLevel" != ${b.arg(32)}
    AND ${imageNotRestricted(b)}
  ) IS TRUE)`;
function hostImageStatement(id) {
  const b = new B();
  const sql = `
    SELECT i."nsfwLevel", ${hostIsMinor('i')} AS minor, ${hostIsShowable(b)} AS showable
    FROM "Image" i WHERE i.id = ${b.arg(id)}
  `;
  return { sql, args: b.args };
}
const minorHostCeiling = (b, host) => `
        AND (
          i."nsfwLevel" <= ${b.arg(MINOR_MAX)}
          OR NOT EXISTS (
            SELECT 1 FROM "Image" h WHERE h.id = ${host()} AND ${hostIsMinor('h')}
          )
        )`;
const hostContentBand = (b, host) => `
        AND (
          COALESCE(
            (SELECT s.settings ->> 'contentRule' FROM "PlacementSpace" s
              WHERE s.surface = ${b.arg(SURFACE)} AND s."entityType" = 'image'
                AND s."entityId" = ${host()}),
            (SELECT s.settings ->> 'contentRule' FROM "PlacementSpace" s
              JOIN "Image" hp ON hp.id = ${host()}
              WHERE s.surface = ${b.arg(SURFACE)} AND s."entityType" = 'post'
                AND s."entityId" = hp."postId"),
            (SELECT s.settings ->> 'contentRule' FROM "PlacementSpace" s
              JOIN "Image" hu ON hu.id = ${host()}
              WHERE s.surface = ${b.arg(SURFACE)} AND s."entityType" = 'user'
                AND s."entityId" = hu."userId"),
            ${b.arg(DEFAULT_RULE)}
          ) = 'any'
          OR i."nsfwLevel" <= (SELECT h."nsfwLevel" FROM "Image" h WHERE h.id = ${host()})
        )`;
const entryIsVisible = (b, levels, host) => {
  const availability = b.arg('Private');
  const lv = b.arg(levels);
  return `
        AND pl.status = 'approved'
        AND p."publishedAt" IS NOT NULL
        AND p."publishedAt" < now()
        AND p."availability" != ${availability}::"Availability"
        AND i.ingestion = 'Scanned'
        AND i."needsReview" IS NULL
        AND NOT i."tosViolation"
        AND NOT i.minor
        AND NOT i."acceptableMinor"
        AND NOT i.poi
        AND (i."nsfwLevel" & ${lv}) != 0
        AND i."nsfwLevel" != 0
        AND ${imageNotRestricted(b)}${minorHostCeiling(b, host)}${hostContentBand(b, host)}`;
};
function hasEntriesStatement(id, levels) {
  const b = new B();
  const sql = `
    SELECT EXISTS (
      SELECT 1
      FROM "Placement" pl
      JOIN "Image" i ON i.id = (pl.data ->> 'imageId')::int
      LEFT JOIN "Post" p ON p.id = i."postId"
      WHERE pl.surface = ${b.arg(SURFACE)}
        AND pl."targetType" = ${b.arg(TARGET_TYPE)}
        AND pl."targetId" = ${b.arg(id)}${entryIsVisible(b, levels, () => b.arg(id))}
    ) AS "exists"
  `;
  return { sql, args: b.args };
}

// ---- the router's host check (assertImageMediaVisible, image-media-visibility.ts) -----------------

// assertImageVisibleToViewer's statement (image-visibility.service.ts, through Kysely on the replica)
// for a viewer who is not a moderator: `{ id, userId, isModerator: false, music: false,
// ownerKeepsBlockedRow: true }`. Signed out, `userId` is undefined: the viewer clauses take their
// signed-out shape and every `userId` value is bound as undefined (null here, as pg sends it).
function hostVisibleStatement(id, viewerId) {
  const b = new B();
  const v = viewerId ?? null;
  const signedIn = viewerId != null;
  const you = () => b.arg(v);
  const sql = `
    SELECT i.id, i."userId", i."nsfwLevel", i."postId", i.ingestion::text AS ingestion,
      i."blockedFor", NULL::boolean AS "visibleSignedOut"
    FROM "Image" i
    LEFT JOIN "Post" p ON p.id = i."postId"
    WHERE i.id = ${b.arg(
      id
    )} AND (NOT EXISTS (SELECT 1 FROM "CsamReportListedImage" nl_li WHERE nl_li."imageIdNum" = i.id)) AND (i."needsReview" IS NULL AND ${imageReviewed(
    b,
    'i'
  )} OR i."userId" = ${you()}) AND (
      p."publishedAt" < now()
      OR p."userId" = ${you()}

      OR (i."postId" IS NULL AND i."userId" = ${you()})
      OR (i."postId" IS NULL AND EXISTS (
        SELECT 1 FROM "Article" a
        WHERE (a."coverId" = i.id OR a."bannerId" = i.id)
          AND a.status = 'Published'
          AND a."publishedAt" IS NOT NULL
          AND a.ingestion = 'Scanned'
          AND (a.availability != 'Private' OR a."userId" = ${you()})
      ))
      OR (i."postId" IS NULL AND (
        EXISTS (
          SELECT 1 FROM "ImageConnection" ic
          JOIN "Bounty" b ON b.id = ic."entityId"
          WHERE ic."imageId" = i.id
            AND ic."entityType" = 'Bounty'
            AND (b.availability != 'Private' OR b."userId" = ${you()})
        )
        OR EXISTS (
          SELECT 1 FROM "ImageConnection" ic
          JOIN "BountyEntry" be ON be.id = ic."entityId"
          JOIN "Bounty" b ON b.id = be."bountyId"
          WHERE ic."imageId" = i.id
            AND ic."entityType" = 'BountyEntry'
            AND (b.availability != 'Private' OR b."userId" = ${you()})
        )
      ))

    ) AND (i."postId" IS NULL OR p."availability" != 'Private' OR p."userId" = ${you()}) AND ${
    signedIn
      ? `("p"."userId" = ${you()} OR NOT EXISTS (
    SELECT 1 FROM "ModelVersion" pmv
    JOIN "Model" pm ON pm.id = pmv."modelId"
    WHERE pmv.id = "p"."modelVersionId" AND NOT ("pm".poi IS NOT TRUE OR "pm"."userId" = ${you()})
  ))`
      : `NOT EXISTS (
    SELECT 1 FROM "ModelVersion" pmv
    JOIN "Model" pm ON pm.id = pmv."modelId"
    WHERE pmv.id = "p"."modelVersionId" AND NOT ("pm".poi IS NOT TRUE)
  )`
  } AND (i."nsfwLevel" != ${b.arg(
    32
  )} OR i."userId" = ${you()}) AND (i."nsfwLevel" != 0 OR i."userId" = ${you()}) AND ${
    signedIn
      ? `(i."acceptableMinor" = FALSE OR i."userId" = ${you()})`
      : `(i."acceptableMinor" = FALSE)`
  } AND (i."needsReview" IS NULL OR i."needsReview" NOT IN (${b.arg('csam')},${b.arg(
    'minor'
  )})) AND ${
    signedIn
      ? `(NOT ((COALESCE(i."minor", FALSE)) AND (i."nsfwLevel" IS NULL OR i."nsfwLevel" = 0 OR i."nsfwLevel" >= ${b.arg(
          4
        )})) OR i."userId" = ${you()})`
      : `(NOT ((COALESCE(i."minor", FALSE)) AND (i."nsfwLevel" IS NULL OR i."nsfwLevel" = 0 OR i."nsfwLevel" >= ${b.arg(
          4
        )})))`
  } AND ${
    signedIn ? `(i."blockedFor" IS NULL OR i."userId" = ${you()})` : `(i."blockedFor" IS NULL)`
  } AND ${
    signedIn
      ? `((i."nsfwLevel" & ${b.arg(
          NSFW_FLAG
        )}) = 0 OR NOT i."modelRestricted" OR i."userId" = ${you()})`
      : `((i."nsfwLevel" & ${b.arg(NSFW_FLAG)}) = 0 OR NOT i."modelRestricted")`
  } AND NOT ((EXISTS (SELECT 1 FROM "ServiceDealFileEntry" d WHERE d."imageId" = "i"."id") OR EXISTS (SELECT 1 FROM "ServiceDealFile" d WHERE d."imageId" = "i"."id") OR EXISTS (SELECT 1 FROM "Image" si WHERE si.id = "i"."id" AND (EXISTS (SELECT 1 FROM "ServiceDealFileEntry" d WHERE d."scanKey" = si.url) OR EXISTS (SELECT 1 FROM "ServiceDealFile" d WHERE d."scanKey" = si.url)))) OR EXISTS (SELECT 1 FROM "ServiceDealReviewImage" ri WHERE ri."imageId" = "i"."id")) AND ${
    signedIn ? `(i."type" != 'audio' OR i."userId" = ${you()})` : `i."type" != 'audio'`
  }
  `;
  return { sql, args: b.args };
}

// The same statement for a moderator (`isModerator: true`: the report-listed rule and what the CSAM
// review withholds, nothing else; `music` is on for a moderator, so no songs clause). feed-go never sends
// it (a moderator is handed back before anything is read): Node's own text, written down from the
// running code (`imageVisibilityConditions({ userId, isModerator: true, music: true,
// ownerKeepsBlockedRow: true })` through Kysely's compiler); the Node golden test recomputes it.
const MODERATOR_HOST_VISIBLE_SQL =
  '\n    SELECT i.id, i."userId", i."nsfwLevel", i."postId", i.ingestion::text AS ingestion,\n      i."blockedFor", NULL::boolean AS "visibleSignedOut"\n    FROM "Image" i\n    LEFT JOIN "Post" p ON p.id = i."postId"\n    WHERE i.id = $1 AND (NOT EXISTS (SELECT 1 FROM "CsamReportListedImage" nl_li WHERE nl_li."imageIdNum" = i.id)) AND NOT COALESCE((\n    (\n    COALESCE((i."needsReview" = \'csam\' OR EXISTS (\n      SELECT 1 FROM unnest(string_to_array(i."blockedFor", \',\')) AS mw_reason(value)\n      WHERE lower(btrim(mw_reason.value)) = \'csam\'\n    )), false)\n    OR EXISTS (\n      SELECT 1 FROM unnest(string_to_array(i."blockedFor", \',\')) AS mw_reason(value)\n      WHERE lower(btrim(mw_reason.value)) = \'csam\'\n    )\n    OR (\n    EXISTS (\n      SELECT 1 FROM "BlockedImage" sb WHERE sb.hash = i."pHash" AND sb.reason = \'CSAM\'\n    )\n    OR EXISTS (\n      SELECT 1 FROM "ScanLabelItem" si\n      WHERE si."imageId" = i.id AND (\n        false\n        OR EXISTS (\n          SELECT 1 FROM "ScanLabelVote" sv WHERE sv."itemId" = si.id AND sv.reason = \'csam-realistic\'\n        )\n      )\n    )\n  )\n  )\n    OR EXISTS (\n      SELECT 1 FROM "Image" mw WHERE mw.url = i."url" AND mw.id <> i.id AND (\n    COALESCE((mw."needsReview" = \'csam\' OR EXISTS (\n      SELECT 1 FROM unnest(string_to_array(mw."blockedFor", \',\')) AS mw_reason(value)\n      WHERE lower(btrim(mw_reason.value)) = \'csam\'\n    )), false)\n    OR EXISTS (\n      SELECT 1 FROM unnest(string_to_array(mw."blockedFor", \',\')) AS mw_reason(value)\n      WHERE lower(btrim(mw_reason.value)) = \'csam\'\n    )\n    OR (\n    EXISTS (\n      SELECT 1 FROM "BlockedImage" sb WHERE sb.hash = mw."pHash" AND sb.reason = \'CSAM\'\n    )\n    OR EXISTS (\n      SELECT 1 FROM "ScanLabelItem" si\n      WHERE si."imageId" = mw.id AND (\n        false\n        OR EXISTS (\n          SELECT 1 FROM "ScanLabelVote" sv WHERE sv."itemId" = si.id AND sv.reason = \'csam-realistic\'\n        )\n      )\n    )\n  )\n  )\n    )\n    OR (\n    EXISTS (SELECT 1 FROM "Image" rl_i WHERE rl_i.url = i."url" AND rl_i.id = ANY(ARRAY(SELECT CASE WHEN rl_ids."imageId" ~ \'^[0-9]{1,18}$\' THEN (rl_ids."imageId")::bigint END\n  FROM "CsamReportListedImage" rl_ids)))\n    OR EXISTS (\n      SELECT 1 FROM "ImageCdnModeratorDelete" rl_d\n      WHERE rl_d.url = i."url" AND rl_d."imageId" = ANY(ARRAY(SELECT CASE WHEN rl_ids."imageId" ~ \'^[0-9]{1,18}$\' THEN (rl_ids."imageId")::bigint END\n  FROM "CsamReportListedImage" rl_ids))\n    )\n    OR EXISTS (\n      SELECT 1 FROM "Image" rl_p\n      -- ARRAY(...) is uncorrelated, so it is computed once per statement, not per outer row.\n      WHERE rl_p.url = i."url" AND rl_p."pHash" = ANY(ARRAY(\n        SELECT rl_x."pHash" FROM "Image" rl_x\n        WHERE rl_x.id IN (SELECT CASE WHEN rl_ids."imageId" ~ \'^[0-9]{1,18}$\' THEN (rl_ids."imageId")::bigint END\n  FROM "CsamReportListedImage" rl_ids) AND rl_x."pHash" IS NOT NULL\n      ))\n    )\n  )\n    OR EXISTS (\n    SELECT 1 FROM "ImageCdnModeratorDelete" hd\n    WHERE hd.url = i."url" AND hd."csamReview"\n      AND NOT EXISTS (\n    SELECT 1 FROM "CsamReport" cc\n    WHERE (cc."userId" = hd."userId" OR cc.details ->> \'secondaryUserId\' = (hd."userId")::text)\n      AND cc."reportSentAt" IS NOT NULL AND COALESCE((cc.details ->> \'evidenceVerifiedAt\') ~ \'^[0-9]{4}-[0-9]{2}-[0-9]{2}T\', false)\n      AND cc.images @> jsonb_build_array(jsonb_build_object(\'id\', hd."imageId"))\n  )\n  )\n  ), true)\n  ';
const moderatorHostVisibleStatement = (id) => ({ sql: MODERATOR_HOST_VISIBLE_SQL, args: [id] });

// countListablePendingSubmissions (remix-gallery.service.ts, Prisma on the replica): the owner's
// pending count. feed-go never sends it (the owner is handed back).
const ownerPendingCountStatement = (id, ownerId) => {
  const b = new B();
  const listable = (image) => `
  EXISTS (
    SELECT 1
    FROM "Image" i
    JOIN "Post" p ON p.id = i."postId"
    WHERE i.id = ${image}
      AND p."publishedAt" IS NOT NULL
      AND i.ingestion = 'Scanned'
      AND NOT i."tosViolation"
      AND NOT i.minor
      AND NOT i.poi
  )`;
  const sql = `
    SELECT count(*)::int AS count
    FROM "Placement" pl
    WHERE pl.surface = ${b.arg(SURFACE)}
      AND pl."targetType" = ${b.arg(TARGET_TYPE)}
      AND pl."targetId" = ${b.arg(id)}
      AND pl."ownerId" = ${b.arg(ownerId)}
      AND pl.status = 'pending'
      AND ${listable(`(pl.data ->> 'imageId')::int`)}
      AND ${listable(`pl."targetId"`)}
      AND
  EXISTS (
    SELECT 1
    FROM "Image" si
    WHERE si.id = (pl.data ->> 'imageId')::int
      AND ((si."nsfwLevel" & ${b.arg(
        NSFW_FLAG
      )}) = 0 OR NOT si."modelRestricted" OR si."userId" = ${b.arg(ownerId)})
  )
  `;
  return { sql, args: b.args };
};

// ---- the value (resolvePlacementSpaceFor, getPlacementConfig, placementPriceRange, the router) -----

const PRICE_TIERS = [
  { minScore: 0, caps: { free: 100, bronze: 200, silver: 300, gold: 500 } },
  { minScore: 10_000, caps: { free: 250, bronze: 500, silver: 750, gold: 1_000 } },
  { minScore: 25_000, caps: { free: 500, bronze: 1_000, silver: 1_500, gold: 2_500 } },
  { minScore: 100_000, caps: { free: 1_000, bronze: 2_000, silver: 3_000, gold: 5_000 } },
];
const SLOT_TIERS = [
  { minScore: 0, caps: { free: 1, bronze: 2, silver: 3, gold: 4 } },
  { minScore: 10_000, caps: { free: 2, bronze: 3, silver: 4, gold: 6 } },
  { minScore: 25_000, caps: { free: 3, bronze: 4, silver: 6, gold: 8 } },
  { minScore: 100_000, caps: { free: 4, bronze: 6, silver: 8, gold: 10 } },
];
const usable = (tiers, fallback) => (tiers?.some((t) => t.minScore === 0) ? tiers : fallback);
const tierCap = (score, tier, tiers) =>
  [...tiers]
    .sort((a, b) => a.minScore - b.minScore)
    .reduce((best, c) => (Math.max(score, 0) >= c.minScore ? c : best), null)?.caps[tier] ?? 0;
const declineFeeAmount = (amount, rate) => {
  if (rate <= 0 || amount <= 0) return 0;
  const exact = Math.round(amount * rate * 1e4) / 1e4;
  return Math.min(amount, Math.max(1, Math.floor(exact)));
};

/** The fixture's `config` is the parsed row (`valid: false` reads as `{}`, as a refused safeParse does). */
function configFor(spec) {
  const c = spec.config?.valid ? spec.config.value : {};
  const rate = c.declineFeeRates?.[SURFACE];
  const shares = c.approvalShares?.[SURFACE] ?? {};
  const use = (v) => (typeof v === 'number' && v >= 0 && v <= 1 ? v : 0);
  let seller = use(shares.seller);
  let platform = use(shares.platform);
  if (seller + platform > 0.5) [seller, platform] = [0, 0];
  return {
    rate: Math.min(Math.max(typeof rate === 'number' ? rate : 0.3, 0.05), 0.5),
    priceTiers: usable(c.priceCapTiersBySurface?.[SURFACE] ?? c.priceCapTiers, PRICE_TIERS),
    slotTiers: usable(c.freeSlotTiersBySurface?.[SURFACE] ?? c.freeSlotTiers, SLOT_TIERS),
    seller,
    platform,
  };
}

const ORDER = ['free', 'founder', 'bronze', 'silver', 'gold'];
function capTier(subs) {
  const good = subs.filter(
    (s) =>
      !s.metadata?.renewalEmailSent &&
      !['incomplete', 'incomplete_expired', 'past_due', 'unpaid'].includes(s.status)
  );
  const best = good.reduce(
    (h, c) =>
      !h || ORDER.indexOf(c.productMetadata.tier) > ORDER.indexOf(h.productMetadata.tier) ? c : h,
    null
  );
  const tier = best?.productMetadata.tier;
  return ['bronze', 'silver', 'gold'].includes(tier) ? tier : 'free';
}

function subscriptionRow(s, i) {
  return {
    id: `sub_${i}`,
    status: s.status,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    canceledAt: null,
    currentPeriodStart: '2026-11-01T00:00:00.000Z',
    currentPeriodEnd: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    endedAt: null,
    metadata: s.metadata ?? {},
    buzzType: 'yellow',
    productId: `prod_${i}`,
    productName: 'Membership',
    productDescription: null,
    productMetadata: s.productMetadata,
    productProvider: 'Paddle',
    productActive: true,
    priceId: `price_${i}`,
    priceUnitAmount: 1000,
    priceInterval: 'month',
    priceIntervalCount: 1,
    priceCurrency: 'USD',
    priceActive: true,
  };
}

// ---- the fixtures ---------------------------------------------------------------------------------

const specs = [
  {
    // Signed out on red, every default: no space row, no config row, no score, no subscription. Not in
    // the hosts cache as having entries (a notFound marker): no entries statement. The reserved count
    // Node reads (one free slot) is not shown to a signed-out viewer.
    name: 'signed-out-defaults',
    host: 'red.example.test',
    input: { imageId: 5100 },
    viewer: null,
    level: 1,
    domainLevels: 31,
    target: { id: 5100, userId: 610, postId: 7100, type: 'image', username: 'owner610' },
    spaces: [],
    config: null,
    score: null,
    subscriptions: [],
    cache: 'notFound',
    hasEntries: null,
    hostRow: { nsfwLevel: 1, minor: false, showable: true },
    reserved: { all: 2, team: 1, event: 0 },
    pending: null,
    visible: { nsfwLevel: 1 },
    blockedBy: null,
  },
  {
    // Signed in on blue (no cap): an image-level price, a user-level `any` rule and a post-level slot
    // count; a valid config (a surface table, a 29% fee, a 10% platform share); a score in the second
    // band and a gold subscription beside a bad-state one, under caps every tier clears (feed-go reads no
    // tier, so it serves only an answer no tier changes). The viewer may submit: the ceiling and the
    // remaining slots (reserved net of a team-waived row) are shown.
    name: 'signed-in-blue-configured',
    host: 'blue.example.test',
    input: { imageId: 5200, browsingLevel: 31 },
    viewer: { id: 1201 },
    level: 31,
    domainLevels: 31,
    target: { id: 5200, userId: 620, postId: 7200, type: 'image', username: 'owner620' },
    spaces: [
      {
        entityType: 'user',
        mode: 'review',
        price: 900,
        freeSlots: null,
        settings: { contentRule: 'any', other: 1 },
      },
      { entityType: 'image', mode: 'review', price: 330, freeSlots: null, settings: {} },
      { entityType: 'post', mode: 'off', price: null, freeSlots: 2, settings: null },
    ],
    config: {
      valid: true,
      value: {
        declineFeeRates: { remixGallery: 0.29, sticker: 0.4 },
        priceCapTiersBySurface: {
          remixGallery: [
            { minScore: 10_000, caps: { free: 400, bronze: 400, silver: 500, gold: 700 } },
            { minScore: 0, caps: { free: 50, bronze: 60, silver: 70, gold: 80 } },
          ],
        },
        approvalShares: { remixGallery: { platform: 0.1 } },
        expiryHours: { remixGallery: 72 },
      },
    },
    score: 12_345,
    subscriptions: [
      {
        status: 'active',
        productMetadata: {
          tier: 'gold',
          monthlyBuzz: '5000',
          badgeType: 'animated',
          rewardsMultiplier: 1.5,
        },
      },
      { status: 'incomplete', productMetadata: { tier: 'silver' } },
    ],
    cache: 'entry',
    hasEntries: true,
    hostRow: { nsfwLevel: 4, minor: false, showable: true },
    reserved: { all: 2, team: 1, event: 0 },
    pending: [],
    visible: { nsfwLevel: 4 },
    blockedBy: [],
  },
  {
    // Signed in on green (31 held to PG/PG13): the user level switches the gallery off, so nothing is
    // offered; it still renders, having entries. A config row the schema refuses (an empty table) reads
    // as every default; a gold subscription whose renewal email went out is dropped. The host (no post:
    // an article's cover) is PG-13, within the domain's cap, so the router's host check passes.
    name: 'signed-in-green-off',
    host: 'green.example.test',
    input: { imageId: 5300, browsingLevel: 31 },
    viewer: { id: 1301 },
    level: 3,
    domainLevels: 3,
    target: { id: 5300, userId: 630, postId: null, type: 'image', username: null },
    spaces: [
      {
        entityType: 'user',
        mode: 'off',
        price: 70,
        freeSlots: 2,
        settings: { contentRule: 'any' },
      },
    ],
    config: { valid: false, value: { priceCapTiers: [] } },
    score: 30_000,
    subscriptions: [
      { status: 'active', metadata: { renewalEmailSent: true }, productMetadata: { tier: 'gold' } },
    ],
    cache: 'entry',
    hasEntries: true,
    hostRow: { nsfwLevel: 2, minor: true, showable: true },
    reserved: { all: 0, team: 0, event: 0 },
    pending: [],
    visible: { nsfwLevel: 2 },
    blockedBy: [],
  },
  {
    // Signed in on red with no level (every level): a minor host under `atOrBelow` caps the ceiling at
    // PG-13; no free slots (an explicit 0), so no reserved count anywhere; a founder subscription prices
    // as free. Not in the hosts cache at all: the lookup runs and finds it, then the entries statement.
    name: 'signed-in-red-minor-host',
    host: 'red.example.test',
    input: { imageId: 5400 },
    viewer: { id: 1401 },
    level: 31,
    domainLevels: 31,
    target: { id: 5400, userId: 640, postId: 7400, type: 'video', username: 'owner640' },
    spaces: [
      {
        entityType: 'image',
        mode: 'review',
        price: null,
        freeSlots: 0,
        settings: { contentRule: null },
      },
    ],
    config: {
      valid: true,
      value: { approvalShares: { remixGallery: { seller: 0.3, platform: 0.3 } } },
    },
    score: 0,
    subscriptions: [{ status: 'active', productMetadata: { tier: 'founder' } }],
    cache: null,
    lookupFinds: true,
    hasEntries: false,
    hostRow: { nsfwLevel: 8, minor: true, showable: true },
    reserved: null,
    pending: [],
    visible: { nsfwLevel: 8 },
    blockedBy: [],
  },
];

// The router's host check (#11820): assertImageMediaVisible refuses each of these, and Node answers
// NOT_FOUND having sent only the visibility statement. feed-go sends the same statement and hands the
// call back (`remix-visibility-host-not-visible`), so Node gives that answer. The rest of each spec is
// never read.
const refused = {
  spaces: [],
  config: null,
  score: null,
  subscriptions: [],
  cache: null,
  hasEntries: null,
  reserved: null,
  pending: null,
  nodeError: 'NOT_FOUND',
  goHandBack: 'remix-visibility-host-not-visible',
};
specs.push(
  {
    // Signed out, a host in an unpublished post: the visibility statement returns no row.
    ...refused,
    name: 'signed-out-unpublished-host',
    host: 'red.example.test',
    input: { imageId: 5500 },
    viewer: null,
    level: 1,
    domainLevels: 31,
    target: { id: 5500, userId: 650, postId: 7500, type: 'image', username: 'owner650' },
    visible: null,
    blockedBy: null,
  },
  {
    // Signed in, a host in another user's Private post: no row.
    ...refused,
    name: 'signed-in-private-post-host',
    host: 'blue.example.test',
    input: { imageId: 5600, browsingLevel: 31 },
    viewer: { id: 1601 },
    level: 31,
    domainLevels: 31,
    target: { id: 5600, userId: 660, postId: 7600, type: 'image', username: 'owner660' },
    visible: null,
    blockedBy: null,
  },
  {
    // Signed out on red (held to PG): a visible PG-13 host is above the domain's rating cap, so
    // canViewImageMedia refuses it (no session: no post-collection manager to ask).
    ...refused,
    name: 'signed-out-above-cap-host',
    host: 'red.example.test',
    input: { imageId: 5700 },
    viewer: null,
    level: 1,
    domainLevels: 31,
    target: { id: 5700, userId: 670, postId: 7700, type: 'image', username: 'owner670' },
    visible: { nsfwLevel: 2 },
    blockedBy: null,
  },
  {
    // Signed in, a visible host whose owner blocked the viewer (amIBlockedByUser, from the cached
    // blocked-by list).
    ...refused,
    name: 'signed-in-owner-blocked-viewer',
    host: 'blue.example.test',
    input: { imageId: 5800, browsingLevel: 31 },
    viewer: { id: 1801 },
    level: 31,
    domainLevels: 31,
    target: { id: 5800, userId: 680, postId: 7800, type: 'image', username: 'owner680' },
    visible: { nsfwLevel: 1 },
    blockedBy: [12, 680],
  }
);

// A moderator, whom feed-go hands back before anything is read, and the host's owner, whom feed-go
// answers with FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_OWNER (and hands back as remix-visibility-owner,
// after the host check, without it). Node answers both; the fixture holds its answer and every statement
// it sends: all Node's alone for the moderator; for the owner, every one feed-go sends too but the
// reserved counts (shown to nobody but a submitter).
{
  const base = specs.find((s) => s.name === 'signed-in-blue-configured');
  specs.push(
    {
      // The owner: Node counts their listable pending submissions (Prisma, the replica) and shows
      // them the ceiling their gallery accepts.
      ...base,
      name: 'signed-in-owner-viewer',
      input: { imageId: 5200, browsingLevel: 31 },
      viewer: { id: 620 },
      blockedBy: null,
      ownerPending: 3,
    },
    {
      // A moderator: the moderator's visibility statement, then the service as for any other viewer.
      ...base,
      name: 'signed-in-moderator-viewer',
      viewer: { id: 9001, moderator: true },
      blockedBy: null,
      goHandBack: 'remix-gallery-moderator',
    }
  );
}

// The owner of a minor host under `atOrBelow` (signed-in-red-minor-host asked by its owner, 640): the
// ceiling their gallery accepts is the minor cap, not the host's R; an empty queue.
{
  const base = specs.find((s) => s.name === 'signed-in-red-minor-host');
  specs.push({
    ...base,
    name: 'signed-in-owner-minor-host',
    viewer: { id: 640 },
    blockedBy: null,
    ownerPending: 0,
  });
}

// The owner of an R host on green (signed in, the domain held to PG/PG-13): canViewImageMedia admits the
// owner's own image whatever the domain's cap, where any other viewer is refused
// (remix-visibility-host-not-visible); one listable pending submission.
{
  const base = specs.find((s) => s.name === 'signed-in-green-off');
  specs.push({
    ...base,
    name: 'signed-in-owner-green-r-host',
    input: { imageId: 5350, browsingLevel: 31 },
    viewer: { id: 635 },
    target: { id: 5350, userId: 635, postId: 7350, type: 'image', username: 'owner635' },
    spaces: [{ entityType: 'image', mode: 'review', price: 120, freeSlots: 1, settings: {} }],
    hostRow: { nsfwLevel: 4, minor: false, showable: true },
    visible: { nsfwLevel: 4 },
    blockedBy: null,
    ownerPending: 1,
  });
}

// A viewer whose blocked-by list the hash does not hold (`blockedByFill`: the primary's rows):
// amIBlockedByUser's BlockedByUsers.getCached reads it with its createUserCache callback (dbWrite.$queryRaw,
// as Prisma.sql flattens it) and writes it back (packed hSet). feed-go answers these only with
// FEED_GO_REMIX_GALLERY_VISIBILITY_SERVE_PREFS_MISS (remix-visibility-prefs-miss without;
// remixvisibility_golden_test.go holds both). `extraFields` are other fields of the hash, never read.
const BLOCKED_BY_FILL_SQL = `
        SELECT
          ue."userId" "id",
          u."username"
        FROM "UserEngagement" ue
        JOIN "User" u ON u."id" = ue."userId"
        WHERE ue."targetUserId" = $1 AND ue.type = $2::"UserEngagementType"
      `;
{
  const served = specs.find((s) => s.name === 'signed-in-blue-configured');
  const refusedBase = specs.find((s) => s.name === 'signed-in-owner-blocked-viewer');
  specs.push(
    {
      // An incomplete hash (the hidden and blocked users cached, the blocked-by list not): filled with
      // another user's block, so the host check passes and the gallery is answered.
      ...served,
      name: 'signed-in-blocked-by-miss',
      viewer: { id: 1211 },
      blockedBy: null,
      blockedByFill: [{ id: 12, username: 'user12' }],
      extraFields: {
        'hidden-users-5': [{ id: 31, username: 'user31' }],
        'blocked-users-2': [{ id: 32, username: 'user32' }],
      },
    },
    {
      // No hash at all: the list filled empty (written back as an empty list).
      ...served,
      name: 'signed-in-blocked-by-miss-empty',
      viewer: { id: 1212 },
      blockedBy: null,
      blockedByFill: [],
    },
    {
      // The list filled holding the host's owner: the owner blocked the viewer, NOT_FOUND.
      ...refusedBase,
      name: 'signed-in-blocked-by-miss-owner-blocked-viewer',
      viewer: { id: 1811 },
      blockedBy: null,
      blockedByFill: [
        { id: 12, username: null },
        { id: 680, username: 'owner680' },
      ],
    }
  );
}

function hostsLookup(id) {
  const b = new B();
  const sql = `
      SELECT DISTINCT pl."targetId" AS "hostId"
      FROM "Placement" pl
      WHERE pl.surface = ${b.arg(SURFACE)}
        AND pl."targetType" = ${b.arg(TARGET_TYPE)}
        AND pl."targetId" = ANY(${b.arg([id])}::int[])
    `;
  return { sql, args: b.args };
}

// The site's tRPC client adds `authed: true` to every signed-in browser's object input
// (authedCacheBypassLink, src/utils/trpc.ts); the schema strips it. `signed-in-blue-configured-authed` is signed-in-blue-configured asked with
// it, the input the Go transport's signed-in cohort sends: the same statements and the same answer.
{
  const base = specs.find((s) => s.name === 'signed-in-blue-configured');
  specs.push({
    ...base,
    name: 'signed-in-blue-configured-authed',
    input: { ...base.input, authed: true },
  });
}

// The owner's tier changes the answer: a gold subscription (beside a bad-state silver one) under caps that
// differ by tier, an image-level price above the free and silver caps and below gold's. Node reads the
// tier under TIER_METADATA_KEY (`tier` here, as the test environment and production read it) and prices
// at gold's cap. feed-go serves it only reading the tier (FEED_GO_REMIX_GALLERY_VISIBILITY_READ_TIER);
// without, it is the `remix-visibility-tier` hand-back (remixvisibility_golden_test.go holds both).
{
  const base = specs.find((s) => s.name === 'signed-in-blue-configured');
  specs.push({
    ...base,
    name: 'signed-in-blue-gold-tier',
    input: { imageId: 5250, browsingLevel: 31 },
    viewer: { id: 1251 },
    target: { id: 5250, userId: 625, postId: 7250, type: 'image', username: 'owner625' },
    spaces: [
      { entityType: 'image', mode: 'review', price: 650, freeSlots: 3, settings: {} },
      { entityType: 'user', mode: 'review', price: null, freeSlots: null, settings: null },
    ],
    config: {
      valid: true,
      value: {
        priceCapTiersBySurface: {
          remixGallery: [
            { minScore: 10_000, caps: { free: 400, bronze: 450, silver: 500, gold: 700 } },
            { minScore: 0, caps: { free: 50, bronze: 60, silver: 70, gold: 80 } },
          ],
        },
        freeSlotTiersBySurface: {
          remixGallery: [{ minScore: 0, caps: { free: 1, bronze: 1, silver: 2, gold: 5 } }],
        },
      },
    },
    score: 12_345,
    subscriptions: [
      { status: 'active', productMetadata: { tier: 'gold' } },
      { status: 'past_due', productMetadata: { tier: 'silver' } },
    ],
    reserved: { all: 1, team: 0, event: 0 },
  });
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

// The request's domain cap (requestDomainBrowsingLevelCap): PG signed out, PG/PG-13 signed in where the
// domain shows no mature content (green), none elsewhere (0 here, as feed-go writes it).
const domainCap = (spec) => (!spec.viewer ? 1 : spec.host.startsWith('green.') ? 3 : 0);

for (const spec of specs) {
  const id = spec.input.imageId;
  const t = spec.target;
  const statements = [];
  const st = (name, pool, s, rows, extra = {}) =>
    statements.push({ name, pool, ...s, rows, ...extra });
  const viewerId = spec.viewer?.id;
  const moderator = !!spec.viewer?.moderator;
  const owner = viewerId === t.userId;
  // What feed-go never sends: everything for a moderator.
  const goSends = !moderator;

  // The router's host check, before the service.
  const visibleRow = spec.visible && {
    id,
    userId: t.userId,
    nsfwLevel: spec.visible.nsfwLevel,
    postId: t.postId,
    ingestion: 'Scanned',
    blockedFor: null,
    visibleSignedOut: null,
  };
  if (moderator)
    st('hostVisible', 'replica', moderatorHostVisibleStatement(id), [visibleRow], {
      nodeOnly: true,
    });
  else
    st(
      'hostVisible',
      'replica',
      hostVisibleStatement(id, viewerId),
      visibleRow ? [visibleRow] : []
    );

  // The viewer's blocked-by list (amIBlockedByUser reads it for a signed-in viewer who is neither the
  // host's owner nor a moderator): `null` is a list the viewer must never need.
  const hiddenPrefs = { key: viewerId ? `packed:user:${viewerId}:hidden-prefs` : '', fields: {} };
  if (spec.blockedBy)
    hiddenPrefs.fields['blocked-by-users-2'] = packMarked(
      spec.blockedBy.map((u) => ({ id: u, username: `user${u}` }))
    );
  for (const [f, value] of Object.entries(spec.extraFields ?? {}))
    hiddenPrefs.fields[f] = packMarked(value);
  hiddenPrefs.fills = spec.blockedByFill
    ? [
        {
          list: 'blockedBy',
          field: 'blocked-by-users-2',
          db: 'write',
          sql: BLOCKED_BY_FILL_SQL,
          args: [viewerId, 'Block'],
          rows: spec.blockedByFill,
          written: { value: spec.blockedByFill, packed: packMarked(spec.blockedByFill) },
        },
      ]
    : [];
  const request = {
    host: spec.host,
    input: JSON.stringify({ json: spec.input }),
    viewerId: viewerId ?? null,
    moderator,
  };
  if (spec.nodeError) {
    const fixture = {
      name: spec.name,
      request,
      redis: { hosts: {}, hiddenPrefs },
      blockedBy: spec.blockedBy,
      expect: {
        level: spec.level,
        domainLevels: spec.domainLevels,
        cap: domainCap(spec),
        statements,
        nodeError: spec.nodeError,
        goHandBack: spec.goHandBack,
      },
    };
    writeFileSync(join(OUT, `${spec.name}.json`), JSON.stringify(fixture, null, 2) + '\n');
    continue;
  }

  const after = goSends ? {} : { nodeOnly: true };
  st('target', 'primary', targetStatement(id), [t], after);
  const levels = [['image', id], ...(t.postId ? [['post', t.postId]] : []), ['user', t.userId]];
  st('spaces', 'primary', spacesStatement(levels), spec.spaces, after);
  st(
    'config',
    'replica',
    configStatement(),
    spec.config ? [{ key: 'placement:config', value: spec.config.value }] : [],
    after
  );
  st('score', 'replica', scoreStatement(t.userId), [{ score: spec.score }], after);
  st(
    'subscriptions',
    'primary',
    subscriptionsStatement(t.userId),
    spec.subscriptions.map(subscriptionRow),
    after
  );
  if (spec.cache === null)
    st('hosts', 'replica', hostsLookup(id), spec.lookupFinds ? [{ hostId: id }] : [], after);
  const withEntries = spec.cache === 'entry' || (spec.cache === null && spec.lookupFinds);
  if (withEntries)
    st(
      'hasEntries',
      'replica',
      hasEntriesStatement(id, spec.level & 31),
      [{ exists: spec.hasEntries }],
      after
    );
  st('host', 'replica', hostImageStatement(id), [spec.hostRow], after);

  // resolvePlacementSpace over image, post, user.
  const at = (type) => spec.spaces.find((r) => r.entityType === type);
  const ordered = [at('image'), at('post'), at('user')];
  const mode = ordered.find((l) => l?.mode !== undefined)?.mode ?? 'review';
  const setPrice = ordered.find((l) => l?.price != null)?.price ?? 100;
  const setSlots = ordered.find((l) => l?.freeSlots != null)?.freeSlots ?? 1;
  const settings = Object.assign(
    {},
    at('user')?.settings ?? {},
    at('post')?.settings ?? {},
    at('image')?.settings ?? {}
  );
  const cfg = configFor(spec);
  const tier = capTier(spec.subscriptions);
  const score = spec.score ?? 0;
  const price = Math.max(Math.min(setPrice, tierCap(score, tier, cfg.priceTiers)), 0);
  const freeSlots = Math.max(Math.min(setSlots, tierCap(score, tier, cfg.slotTiers)), 0);
  if (freeSlots > 0) {
    const r = spec.reserved;
    const shown = !!spec.viewer && !owner && mode !== 'off';
    const nodeOnly = !goSends || !shown;
    st('reserved', 'replica', reservedStatement(id), [{ count: r.all }], { nodeOnly });
    if (r.all) {
      st('reservedTeam', 'replica', reservedStatement(id, 'team'), [{ count: r.team }], {
        nodeOnly,
      });
      st('reservedEvent', 'replica', reservedStatement(id, 'event'), [{ count: r.event }], {
        nodeOnly,
      });
    }
  }
  if (owner)
    st(
      'ownerPendingCount',
      'replica',
      ownerPendingCountStatement(id, t.userId),
      [{ count: spec.ownerPending }],
      after
    );
  else if (spec.viewer)
    st('pending', 'replica', pendingStatement(id, spec.viewer.id), spec.pending, after);
  const reserved = spec.reserved ? spec.reserved.all - spec.reserved.team - spec.reserved.event : 0;
  const hasEntries = withEntries ? spec.hasEntries : false;
  const canSubmit = !!spec.viewer && !owner && mode !== 'off' && spec.hostRow.showable;
  const rule = settings.contentRule === 'any' ? 'any' : 'atOrBelow';
  const ceiling = rule === 'any' ? 16 : spec.hostRow.nsfwLevel;
  const accepted = spec.hostRow.minor ? Math.min(ceiling, MINOR_MAX) : ceiling;
  const value = {
    open: mode !== 'off',
    hasEntries,
    render: mode !== 'off' || hasEntries,
    price,
    ownerId: t.userId,
    ownerUsername: t.username,
    ownerShare: 1 - cfg.seller - cfg.platform,
    freeSlots,
    freeSlotsRemaining: canSubmit ? Math.max(freeSlots - (freeSlots > 0 ? reserved : 0), 0) : null,
    declineFee: declineFeeAmount(price, cfg.rate),
    pendingCount: owner ? spec.ownerPending : 0,
    viewerPending: [],
    maxSubmissionLevel: canSubmit ? accepted : null,
    acceptedMaxLevel: owner ? accepted : null,
  };

  const hosts = {};
  if (spec.cache) {
    const v =
      spec.cache === 'entry'
        ? { hostId: id, cachedAt: { $date: CACHED_AT } }
        : { hostId: id, notFound: true, cachedAt: { $date: CACHED_AT } };
    hosts[`${HOSTS_KEY}:${id}`] = { value: v, packed: packMarked(v) };
  }
  const fixture = {
    name: spec.name,
    request,
    redis: { hosts, hiddenPrefs },
    blockedBy: spec.blockedBy,
    expect: {
      level: spec.level,
      domainLevels: spec.domainLevels,
      cap: domainCap(spec),
      statements,
      superjsonBody: JSON.stringify({ result: { data: superjson.serialize(value) } }),
      devalueBody: devalueBody(value),
      ...(spec.goHandBack ? { goHandBack: spec.goHandBack } : {}),
    },
  };
  writeFileSync(join(OUT, `${spec.name}.json`), JSON.stringify(fixture, null, 2) + '\n');
}
console.log(`wrote ${specs.length} fixtures to ${OUT}`);
