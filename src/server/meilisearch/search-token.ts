import type { TokenIndexRules } from 'meilisearch';
import { MeiliSearch } from 'meilisearch';
import { indexBrowsingLevelClause } from '~/components/Search/search-filters';
import { env } from '~/env/server';
import type { SearchKeyProbeResult } from '~/server/meilisearch/search-key-pair';
import { isInvalidApiKey, searchTokenKeys } from '~/server/meilisearch/search-key-pair';
import { outboundFetch } from '~/server/utils/fetch-timeout';
import {
  ARTICLES_SEARCH_INDEX,
  BOUNTIES_SEARCH_INDEX,
  COLLECTIONS_SEARCH_INDEX,
  COMICS_SEARCH_INDEX,
  MODELS_SEARCH_INDEX,
  PROXY_ONLY_SEARCH_INDEXES,
  TOOLS_SEARCH_INDEX,
  USERS_SEARCH_INDEX,
} from '~/server/common/constants';
import { RETIRED_SEARCH_INDEXES } from '~/server/search-index/retired-indexes';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { Availability } from '~/shared/utils/prisma/enums';

const SITE_SEARCH_INDEXES = [
  MODELS_SEARCH_INDEX,
  ARTICLES_SEARCH_INDEX,
  USERS_SEARCH_INDEX,
  COLLECTIONS_SEARCH_INDEX,
  BOUNTIES_SEARCH_INDEX,
  TOOLS_SEARCH_INDEX,
  COMICS_SEARCH_INDEX,
];

const grantedIndexes = (retired: readonly string[]) =>
  SITE_SEARCH_INDEXES.filter(
    (index) => !retired.includes(index) && !PROXY_ONLY_SEARCH_INDEXES.includes(index)
  );

// Every index the browser searches with its token, less the retired and proxy-only ones. A token
// grants only what is listed here, so an index missing from this list stops working on the token
// path rather than being searchable without its rules.
export const BROWSER_SEARCH_INDEXES = grantedIndexes(RETIRED_SEARCH_INDEXES);

export const SEARCH_TOKEN_TTL_MS = 60 * 60 * 1000;

export type SearchTokenViewer = {
  id?: number | null;
  isModerator?: boolean | null;
  /** The site's content-level cap; `null` only where the site caps nothing. Missing means SFW. */
  browsingLevelCap?: number | null;
} | null;

function tokenBrowsingLevelCap(viewer?: SearchTokenViewer) {
  const cap = viewer?.browsingLevelCap;
  if (cap === null) return undefined;
  return typeof cap === 'number' && Number.isInteger(cap) && cap > 0 ? cap : sfwBrowsingLevelsFlag;
}

/**
 * Filters Meilisearch applies to every query made with the viewer's token, on top of whatever the
 * client sends. Moderators skip the privacy rules but not the site's content level. A rule key is
 * itself a grant, so a retired index gets no entry at all; its filter stays here so restoring the
 * index restores the filter with it.
 */
export function buildSearchRules(
  viewer?: SearchTokenViewer,
  retired: readonly string[] = RETIRED_SEARCH_INDEXES
): Record<string, TokenIndexRules> {
  const viewerId = Number(viewer?.id);
  const own = Number.isInteger(viewerId) && viewerId > 0 ? ` OR user.id = ${viewerId}` : '';
  const filters: Record<string, string> = viewer?.isModerator
    ? {}
    : {
        [MODELS_SEARCH_INDEX]: `(poi != true${own}) AND (availability != ${Availability.Private}${own})`,
      };
  const cap = tokenBrowsingLevelCap(viewer);
  return Object.fromEntries(
    grantedIndexes(retired).map((index) => {
      const levelClause = cap === undefined ? null : indexBrowsingLevelClause(index, cap);
      const clauses = [filters[index], levelClause].filter((clause): clause is string => !!clause);
      if (!clauses.length) return [index, {}];
      const filter =
        clauses.length === 1 ? clauses[0] : clauses.map((clause) => `(${clause})`).join(' AND ');
      return [index, { filter }];
    })
  );
}

const SEARCH_TOKEN_KEY_PROBE_TIMEOUT_MS = 2_000;

/**
 * Whether the backend accepts `key`: a `limit: 0` search of the first index tokens grant, which
 * the signing key must be able to read for its tokens to work at all.
 */
export async function probeSearchTokenKey(key: string): Promise<SearchKeyProbeResult> {
  const host = (env.SEARCH_INTERNAL_HOST ?? env.NEXT_PUBLIC_SEARCH_HOST ?? '').replace(/\/+$/, '');
  const index = BROWSER_SEARCH_INDEXES[0];
  if (!host || !index) return 'error';
  try {
    const res = await outboundFetch(`${host}/indexes/${encodeURIComponent(index)}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ limit: 0 }),
      timeoutMs: SEARCH_TOKEN_KEY_PROBE_TIMEOUT_MS,
    });
    const body = (await res.json().catch(() => undefined)) as { code?: unknown } | undefined;
    if (res.ok) return 'ok';
    return isInvalidApiKey(res.status, body?.code) ? 'invalid' : 'error';
  } catch {
    return 'error';
  }
}

/**
 * `null` when no signing key is configured: the browser then searches through `/api/search`.
 * While the keys are rotated (SEARCH_TOKEN_API_KEY_NEXT), the token is signed with the key the
 * backend accepts, checked at most once per SEARCH_KEY_VERIFY_INTERVAL_MS before signing
 * (`SearchKeyPair.verify`). `recheck` (the browser asking again after the backend refused its
 * token) forces a check at the shorter SEARCH_KEY_FORCED_VERIFY_INTERVAL_MS.
 */
export async function mintSearchToken(
  viewer?: SearchTokenViewer,
  now = Date.now(),
  { recheck = false }: { recheck?: boolean } = {}
): Promise<{ token: string; expiresAt: number } | null> {
  const keys = searchTokenKeys();
  const apiKeyUid = env.SEARCH_TOKEN_API_KEY_UID;
  if (!keys.current || !apiKeyUid || !env.NEXT_PUBLIC_SEARCH_HOST) return null;

  await keys.verify(probeSearchTokenKey, { force: recheck });
  const apiKey = keys.key as string;
  const expiresAt = now + SEARCH_TOKEN_TTL_MS;
  const client = new MeiliSearch({ host: env.NEXT_PUBLIC_SEARCH_HOST, apiKey });
  const token = client.generateTenantToken(apiKeyUid, buildSearchRules(viewer), {
    expiresAt: new Date(expiresAt),
  });
  return { token, expiresAt };
}
