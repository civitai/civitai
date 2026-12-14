import { fail } from '@sveltejs/kit';
import type { Action } from '@sveltejs/kit';
import type { ExpressionBuilder, SelectQueryBuilder } from 'kysely';
import { z } from 'zod';
import { sql } from '@civitai/db/kysely';
import { NsfwLevel } from '@civitai/shared';
import { textScanRaisedMinLevel } from '@civitai/shared/rated-entity-sql';
import { RATING_REVIEW_ENTITY_TYPES } from '@civitai/shared/rating-review';
import { dbRead } from './db';
import { listWithheldIds, withheldCoverImages } from './retracted-media';
import {
  getArticleRatingInputs,
  minorFlaggedSqlText,
  type ArticleRatingInputs,
} from './article-rating-inputs';
import { insertModActivity } from './mod-activity';
import { MINOR_FLAGGED_SENT_ACTIVITY } from '$lib/mod-activity';
import { escapeLike } from './like';
import { int4Id, parseQueryKeys } from './query';
import { resolveRatingReviewAction } from './rating-review-actions';
import {
  getRatingReviewImagesBatch,
  getRatingReviewScannedTextBatch,
  hydrateRatingReviews,
  ratingReviewImagesKey,
  ratingReviewRowQuery,
  type RatingReviewImage,
  type RatingReviewImages,
  type RatingReviewRow,
  type ScannedText,
} from './rating-reviews.service';
import {
  DEFAULT_DISPUTE_TAB,
  defaultDisputeSort,
  DISPUTE_SORTS,
  DISPUTE_TAB_TYPES,
  DISPUTE_TABS,
  OTHER_KINDS,
  type DisputeSort,
  type DisputeTab,
  type OtherKind,
} from '$lib/rating-dispute';
import { SONG_ENTITY_TYPE, type RatingReviewStatusFilter } from '$lib/rating-review';
import { holdsCsamReview } from './held-media';

const PAGE_SIZE = 50;

const STATUSES = ['Pending', 'Actioned', 'Unactioned'] as const;
const ASKS = ['lower', 'higher'] as const;

export type DisputeFilters = {
  tab: DisputeTab;
  status: RatingReviewStatusFilter;
  ask: (typeof ASKS)[number] | undefined;
  scan: 'raised' | undefined;
  sort: DisputeSort;
  owner: number | undefined;
  /** One entity type of the Other tab; always undefined on the other tabs. */
  kind: OtherKind | undefined;
};

export type RatingDisputeRow = RatingReviewRow & {
  ownerDisputeCount: number;
  preview: RatingReviewImages;
  scannedText: ScannedText | null;
  /** An Article's rating inputs; null on every other type, or when the read failed. */
  ratingInputs: ArticleRatingInputs | null;
  /** The inputs were read but not sent: their minor-flagged send could not be logged. */
  ratingInputsUnavailable?: true;
};

export type DisputeFacets = {
  tabs: Record<DisputeTab, number>;
  chips: { lower: number; higher: number; raised: number };
  /** The Other tab's rows per entity type, before the `kind` filter narrows them. */
  kinds: Record<OtherKind, number>;
};

// Read key by key (`parseQueryKeys`), not through `parseQuery`: that walks `searchParams.keys()`,
// which makes SvelteKit rerun the load on a query param it does not use.
const querySchema = z.object({
  tab: z.enum(DISPUTE_TABS).catch(DEFAULT_DISPUTE_TAB),
  status: z.enum(STATUSES).catch('Pending'),
  ask: z.enum(ASKS).optional().catch(undefined),
  scan: z.literal('raised').optional().catch(undefined),
  kind: z.enum(OTHER_KINDS).optional().catch(undefined),
  sort: z.enum(DISPUTE_SORTS).optional().catch(undefined),
  q: z.string().trim().max(100).catch(''),
  page: z.coerce.number().int().min(1).max(500).catch(1),
  selected: int4Id.optional().catch(undefined),
  owner: int4Id.optional().catch(undefined),
});

