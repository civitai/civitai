import type { modelFeedQueryOptions } from '~/server/controllers/model.controller';
import { ModelSort } from '~/server/common/enums';
import { dbRead } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { semanticSearchStage } from '~/server/metrics/semantic-search.metrics';
import type { SemanticModelSearchInput } from '~/server/schema/semantic-model-search.schema';
import { getModelsWithImagesAndModelVersions } from '~/server/services/model.service';
import { withCandidateCache } from '~/server/services/semantic-candidate-cache';
import {
  beginSemanticAudit,
  isNonModClampOn,
  queryVerdictLevel,
  recordRefusal,
  refusedTextCandidates,
  resolveSemanticBrowsingLevel,
  semanticQueryRefusal,
  type QueryStage,
  type QueryTracker,
  searchViewer,
} from '~/server/services/semantic-query-guard';
import {
  auditedTextCandidates,
  collectPage,
  MAX_CANDIDATE_LIMIT,
  resolveUserIds,
  searchServiceSource,
  viewerExcludedUserIds,
  withWordMatchesFirst,
  type CandidateFilter,
  type CandidateSource,
  type Hydrate,
} from '~/server/services/semantic-search-client';
import { getBrowsingSettingAddons } from '~/server/services/system-cache';
import { getAllHiddenForUser } from '~/server/services/user-preferences.service';
import { resolveBrowsingSettingsAddons } from '~/shared/constants/browsing-settings-addons';
import { canonicalHashFileArgs } from '~/server/utils/canonical-hash-file';
import { Flags } from '~/shared/utils/flags';
import type { SessionUser } from '~/types/session';

const MODEL_COLLECTION = 'models';

type FeedQueryOptions = Awaited<ReturnType<typeof modelFeedQueryOptions>>;
type HydratedModel = Awaited<
  ReturnType<typeof getModelsWithImagesAndModelVersions>
>['items'][number];

const searchServiceCandidates = searchServiceSource(MODEL_COLLECTION);

// Published dates are whole UTC days, both inclusive.
const dayStart = (day?: string) => (day ? `${day}T00:00:00.000Z` : undefined);
const dayEnd = (day?: string) => (day ? `${day}T23:59:59.999Z` : undefined);

