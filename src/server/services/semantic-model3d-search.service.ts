import { Prisma } from '@prisma/client';
import { dbRead } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import type { SemanticModel3DSearchInput } from '~/server/schema/semantic-model3d-search.schema';
import { getModel3DFeedItemsByIds } from '~/server/services/model3d.service';
import {
  model3dSemanticEligibleText,
  model3dThumbnailLevelText,
} from '~/server/services/semantic-model3d-eligibility';
import {
  beginSemanticAudit,
  isNonModClampOn,
  makeRefusalOf,
  type QueryTracker,
  queryVerdictLevel,
  refusedTextCandidates,
  resolveSemanticBrowsingLevel,
  searchViewer,
} from '~/server/services/semantic-query-guard';
import {
  MAX_HITS_PER_USER,
  collectPage,
  searchServiceSource,
  type CandidateFilter,
  type CandidateSource,
  type Hydrate,
  auditedTextCandidates,
  viewerExcludedUserIds,
  withRelativeScoreCutoff,
} from '~/server/services/semantic-search-client';
import { getBlockedBrowsingTags, getBrowsingSettingAddons } from '~/server/services/system-cache';
import { stripBlockedTagIds } from '~/server/utils/blocked-browsing-tags';
import { getAllHiddenForUser } from '~/server/services/user-preferences.service';
import { resolveBrowsingSettingsAddons } from '~/shared/constants/browsing-settings-addons';
import { Flags } from '~/shared/utils/flags';
import type { SessionUser } from '~/types/session';

export { MAX_HITS_PER_USER };

// Picked from prod scores on five queries: keeps the real matches, drops most of the 50-hit tail.
const MIN_SCORE_RATIO = 0.8;

type HydratedModel3D = Awaited<ReturnType<typeof getModel3DFeedItemsByIds>>[number];

const searchServiceCandidates = searchServiceSource('models3d', {
  notFoundMessage: '3D model not found',
});

/**
 * The ids among `ids` the semantic search may show at `browsingLevel`: the index's own rule, read
 * from the database now, and both the model's and its thumbnail's level within the viewer's.
 */