type FilteredReviewQuery = SelectQueryBuilder<any, any, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// Types whose text-scan verdict only raises at R; the threshold itself stays in `isTextScanRaised`'s
// module so this SQL cannot drift from the predicate the row's `scan` badge uses.
const RAISED_AT_R = RATING_REVIEW_ENTITY_TYPES.filter(
  (t) => textScanRaisedMinLevel(t) === NsfwLevel.R
);

const scanRaisedSql = sql<boolean>`EXISTS (
  SELECT 1 FROM "EntityModeration" em
  WHERE em."entityType" = rr."entityType" AND em."entityId" = rr."entityId"
    AND COALESCE(jsonb_typeof(em."result" -> 'version'), 'null') <> 'null'
    AND em."nsfwLevel" >= CASE WHEN rr."entityType" IN (${sql.join(RAISED_AT_R)})
      THEN ${NsfwLevel.R}::int ELSE ${textScanRaisedMinLevel('Post')}::int END)`;

const askLowerSql = sql<boolean>`rr."suggestedLevel" < rr."currentLevel"`;
const askHigherSql = sql<boolean>`rr."suggestedLevel" > rr."currentLevel"`;

function searchPredicate(q: string) {
  if (!q) return null;
  const asId = /^\d+$/.test(q) ? int4Id.safeParse(q) : null;
  if (asId?.success) return sql<boolean>`(rr."id" = ${asId.data} OR rr."entityId" = ${asId.data})`;
  // An id too large for int4 falls through to the username prefix search and matches nobody.
  return sql<boolean>`owner."username" ILIKE ${escapeLike(q) + '%'}`;
}

function withScope<QB extends FilteredReviewQuery>(
  qb: QB,
  scope: {
    status: RatingReviewStatusFilter;
    q: string;
    tab?: DisputeTab;
    owner?: number;
    kind?: OtherKind;
  }
): QB {
  let out = qb.where('rr.status', '=', scope.status) as QB;
  if (scope.tab) out = out.where('rr.entityType', 'in', [...DISPUTE_TAB_TYPES[scope.tab]]) as QB;
  if (scope.kind) out = out.where('rr.entityType', '=', scope.kind) as QB;
  if (scope.owner) out = out.where('rr.userId', '=', scope.owner) as QB;
  const search = searchPredicate(scope.q);
  if (search) out = out.where(search) as QB;
  return out;
}

function withFilters<QB extends FilteredReviewQuery>(
  qb: QB,
  f: Pick<DisputeFilters, 'ask' | 'scan'>
): QB {
  let out = qb;
  if (f.ask === 'lower') out = out.where(askLowerSql) as QB;
  if (f.ask === 'higher') out = out.where(askHigherSql) as QB;
  if (f.scan === 'raised') out = out.where(scanRaisedSql) as QB;
  return out;
}

const countsBase = () =>
  dbRead.selectFrom('RatingReview as rr').innerJoin('User as owner', 'owner.id', 'rr.userId');

async function getFacets(scope: {
  status: RatingReviewStatusFilter;
  q: string;
  tab: DisputeTab;
  owner?: number;
  kind?: OtherKind;
}): Promise<DisputeFacets> {
  const [byType, chips] = await Promise.all([
    withScope(countsBase(), { status: scope.status, q: scope.q, owner: scope.owner })
      .select([
        'rr.entityType',
        (eb: ExpressionBuilder<any, any>) => eb.fn.countAll<string>().as('c'),
      ]) // eslint-disable-line @typescript-eslint/no-explicit-any
      .groupBy('rr.entityType')
      .execute(),
    withScope(countsBase(), scope)
      .select([
        sql<string>`count(*) FILTER (WHERE ${askLowerSql})`.as('lower'),
        sql<string>`count(*) FILTER (WHERE ${askHigherSql})`.as('higher'),
        sql<string>`count(*) FILTER (WHERE ${scanRaisedSql})`.as('raised'),
      ])
      .executeTakeFirst(),
  ]);
  const tabs: Record<DisputeTab, number> = { posts: 0, models: 0, articles: 0, other: 0 };
  const kinds = Object.fromEntries(OTHER_KINDS.map((k) => [k, 0])) as Record<OtherKind, number>;
  for (const row of byType) {
    if (row.entityType in kinds) kinds[row.entityType as OtherKind] += Number(row.c);
    for (const tab of DISPUTE_TABS)
      if ((DISPUTE_TAB_TYPES[tab] as readonly string[]).includes(row.entityType))
        tabs[tab] += Number(row.c);
  }
  return {
    tabs,
    chips: {
      lower: Number(chips?.lower ?? 0),
      higher: Number(chips?.higher ?? 0),
      raised: Number(chips?.raised ?? 0),
    },
    kinds,
  };
}

