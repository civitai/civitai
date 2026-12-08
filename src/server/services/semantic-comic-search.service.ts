import { NsfwLevel } from '~/server/common/enums';
import { dbRead } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import type { SemanticComicSearchInput } from '~/server/schema/semantic-comic-search.schema';
import {
  getComicSearchRecords,
  type ComicSearchIndexRecord,
} from '~/server/search-index/comics.search-index';
import { shapeComicHit } from '~/server/services/site-search.service';
import { getAllHiddenForUser } from '~/server/services/user-preferences.service';
import { getBrowsingSettingAddons } from '~/server/services/system-cache';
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
} from '~/server/services/semantic-search-client';
import { resolveBrowsingSettingsAddons } from '~/shared/constants/browsing-settings-addons';
import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { Flags } from '~/shared/utils/flags';
import type { SessionUser } from '~/types/session';

export { MAX_HITS_PER_USER };

const searchServiceCandidates = searchServiceSource('comics', {
  notFoundMessage: 'Comic not found',
});

/**
 * Every rated level whose bits all lie inside `browsingLevel`. A comic's level is its chapters'
 * levels combined, and the comics feed lists one only when all of them are allowed (as the
 * Meilisearch comics filter does); an unrated comic is left out.
 */
export function levelsWithin(browsingLevel: number) {
  // Only real level bits: the input is unbounded, and the submasks double with each bit.
  const level = browsingLevel & (allBrowsingLevelsFlag | NsfwLevel.Blocked);
  const levels: number[] = [];
  for (let m = level; m > 0; m = (m - 1) & level) levels.push(m);
  return levels.sort((a, b) => a - b);
}

const withinLevel = (levels: number[], browsingLevel: number) => {
  const level = Flags.arrayToInstance(levels);
  return level > 0 && (level & ~browsingLevel) === 0;
};

export async function searchSemanticComics({
  input,
  user: sessionUser,
  asModerator,
  browsingLevelCap,
  track,
  candidateSource = searchServiceCandidates,
}: {
  input: SemanticComicSearchInput;
  user?: SessionUser;
  /** `actsAsModerator(ctx)`: the moderator view comes from the credential, not the account's role. */
  asModerator: boolean;
  /** The site's cap (requestDomainBrowsingLevelCap); undefined on an uncapped site. */
  browsingLevelCap: number | undefined;
  track?: QueryTracker;
  candidateSource?: CandidateSource;
}) {
  const user = searchViewer(sessionUser, asModerator);
  const none = {
    items: [] as ComicSearchIndexRecord[],
    nextCursor: undefined,
    correctedQuery: undefined,
    refused: false as boolean,
  };
  let browsingLevel = resolveSemanticBrowsingLevel(
    input.browsingLevel,
    user,
    await isNonModClampOn(user)
  );
  const [hidden, addonData] = await Promise.all([
    getAllHiddenForUser({ userId: user?.id }),
    getBrowsingSettingAddons(),
  ]);
  const { disablePoi } = resolveBrowsingSettingsAddons(addonData, browsingLevel, {
    isModerator: user?.isModerator,
  });
  const audit = beginSemanticAudit({
    index: 'comics',
    viewer: user,
    query: input.query,
    firstPage: !input.cursor,
  });
  const refusalOf = makeRefusalOf({
    index: 'comics_semantic',
    track,
    context: () => ({ browsingLevel, disablePoi, isModerator: user?.isModerator }),
    audit,
  });
  const refusal = await refusalOf(input.query, 'query');
  const verdictLevel = queryVerdictLevel(refusal, browsingLevel, user?.isModerator);
  const queryRefused = verdictLevel === 'refuse';
  if (!queryRefused) browsingLevel = verdictLevel;

  const excludedUserIds = viewerExcludedUserIds(hidden);
  const excluded = new Set(excludedUserIds);
  const filter: CandidateFilter = {
    gate: { kind: 'level', nsfwLevels: levelsWithin(browsingLevel) },
    excludedUserIds,
    anyOf: { genre: input.genres?.length ? input.genres : undefined },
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
  const hydrate: Hydrate<ComicSearchIndexRecord> = async (ids) => {
    // The index's own rows and rule: Qdrant only proposes candidates, and a point can outlive the
    // comic's eligibility (a ban or a flagged panel changes no project row).
    const records = await getComicSearchRecords(dbRead, ids);
    const byId = new Map(records.map((c) => [c.id, c]));
    const kept: ComicSearchIndexRecord[] = [];
    // In rank order, so the cap keeps each creator's best matches.
    for (const id of ids) {
      const comic = byId.get(id);
      if (!comic || comic.user.deletedAt) continue;
      // The payload's level can be stale; the viewer's level is checked again on the row.
      if (!withinLevel(comic.nsfwLevel, browsingLevel)) continue;
      if (excluded.has(comic.userId)) continue;
      const count = perUser.get(comic.userId) ?? 0;
      if (count >= MAX_HITS_PER_USER) continue;
      perUser.set(comic.userId, count + 1);
      // A capped site's cover rule, as the search proxy applies it to Meilisearch hits.
      kept.push(shapeComicHit(comic, browsingLevelCap) as ComicSearchIndexRecord);
    }
    hydrated += kept.length;
    return kept;
  };

  const search = auditedTextCandidates({
    source: candidateSource,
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
    name: 'semantic-comic-search',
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
