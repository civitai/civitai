import { CacheTTL } from '~/server/common/constants';
import { ModelSort } from '~/server/common/enums';
import { logToAxiom } from '~/server/logging/client';
import { REDIS_KEYS } from '~/server/redis/client';
import { getAllModelsSchema } from '~/server/schema/model.schema';
import { coverageAudience } from '~/server/services/generation/coverage-source';
import {
  getModelsWithImagesAndModelVersions,
  getPersonalLeadModelIds,
} from '~/server/services/model.service';
import { isPersonalHotLeadViewer } from '~/server/services/personal-hot-lead.service';
import { fetchThroughCache } from '~/server/utils/cache-helpers';
import { SHARED_CACHE_SLIM_IMAGES } from '~/server/utils/model-getall-images';
import type { DomainColor } from '~/shared/utils/prisma/enums';
import type { SessionUser } from '~/types/session';

export const LANDING_HOT_LIMIT = 12;
// Never above PERSONAL_LEAD_K: the shelf shows the lead and does not top up.
export const FOR_YOU_SHELF_LIMIT = 7;
export const FOR_YOU_SHELF_MIN = 4;
export const RECENT_SHELF_LIMIT = 12;

type Hydrate = typeof getModelsWithImagesAndModelVersions;
type HydrateOptions = Omit<Parameters<Hydrate>[0], 'input' | 'onlyModelIds'>;
export type LandingModel = Awaited<ReturnType<Hydrate>>['items'][number];

/** The input a client asking for Hot gets, with the schema's defaults. */
const hotInput = (browsingLevel: number, limit: number) =>
  getAllModelsSchema.parse({ sort: ModelSort.Hot, browsingLevel, limit });

/**
 * Hot as a signed-out viewer sees it, shared by every caller at this domain and level: no viewer
 * enters the query or the key, so a cached entry can never carry one viewer's view to another.
 */
export function getLandingHot(
  { browsingLevel, domain }: { browsingLevel: number; domain?: DomainColor },
  hydrate: Hydrate = getModelsWithImagesAndModelVersions
) {
  return fetchThroughCache(
    `${REDIS_KEYS.CACHES.MODELS_LANDING_HOT}:${domain ?? 'none'}:${browsingLevel}`,
    async () => {
      const { items } = await hydrate({
        input: hotInput(browsingLevel, LANDING_HOT_LIMIT),
        user: undefined,
        coverage: await coverageAudience(undefined),
        domain,
        ...SHARED_CACHE_SLIM_IMAGES,
      });
      return items;
    },
    { ttl: CacheTTL.sm }
  );
}

/** Models by id, in the order given; ids that do not resolve for this viewer drop out. */
async function hydrateInOrder(
  ids: number[],
  browsingLevel: number,
  options: HydrateOptions,
  hydrate: Hydrate
) {
  if (!ids.length) return [];
  const { items } = await hydrate({
    ...options,
    input: hotInput(browsingLevel, ids.length),
    onlyModelIds: ids,
  });
  const position = new Map(ids.map((id, index) => [id, index]));
  return items
    .filter((item) => position.has(item.id))
    .sort((a, b) => position.get(a.id)! - position.get(b.id)!);
}

/**
 * The viewer's personal Hot lead as a shelf. Empty unless the viewer signed in with a session or a
 * full-access key, is in the personal-hot-lead cohort, and the lead resolves to enough models to
 * fill a row.
 */
export async function getForYouShelf(
  {
    user,
    fullCredential,
    browsingLevel,
    options,
  }: {
    user?: SessionUser;
    fullCredential: boolean;
    browsingLevel: number;
    options: HydrateOptions;
  },
  deps: {
    isCohort?: (user: SessionUser) => Promise<boolean>;
    leadIds?: typeof getPersonalLeadModelIds;
    hydrate?: Hydrate;
  } = {}
): Promise<LandingModel[]> {
  const {
    isCohort = isPersonalHotLeadViewer,
    leadIds = getPersonalLeadModelIds,
    hydrate = getModelsWithImagesAndModelVersions,
  } = deps;
  if (!user || !fullCredential) return [];
  if (!(await isCohort(user))) return [];

  const ids = await leadIds({ userId: user.id, browsingLevel, firstPage: true });
  const items = (await hydrateInOrder(ids, browsingLevel, options, hydrate)).slice(
    0,
    FOR_YOU_SHELF_LIMIT
  );
  const shown = items.length >= FOR_YOU_SHELF_MIN ? items : [];
  logToAxiom({
    type: 'info',
    name: 'personal-hot-lead',
    payload: { source: 'landing-shelf', size: ids.length, shown: shown.length },
  });
  return shown;
}

/** The models the viewer opened recently, in the order the client keeps them. */
export function getRecentShelf(
  {
    ids,
    browsingLevel,
    options,
  }: { ids: number[]; browsingLevel: number; options: HydrateOptions },
  hydrate: Hydrate = getModelsWithImagesAndModelVersions
) {
  return hydrateInOrder(
    [...new Set(ids)].slice(0, RECENT_SHELF_LIMIT),
    browsingLevel,
    options,
    hydrate
  );
}