/** Each review's place in its owner's disputes, oldest first: how many of the owner's reviews have an id up to its own. */
async function ownerDisputeOrdinals(reviewIds: number[]): Promise<Map<number, number>> {
  if (!reviewIds.length) return new Map();
  const { rows } = await sql<{ id: number; n: number }>`
    SELECT r."id", (SELECT count(*) FROM "RatingReview" o WHERE o."userId" = r."userId" AND o."id" <= r."id")::int AS n
    FROM "RatingReview" r
    WHERE r."id" IN (${sql.join(reviewIds)})`.execute(dbRead);
  return new Map(rows.map((r) => [r.id, r.n]));
}

async function decorate(
  rows: RatingReviewRow[],
  user: App.Locals['user'] | undefined
): Promise<RatingDisputeRow[]> {
  const [owners, previews, texts, inputs] = await Promise.all([
    ownerDisputeOrdinals(rows.map((r) => r.id)),
    getRatingReviewImagesBatch(rows),
    getRatingReviewScannedTextBatch(rows).catch((err) => {
      console.error('Rating dispute scanned text failed', err);
      return new Map<string, never>();
    }),
    articleRatingInputs(rows).catch((err) => {
      console.error('Rating dispute article inputs failed', err);
      return new Map<number, ArticleRatingInputs>();
    }),
  ]);
  const found = rows.map(
    (r) => previews.get(ratingReviewImagesKey(r.entityType, r.entityId)) ?? { total: 0, images: [] }
  );
  // An Article's own cover rides along as one more image, so the one read decides it too.
  const articleCover = (r: RatingReviewRow) =>
    r.entityType === 'Article' && r.entity?.coverId != null && r.entity.coverUrl
      ? [{ id: r.entity.coverId, url: r.entity.coverUrl, nsfwLevel: r.entity.nsfwLevel }]
      : [];
  const shown = await withheldCoverImages(
    rows.map((r, i) => ({
      coverImages: [...found[i].images, ...articleCover(r)],
      comFace: r.entity?.comFace,
    })),
    user,
    'rating-disputes'
  );
  const items = rows.map((r, i) => {
    const images = shown[i].coverImages.slice(0, found[i].images.length);
    const preview: RatingReviewImages = {
      total: found[i].total,
      images: images.map((img) =>
        img.restricted ? { ...img, type: 'image' } : img
      ) as RatingReviewImage[],
    };
    const cover = preview.images[0];
    const ownCover = shown[i].coverImages[found[i].images.length];
    const face = shown[i].comFace;
    const entity = r.entity && (face === undefined ? r.entity : { ...r.entity, comFace: face });
    return {
      ...r,
      entity:
        entity && r.entityType !== 'Article'
          ? {
              ...entity,
              coverUrl: cover && !cover.restricted ? cover.url : null,
              coverType: cover?.type ?? null,
            }
          : entity && ownCover?.restricted
          ? { ...entity, coverUrl: null, coverType: null, coverRestricted: true as const }
          : // A legacy `cover` string has no image behind it to check for a minor flag.
          entity && entity.coverId == null
          ? { ...entity, coverUrl: null, coverType: null }
          : entity,
      ownerDisputeCount: owners.get(r.id) ?? 0,
      preview,
      scannedText: texts.get(ratingReviewImagesKey(r.entityType, r.entityId)) ?? null,
      ratingInputs: (r.entityType === 'Article' && inputs.get(r.entityId)) || null,
    };
  });
  return logMinorSent(items, user);
}