export async function searchSemanticModels({
  input,
  user: sessionUser,
  asModerator,
  queryOptions,
  track,
  onViewerDependent,
  candidateSource = searchServiceCandidates,
}: {
  input: SemanticModelSearchInput;
  user?: SessionUser;
  /** `actsAsModerator(ctx)`: the moderator view comes from the credential, not the account's role. */
  asModerator: boolean;
  /** The models feed's own read options (`modelFeedQueryOptions`), so hydration is the feed's query. */
  queryOptions: FeedQueryOptions;
  track?: QueryTracker;
  /** Called when the rows shown depend on who asked, so the response must not be cached for others. */
  onViewerDependent?: () => void;
  candidateSource?: CandidateSource;
}) {
  const user = searchViewer(sessionUser, asModerator);
  const none = {
    items: [] as HydratedModel[],
    nextCursor: undefined,
    correctedQuery: undefined,
    refused: false as boolean,
  };
  const { query, cursor, limit, spellcheck, searchSort, ...feedFilters } = input;
  let browsingLevel = resolveSemanticBrowsingLevel(
    input.browsingLevel,
    user,
    await isNonModClampOn(user)
  );
  const [hidden, addonData, userIds] = await Promise.all([
    getAllHiddenForUser({ userId: user?.id }),
    getBrowsingSettingAddons(),
    input.username ? resolveUserIds([input.username]) : undefined,
  ]);
  if (userIds && !userIds.length) return none;

  const addonsFor = (level: number) =>
    resolveBrowsingSettingsAddons(addonData, level, { isModerator: user?.isModerator });
  let addons = addonsFor(browsingLevel);
  const audit = beginSemanticAudit({
    index: MODEL_COLLECTION,
    viewer: user,
    query,
    firstPage: !cursor,
  });
  const refusalOf = async (text: string, stage: QueryStage) => {
    const refusal = await semanticQueryRefusal(text, {
      browsingLevel,
      disablePoi: addons.disablePoi,
      isModerator: user?.isModerator,
    });
    recordRefusal(track, refusal, text, 'models_semantic', stage);
    audit.verdict(refusal);
    return refusal;
  };
  const verdictLevel = queryVerdictLevel(
    await refusalOf(query, 'query'),
    browsingLevel,
    user?.isModerator
  );
  const queryRefused = verdictLevel === 'refuse';
  if (!queryRefused && verdictLevel !== browsingLevel) {
    browsingLevel = verdictLevel;
    addons = addonsFor(browsingLevel);
  }

  // The index carries no tags, so hidden tags are left to the feed's client-side preferences.
  const filter: CandidateFilter = {
    gate: { kind: 'level', nsfwLevels: Flags.instanceToArray(browsingLevel) },
    anyOf: {
      type: input.types,
      checkpointType: input.checkpointType ? [input.checkpointType] : undefined,
      baseModels: input.baseModels,
    },
    userIds,
    range: {
      key: 'publishedAt',
      gte: dayStart(input.publishedFrom),
      lte: dayEnd(input.publishedTo),
    },
  };
  const viewer = { isModerator: !!user?.isModerator };
  const cachedSource = withCandidateCache(
    MODEL_COLLECTION,
    candidateSource,
    user?.isModerator ? 'mod' : 'user'
  );
  // Refused before any search: the audit may run it after the response, for its row only.
  if (queryRefused)
    return audit.refused(
      'refused_query',
      none,
      browsingLevel,
      refusedTextCandidates(cachedSource, { text: query, filter, viewer })
    );

  const timed = <T>(stage: 'candidates' | 'hydrate', work: Promise<T>) => {
    const end = semanticSearchStage().startTimer({ index: MODEL_COLLECTION, stage });
    return work.finally(() => end());
  };
  // The index only proposes. The feed's own query, narrowed to the candidates, decides what is
  // shown, so every feed filter, the private-model rule and moderation apply as they do on the feed.
  // No `query`: it would run Meilisearch.
  const feedInput = (ids: number[]) => ({
    ...feedFilters,
    browsingLevel,
    excludedUserIds: [
      ...new Set([...(input.excludedUserIds ?? []), ...viewerExcludedUserIds(hidden)]),
    ],
    disablePoi: addons.disablePoi || input.disablePoi,
    disableMinor: addons.disableMinor || input.disableMinor,
    limit: ids.length,
  });
  const feed = async (args: Parameters<typeof getModelsWithImagesAndModelVersions>[0]) => {
    const result = await timed('hydrate', getModelsWithImagesAndModelVersions(args));
    if (result.isPrivate) onViewerDependent?.();
    return result;
  };
  // Best match: Newest is the cheapest order, and collectPage keeps rank order.
  const hydrate: Hydrate<HydratedModel> = async (ids) =>
    (
      await feed({
        ...queryOptions,
        user,
        input: { ...feedInput(ids), sort: ModelSort.Newest },
        onlyModelIds: ids,
      })
    ).items;

  // Name or tag matches first (the `name` prefix index, the `tags` keyword index), ordered by
  // byExactNameThenPopularity, then by meaning.
  const ranked = withWordMatchesFirst(cachedSource, 'name', 'tags', {
    window: NAME_MATCH_WINDOW,
    // A failure falls back to similarity order, so it is logged or it would pass unseen.
    order: (ids, text) =>
      byExactNameThenPopularity(ids, text).catch((error) => {
        logToAxiom({
          type: 'error',
          name: 'semantic-model-search',
          message: 'name match order failed',
          payload: { error: error instanceof Error ? error.message : String(error) },
        });
        throw error;
      }),
  });
  const search = auditedTextCandidates({
    source: (args) => timed('candidates', ranked(args)),
    viewer,
    text: query,
    spellcheck,
    filter,
    audit: (correction) => refusalOf(correction, 'correction'),
  });
  // The Hidden view lists exactly these.
  const excluded = input.hidden
    ? undefined
    : new Set(hidden.hiddenModels.filter((x) => x.hidden).map((x) => x.id));

  // A hash lands on one model: the first holder, in by-hash order, the viewer can see. Only when
  // none is visible does it fall through to the search by meaning.
  if (!cursor) {
    const holders = await fileHashHolders(query);
    const visible = holders.length
      ? (await hydrate(holders.map((h) => h.modelId))).filter((m) => !excluded?.has(m.id))
      : [];
    const holder = holders.find((h) => visible.some((m) => m.id === h.modelId));
    const first = holder && visible.find((m) => m.id === holder.modelId);
    if (holder && first)
      return audit.done(
        { items: [first], nextCursor: undefined, correctedQuery: undefined, hashMatch: holder },
        browsingLevel
      );
  }

  const page = searchSort
    ? await (async () => {
        const pool = await topCandidates(search.candidates, excluded);
        if (!pool.length) return { items: [], nextCursor: undefined };
        const { items, nextCursor } = await feed({
          ...queryOptions,
          user,
          input: { ...feedInput(pool), sort: searchSort, cursor, limit },
          onlyModelIds: pool,
        });
        return { items, nextCursor };
      })()
    : await collectPage({
        candidates: search.candidates,
        hydrate,
        // A keyset cursor from a sorted page means nothing here: start over.
        offset: typeof cursor === 'number' ? cursor : 0,
        limit,
        excluded,
      });

  audit.candidates(search.state.first);
  if (search.state.refused)
    return audit.refused(
      'refused_correction',
      none,
      browsingLevel,
      async () => search.state.first ?? { ids: [] }
    );
  return audit.done({ ...page, correctedQuery: search.state.correctedQuery }, browsingLevel);
}

