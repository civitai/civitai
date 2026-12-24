import { error, json, type RequestHandler } from '@sveltejs/kit';
import { sql } from '@civitai/db/kysely';
import { sfwBrowsingLevelsFlag } from '@civitai/shared';
import { baseModelKeys, legacyEcosystemKeys } from '@civitai/shared/basemodel2';
import { safeError } from '@civitai/axiom';
import type { SessionUser } from '@civitai/auth';
import { dbRead } from '$lib/server/db';
import { createCache } from '$lib/server/cache';
import { getLogger } from '$lib/server/logger';
import { modFallbackFlagEnabled } from '$lib/server/main-app-flags';
import { shownOnSomeSiteSql } from '$lib/server/models';
import {
  ALL_ECOSYSTEMS,
  buildMarketSnapshot,
  displayEcosystem,
  gatedFreeModelIds,
  NAMED_TYPES,
  namedEcosystems,
  type FreeCellRow,
  type GatedRow,
  marketView,
  MIN_SELLERS_PER_CELL,
  OTHER_ECOSYSTEM,
  parseMarketFilters,
  type MarketSnapshot,
} from '$lib/analytics/market-overview';

export const MARKET_OVERVIEW_FLAG = 'creator-market-overview';

export const marketOverviewEnabled = (user: SessionUser) =>
  modFallbackFlagEnabled(MARKET_OVERVIEW_FLAG, user);

type Db = typeof dbRead;

// A live gate, as models.ts's paidAccessFilter reads it. Reads alias `pa` (PaidAccess).
const LIVE_GATE = sql`pa."entityType" = 'ModelVersion' and (pa."endsAt" is null or pa."endsAt" > now())`;
const PUBLIC_VERSION = sql`mv."status" = 'Published' and mv."availability" = 'Public'`;

export async function readGatedRows(db: Db): Promise<GatedRow[]> {
  const { rows } = await sql<GatedRow>`
    select m.id as "modelId", m."userId" as "ownerId", m.type::text as type, mv."baseModel",
      m."nsfwLevel", pa."timeframeDays", pa."endsAt", pa.terms
    from "PaidAccess" pa
    join "ModelVersion" mv on mv.id = pa."entityId"
    join "Model" m on m.id = mv."modelId"
    where ${LIVE_GATE} and ${PUBLIC_VERSION} and m."deletedAt" is null and ${shownOnSomeSiteSql('m')}
  `.execute(db);
  return rows.map((r) => ({ ...r, nsfwLevel: Number(r.nsfwLevel) }));
}

// Ecosystems are mapped in SQL before `count(distinct)`: seller counts per raw base model do not add up.
export async function readFreeCells(
  db: Db,
  named: Set<string>,
  gatedFree: number[]
): Promise<FreeCellRow[]> {
  // A stored baseModel can be an old ecosystem key.
  const names = [...new Set([...baseModelKeys, ...legacyEcosystemKeys])];
  const ecoMap = sql.join(names.map((n) => sql`(${n}::text, ${displayEcosystem(n, named)}::text)`));
  const namedTypes = sql.join(NAMED_TYPES.map((t) => sql.lit(t)));
  const floor = sql.lit(MIN_SELLERS_PER_CELL);
  const { rows } = await sql<FreeCellRow>`
    with eco(base, ecosystem) as (values ${ecoMap}),
    pv as (
      select mv."modelId", coalesce(eco.ecosystem, ${OTHER_ECOSYSTEM}::text) as ecosystem,
        pa."entityId" is not null as gated
      from "ModelVersion" mv
      left join "PaidAccess" pa on pa."entityId" = mv.id and ${LIVE_GATE}
      left join eco on eco.base = mv."baseModel"
      where ${PUBLIC_VERSION}
    ),
    ids as (
      select "modelId" as id from pv group by 1 having not bool_or(gated)
      union
      select unnest(${gatedFree}::int[])
    ),
    fm as (
      select m.id, m."userId",
        case when (m."nsfwLevel" & ~${sql.lit(sfwBrowsingLevelsFlag)}) = 0 then 'sfw' else 'nsfw' end as rating,
        case when m.type::text in (${namedTypes}) then m.type::text else 'Other' end as type
      from ids join "Model" m on m.id = ids.id
      where m."deletedAt" is null and ${shownOnSomeSiteSql('m', { publicVersionKnown: true })}
    ),
    -- A free model is in the cell of every ecosystem it has a public version in.
    fe as (
      select fm.id, fm."userId", fm.rating, fm.type, pv.ecosystem, count(*)::int as versions
      from fm join pv on pv."modelId" = fm.id
      group by 1, 2, 3, 4, 5
    ),
    cells as (
      select rating, type, ecosystem, count(*)::int as models, sum(versions)::int as versions,
        count(distinct "userId")::int as sellers
      from fe group by 1, 2, 3
    )
    select * from cells
    union all
    select fe.rating, fe.type, ${ALL_ECOSYSTEMS}::text, count(distinct fe.id)::int, sum(fe.versions)::int,
      count(distinct fe."userId")::int
    from fe join cells c using (rating, type, ecosystem)
    where c.sellers >= ${floor}
    group by 1, 2
  `.execute(db);
  return rows;
}