/**
 * The Article rows' rating inputs. An image withheld from moderators without the CSAM grant is sent
 * with a blank url and no minor flag to everyone, grant or not.
 */
async function articleRatingInputs(
  rows: RatingReviewRow[]
): Promise<Map<number, ArticleRatingInputs>> {
  const found = await getArticleRatingInputs(
    dbRead,
    rows.filter((r) => r.entityType === 'Article').map((r) => r.entityId)
  );
  const withheld = await listWithheldIds(
    [...found.values()].flatMap((a) => a.setters.map((s) => s.id)),
    { csamReview: false },
    'rating-dispute-inputs'
  );
  for (const a of found.values())
    a.setters = a.setters.map((s) =>
      withheld.has(s.id)
        ? { ...s, url: '', type: 'image', minor: false, withheld: true as const }
        : s
    );
  return found;
}

/** Every image id whose url `item` sends. A non-Article cover is `preview.images[0]`. */
function sentImageIds(item: RatingDisputeRow): number[] {
  const ids = item.preview.images.filter((i) => !i.restricted && i.url).map((i) => i.id);
  if (item.entityType === 'Article' && item.entity?.coverUrl && item.entity.coverId != null)
    ids.push(item.entity.coverId);
  const face = item.entity?.comFace?.cover;
  if (face && !face.restricted && face.url) ids.push(face.id);
  for (const s of item.ratingInputs?.setters ?? []) if (!s.withheld && s.url) ids.push(s.id);
  return [...new Set(ids)];
}

/** The item with no minor-flagged url left in it, each blanked one marked as a load problem. */
function withoutMinor(item: RatingDisputeRow, minor: Set<number>): RatingDisputeRow {
  const blank = { url: '', restricted: true, unavailable: true } as const;
  const images = item.preview.images.map((i) => (minor.has(i.id) ? { ...i, ...blank } : i));
  const lead = item.preview.images[0];
  const coverId = item.entityType === 'Article' ? item.entity?.coverId : lead?.id;
  const face = item.entity?.comFace;
  const entity =
    item.entity &&
    (coverId != null && minor.has(coverId)
      ? item.entityType === 'Article'
        ? {
            ...item.entity,
            coverUrl: null,
            coverType: null,
            coverRestricted: true as const,
            coverUnavailable: true as const,
          }
        : { ...item.entity, coverUrl: null }
      : item.entity);
  return {
    ...item,
    preview: { ...item.preview, images },
    entity:
      entity && face?.cover && minor.has(face.cover.id)
        ? { ...entity, comFace: { ...face, cover: { ...face.cover, ...blank } } }
        : entity,
    ...(item.ratingInputs?.setters.some((s) => minor.has(s.id)) && {
      ratingInputs: null,
      ratingInputsUnavailable: true as const,
    }),
  };
}

/**
 * Logs, against the viewer, one row per item naming the minor-flagged images whose urls it sends. An
 * item whose row is not written, or sent with no viewer, goes out with those urls blanked.
 */
async function logMinorSent(
  items: RatingDisputeRow[],
  user: App.Locals['user'] | undefined
): Promise<RatingDisputeRow[]> {
  const sent = items.map(sentImageIds);
  const all = [...new Set(sent.flat())];
  const flagged = new Set(
    all.length
      ? (
          await sql<{ id: number }>`
            SELECT i.id FROM "Image" i
            WHERE i.id IN (${sql.join(all)}) AND ${sql.raw(minorFlaggedSqlText('i'))}`.execute(
            dbRead
          )
        ).rows.map((r) => r.id)
      : []
  );
  return Promise.all(
    items.map(async (item, i) => {
      const imageIds = sent[i].filter((id) => flagged.has(id));
      if (!imageIds.length) return item;
      if (!user) return withoutMinor(item, flagged);
      try {
        await insertModActivity({
          userId: user.id,
          entityType: 'ratingReview',
          entityId: item.id,
          activity: MINOR_FLAGGED_SENT_ACTIVITY,
          details: { imageIds },
        });
        return item;
      } catch (err) {
        console.error('Rating dispute minor-flagged send not logged', err);
        return withoutMinor(item, flagged);
      }
    })
  );
}