/** Hex widths of the stored ModelHashTypes (8, 10, 12, 64). Verbatim 0x-prefixed SSHS_12 values are not matched. */
const FILE_HASH = /^(?:[0-9a-f]{8}|[0-9a-f]{10}|[0-9a-f]{12}|[0-9a-f]{64})$/i;
const MAX_HASH_FILES = 20;

export type HashMatch = { modelId: number; modelVersionId: number };

/** The models holding this hash's files, canonical first, each with its first file's version. */
async function fileHashHolders(query: string): Promise<HashMatch[]> {
  const hash = query.trim();
  if (!FILE_HASH.test(hash)) return [];
  const files = await dbRead.modelFile.findMany({
    ...canonicalHashFileArgs(hash),
    select: { modelVersionId: true, modelVersion: { select: { modelId: true } } },
    take: MAX_HASH_FILES,
  });
  const holders = new Map<number, HashMatch>();
  for (const f of files) {
    const modelId = f.modelVersion.modelId;
    if (!holders.has(modelId)) holders.set(modelId, { modelId, modelVersionId: f.modelVersionId });
  }
  return [...holders.values()];
}

/**
 * How many name or tag matches are ordered ahead of the rest. A prefix match is broad ("wai" also
 * holds every "waifu"), so the model people mean can sit past the 200 most similar.
 */
const NAME_MATCH_WINDOW = 500;

/** Double quotes, straight or typographic: a quoted query asks for the same exact name. */
const QUOTES = /["\u201c\u201d]/g;

const normalizeName = (value: string) =>
  value.normalize('NFKC').replace(QUOTES, ' ').toLowerCase().split(/\s+/).filter(Boolean).join(' ');

/**
 * Tiers, each most liked, then most downloaded: named exactly the query; every query word a whole
 * word of the name ("Kuro Style" for `kuro`); every query word starting a word of the name
 * ("Kuroinu"); tagged exactly the query (ahead of a tag on one of its words); the rest.
 */
async function byExactNameThenPopularity(ids: number[], text: string) {
  const query = normalizeName(text);
  const rows = await dbRead.$queryRaw<
    { id: number; name: string; thumbsUpCount: number; downloadCount: number; exactTag: boolean }[]
  >`
    SELECT m.id, m.name, COALESCE(mm."thumbsUpCount", 0) AS "thumbsUpCount",
      COALESCE(mm."downloadCount", 0) AS "downloadCount",
      -- Tag.name is citext with a unique index (Tag_name_key): an index probe per model.
      EXISTS (SELECT 1 FROM "TagsOnModels" tm WHERE tm."modelId" = m.id
        AND tm."tagId" = ANY(SELECT t.id FROM "Tag" t WHERE t.name = ${query})) AS "exactTag"
    FROM "Model" m LEFT JOIN "ModelMetric" mm ON mm."modelId" = m.id
    WHERE m.id = ANY(${ids}::int[])`;
  const queryWords = nameWords(text);
  const tier = new Map(
    rows.map((r) => {
      if (normalizeName(r.name) === query) return [r.id, 4];
      const words = nameWords(r.name);
      // A tag match on one common word ("style") must not outrank the model named for the query.
      if (queryWords.every((q) => words.includes(q))) return [r.id, 3];
      if (queryWords.every((q) => words.some((w) => w.startsWith(q)))) return [r.id, 2];
      return [r.id, r.exactTag ? 1 : 0];
    })
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const of = (id: number) => byId.get(id);
  // Stable: ties keep the service's order.
  return [...ids].sort(
    (a, b) =>
      (tier.get(b) ?? -1) - (tier.get(a) ?? -1) ||
      (of(b)?.thumbsUpCount ?? -1) - (of(a)?.thumbsUpCount ?? -1) ||
      (of(b)?.downloadCount ?? -1) - (of(a)?.downloadCount ?? -1)
  );
}

/** Words as the `name` index splits them: lowercased, split at anything not a letter or digit. */
const nameWords = (value: string) =>
  value
    .normalize('NFKC')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/**
 * How many of the best matches a sort reorders. A sort over the whole ranking would surface
 * barely related models with high counts; the feed query orders, filters and pages this pool.
 */
const SORT_POOL = 500;

/** The first SORT_POOL candidates, less the excluded. */
async function topCandidates(
  candidates: (offset: number, limit: number) => Promise<number[]>,
  excluded: Set<number> | undefined
) {
  const pool = new Set<number>();
  for (let offset = 0; offset < SORT_POOL; ) {
    const size = Math.min(MAX_CANDIDATE_LIMIT, SORT_POOL - offset);
    const ids = await candidates(offset, size);
    for (const id of ids) if (!excluded?.has(id)) pool.add(id);
    offset += ids.length;
    // A short block is the end of the ranking.
    if (ids.length < size) break;
  }
  return [...pool];
}