export async function readMarketSnapshot(db: Db): Promise<MarketSnapshot> {
  const gated = await readGatedRows(db);
  const named = namedEcosystems(gated);
  return buildMarketSnapshot(
    gated,
    await readFreeCells(db, named, gatedFreeModelIds(gated)),
    named
  );
}

// The free side scans every public version.
const READ_TIMEOUT = sql`set local statement_timeout = '30s'`;

const marketCache = createCache({
  // Bump the version on any change to the floor or the snapshot shape, so a release never reads a payload the
  // previous one cached.
  name: 'market-overview:v2',
  ttlSeconds: 3600,
  fetch: async () => {
    const started = Date.now();
    const snapshot = await dbRead.transaction().execute(async (trx) => {
      await READ_TIMEOUT.execute(trx);
      return readMarketSnapshot(trx);
    });
    getLogger().logToAxiom({
      name: 'market-overview-fill',
      payload: {
        ms: Date.now() - started,
        paid: snapshot.paid.length,
        free: snapshot.free.length,
        suppressed: snapshot.suppressed.paid + snapshot.suppressed.free,
      },
    });
    return snapshot;
  },
});

// A per-instance snapshot, because createCache fails open: in a Redis outage every view would otherwise scan the
// catalogue. A stale one is served during the refill, since a fill scans every public version.
export const TTL_MS = 3_600_000;
export const RETRY_AFTER_MS = 60_000;

export function snapshotReader(
  load: () => Promise<MarketSnapshot>,
  clock: () => number = Date.now
) {
  let lastGood: MarketSnapshot | null = null;
  let loadedAt = -Infinity;
  let failedAt = -Infinity;
  let inflight: Promise<MarketSnapshot | null> | null = null;
  return (): Promise<MarketSnapshot | null> => {
    const now = clock();
    if (now - loadedAt < TTL_MS || now - failedAt < RETRY_AFTER_MS)
      return Promise.resolve(lastGood);
    const fill = (inflight ??= load()
      .then((snapshot) => {
        lastGood = snapshot;
        loadedAt = clock();
        return snapshot;
      })
      .catch((error) => {
        failedAt = clock();
        getLogger().logToAxiom({ name: 'market-overview-fill-failed', error: safeError(error) });
        return lastGood;
      })
      .finally(() => {
        inflight = null;
      }));
    return lastGood ? Promise.resolve(lastGood) : fill;
  };
}

export const getMarketSnapshot = snapshotReader(() => marketCache.get({}));

/** GET `/analytics/base-models/market`: 404 unless the flag is on for the viewer, 503 with no snapshot yet. */
export const marketHandler =
  (
    enabled: (user: SessionUser) => Promise<boolean>,
    snapshot: () => Promise<MarketSnapshot | null>
  ): RequestHandler =>
  async ({ locals, url }) => {
    if (!(await enabled(locals.user))) throw error(404, 'Not found');
    const s = await snapshot();
    if (!s) throw error(503, 'The market overview is unavailable right now.');
    return json(marketView(s, parseMarketFilters(url.searchParams)), {
      headers: { 'cache-control': 'private, no-store' },
    });
  };