/** The whole page ships at once because selection is client state, so each row carries its own preview and owner-dispute number. */
export async function ratingDisputeTriageLoad(url: URL, user: App.Locals['user'] | undefined) {
  const parsed = parseQueryKeys(url, querySchema);
  const { tab, status, ask, scan, q, page, selected, owner } = parsed;
  const kind = tab === 'other' ? parsed.kind : undefined;
  const sort = parsed.sort ?? defaultDisputeSort(status);
  const filters: DisputeFilters = { tab, status, ask, scan, sort, owner, kind };

  const scoped = () =>
    withFilters(withScope(ratingReviewRowQuery(), { status, q, tab, owner, kind }), filters);
  const dir = sort === 'oldest' ? 'asc' : 'desc';
  const sortColumn = status === 'Pending' ? 'rr.createdAt' : 'rr.resolvedAt';

  const [records, total, facets] = await Promise.all([
    scoped()
      .orderBy(sortColumn, (ob) => (dir === 'asc' ? ob.asc().nullsLast() : ob.desc().nullsLast()))
      .orderBy('rr.id', dir)
      .limit(PAGE_SIZE + 1)
      .offset((page - 1) * PAGE_SIZE)
      .execute(),
    withFilters(withScope(countsBase(), { status, q, tab, owner, kind }), filters)
      .select((eb: ExpressionBuilder<any, any>) => eb.fn.countAll<string>().as('c')) // eslint-disable-line @typescript-eslint/no-explicit-any
      .executeTakeFirst(),
    // Counts are decoration: a failed count must not take the list down with it.
    getFacets({ status, q, tab, owner, kind }).catch((err) => {
      console.error('Rating dispute facet counts failed', err);
      return undefined;
    }),
  ]);

  const hasMore = records.length > PAGE_SIZE;
  const pageRows = await hydrateRatingReviews(records.slice(0, PAGE_SIZE));

  // A deep link opens its review even when filters or paging leave it off this page (any status, any tab).
  let pinnedRows: RatingReviewRow[] = [];
  let selectedMissing: number | null = null;
  if (selected && !pageRows.some((r) => r.id === selected)) {
    pinnedRows = await hydrateRatingReviews(
      await ratingReviewRowQuery()
        .where('rr.id', '=', selected)
        // Song disputes are decided on the Audio review page; no tab lists them here either.
        .where('rr.entityType', '<>', SONG_ENTITY_TYPE)
        .execute()
    );
    if (!pinnedRows.length) selectedMissing = selected;
  }

  const decorated = await decorate([...pageRows, ...pinnedRows], user);
  const items = decorated.slice(0, pageRows.length);
  const pinned: RatingDisputeRow | null = decorated[pageRows.length] ?? null;

  return {
    items,
    pinned,
    selectedMissing,
    facets,
    totalCount: Number(total?.c ?? 0),
    page,
    hasMore,
    offset: (page - 1) * PAGE_SIZE,
    filters,
    q,
    fullBleed: true,
    headerInline: true,
  };
}

const resolveSchema = z.object({
  reviewId: int4Id,
  appliedLevel: z.coerce.number().int().positive(),
  modComment: z
    .string()
    .trim()
    .max(1000)
    .optional()
    .transform((v) => v || undefined),
});

/** A refusal is returned as `fail`, not thrown, so the shell shows it against its row. */
export const resolveRatingDisputeAction: Action = async ({ request, locals }) => {
  const parsed = resolveSchema.safeParse(Object.fromEntries(await request.formData()));
  if (!parsed.success) return fail(400, { error: 'Invalid resolution' });
  const result = await resolveRatingReviewAction({
    ...parsed.data,
    userId: locals.user.id,
    csamReview: holdsCsamReview(locals.user),
  });
  if (!result.ok)
    return fail(409, {
      error: result.error,
      subject: `Review #${parsed.data.reviewId}`,
      key: parsed.data.reviewId,
    });
  return { success: true, status: result.status };
};