export async function eligibleModel3DIds(ids: number[], browsingLevel: number) {
  if (!ids.length) return new Set<number>();
  const rows = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT m.id
    FROM "Model3D" m
    JOIN "User" u ON u.id = m."userId"
    JOIN "Image" t ON t.id = m."thumbnailImageId"
    WHERE m.id = ANY(${ids}::int[])
      AND ${Prisma.raw(model3dSemanticEligibleText())}
      AND (m."nsfwLevel" & ~${browsingLevel}::int) = 0
      AND (${Prisma.raw(model3dThumbnailLevelText({ ti: 't' }))} & ~${browsingLevel}::int) = 0`;
  return new Set(rows.map((r) => Number(r.id)));
}

export async function searchSemanticModels3D({
  input,
  user: sessionUser,
  asModerator = false,
  track,
  candidateSource = searchServiceCandidates,
}: {
  input: SemanticModel3DSearchInput;
  user?: SessionUser;
  asModerator?: boolean;
  track?: QueryTracker;
  candidateSource?: CandidateSource;
}) {
  const user = searchViewer(sessionUser, asModerator);
  const none = {
    items: [] as HydratedModel3D[],
    nextCursor: undefined,
    correctedQuery: undefined,
    refused: false as boolean,
  };
  let browsingLevel = resolveSemanticBrowsingLevel(
    input.browsingLevel,
    user,
    await isNonModClampOn(user)
  );
  const [hidden, addonData, blockedTags] = await Promise.all([
    getAllHiddenForUser({ userId: user?.id }),
    getBrowsingSettingAddons(),
    getBlockedBrowsingTags(),
  ]);
  // As the 3D feed: a tag that cannot be browsed is dropped, and a filter of only such tags is empty.
  const strip = stripBlockedTagIds(
    input.tagIds,
    blockedTags.map((t) => t.id)
  );
  if (strip.emptyResult) return none;
  const tagIds = strip.tagIds;
  const addonsFor = (level: number) =>
    resolveBrowsingSettingsAddons(addonData, level, { isModerator: user?.isModerator });
  let addons = addonsFor(browsingLevel);
  const audit = beginSemanticAudit({
    index: 'models3d',
    viewer: user,
    query: input.query,
    firstPage: !input.cursor,
  });
  const refusalOf = makeRefusalOf({
    index: 'models3d_semantic',
    track,
    context: () => ({
      browsingLevel,
      disablePoi: addons.disablePoi,
      isModerator: user?.isModerator,
    }),
    audit,
  });
  const refusal = await refusalOf(input.query, 'query');
  const verdictLevel = queryVerdictLevel(refusal, browsingLevel, user?.isModerator);
  const queryRefused = verdictLevel === 'refuse';
  if (!queryRefused && verdictLevel !== browsingLevel) {
    browsingLevel = verdictLevel;
    addons = addonsFor(browsingLevel);
  }

  const excludedUserIds = viewerExcludedUserIds(hidden);
  const excludedTagIds = [
    ...new Set([
      ...addons.excludedTagIds,
      ...hidden.hiddenTags.filter((x) => x.hidden).map((x) => x.id),
    ]),
  ];
  const excludedUsers = new Set(excludedUserIds);
  const excludedTags = new Set(excludedTagIds);
  const filter: CandidateFilter = {
    gate: { kind: 'level', nsfwLevels: Flags.instanceToArray(browsingLevel) },
    tagIds,
    excludedTagIds,
    excludedUserIds,
  };
  // Refused before any search: the audit may run it after the response, for its row only.
  if (queryRefused)
    return audit.refused(
      'refused_query',
      none,
      browsingLevel,
      refusedTextCandidates(candidateSource, {
        text: input.query,
        filter,
        viewer: { isModerator: !!user?.isModerator },
      })
    );

  const perUser = new Map<number, number>();
  let hydrated = 0;
  const hydrate: Hydrate<HydratedModel3D> = async (ids) => {
    // Qdrant only proposes: a point outlives a ban, a hold or a re-rated thumbnail until the
    // ingest catches up, so nothing is shown that the database does not allow now.
    const allowed = await eligibleModel3DIds(ids, browsingLevel);
    const visible = ids.filter((id) => allowed.has(id));
    const byId = new Map(
      (await getModel3DFeedItemsByIds({ ids: visible, user })).map((m) => [m.id, m])
    );
    const kept: HydratedModel3D[] = [];
    // In rank order, so the cap keeps each creator's best matches.
    for (const id of visible) {
      const model = byId.get(id);
      if (!model || excludedUsers.has(model.userId)) continue;
      if (model.tags.some((tagId) => excludedTags.has(tagId))) continue;
      if (tagIds?.some((tagId) => !model.tags.includes(tagId))) continue;
      const count = perUser.get(model.userId) ?? 0;
      if (count >= MAX_HITS_PER_USER) continue;
      perUser.set(model.userId, count + 1);
      kept.push(model);
    }
    hydrated += kept.length;
    return kept;
  };

  const search = auditedTextCandidates({
    source: withRelativeScoreCutoff(candidateSource, MIN_SCORE_RATIO),
    viewer: { isModerator: !!user?.isModerator },
    text: input.query,
    filter,
    audit: (correction) => refusalOf(correction, 'correction'),
  });
  const page = await collectPage({
    candidates: search.candidates,
    hydrate,
    offset: input.cursor ?? 0,
    limit: input.limit,
  });

  // Tells "empty after hydration" apart from "no matches".
  logToAxiom({
    type: 'info',
    name: 'semantic-model3d-search',
    hydrated,
    payload: { returned: search.state.returned, shown: page.items.length },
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
