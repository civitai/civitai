import type { GetServerSidePropsContext } from 'next';
import type { ModelsLandingSeedProps } from '~/components/Model/Landing/models-landing-seed';
import {
  landingSeedInputs,
  seedLandingBrowsingLevel,
} from '~/components/Model/Landing/models-landing-seed';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { applyDomainBrowsingLevels } from '~/server/utils/browsing-level';
import { isRegionRestricted } from '~/server/utils/region-blocking';
import type { ColorDomain } from '~/shared/constants/domain.constants';
import { isMobileUserAgent } from '~/shared/utils/mobile-user-agent';
import type { Session } from '~/types/session';

/**
 * How long a render waits for the seed before it gives up and renders unseeded. Every reply here is
 * cached (Redis) except the signed-in viewer's hidden preferences; a slow seed costs the very time
 * it exists to save, so past this the page renders as without it.
 */
export const MODELS_LANDING_SEED_TIMEOUT_MS = 300;

type Req = GetServerSidePropsContext['req'];
type Res = GetServerSidePropsContext['res'];

type SeedRequest = {
  req: Req;
  res: Res;
  session: Session | null;
  /** `_app`'s settings bootstrap: what the client's `user.getSettings` cache starts from. */
  settings: { showNsfw?: boolean } | null | undefined;
  features: FeatureAccess;
  /** `_app`'s domain, region and verified crawler: what it hands the client's providers. */
  domain: ColorDomain | undefined;
  region: Parameters<typeof isRegionRestricted>[0] | undefined;
  verifiedBot: boolean;
};

/** The calls the seed makes; the defaults are the real server helpers, loaded on first use. */
export type ModelsLandingSeedDeps = {
  createHelpers: (
    ctx: { req: Req; res: Res },
    session: Session | null,
    features: FeatureAccess
  ) => Promise<{
    model: { getLanding: { prefetch: (input: { browsingLevel: number }) => Promise<void> } };
    landingSpotlight: { getCards: { prefetch: (input: { surface: 'Models' }) => Promise<void> } };
  }>;
  prefetchHiddenPreferences: (args: {
    ssg: never;
    req: Req;
    session: Session | null;
    features: FeatureAccess;
  }) => Promise<void>;
  dehydrate: (ssg: never, url: string | undefined) => unknown;
  timeoutMs: number;
};

async function defaultDeps(): Promise<ModelsLandingSeedDeps> {
  const [{ getServerProxySSGHelpers, dehydrateSsgState }, { prefetchHiddenPreferencesForSsr }] =
    await Promise.all([
      import('~/server/utils/server-side-helpers'),
      import('~/server/trpc/feed-go-ssr-prefetch'),
    ]);
  return {
    createHelpers: getServerProxySSGHelpers as never,
    prefetchHiddenPreferences: prefetchHiddenPreferencesForSsr as never,
    dehydrate: dehydrateSsgState as never,
    timeoutMs: MODELS_LANDING_SEED_TIMEOUT_MS,
  };
}

/**
 * The /models landing seed for one server render (`modelsLandingSeed`, docs/features/models-landing.md,
 * Server seed): prefetches Featured, Hot and the hidden preferences the shelves filter by, with the
 * exact inputs the client will ask with, so both render in the HTML.
 *
 * Called from `_app.getInitialProps`' server branch, through a lazy import, once
 * `resolveModelsLandingSeed` has passed. Never throws, and answers null (the page renders unseeded):
 * - for a request carrying an `Authorization` header: the session `_app` read came from its settings
 *   bootstrap, which does not record the key's credential on this request, so the helpers would
 *   serve it with full scope;
 * - when the client's browsing level is not the one the server would serve (a saved level with a bit
 *   the viewer may not use, or over the domain's cap): the procedure would rewrite the prefetched
 *   key, and the client's own query would then miss it;
 * - past `timeoutMs`, or on any failure.
 */
export async function seedModelsLandingForRender(
  request: SeedRequest,
  deps?: Partial<ModelsLandingSeedDeps>
): Promise<ModelsLandingSeedProps | null> {
  const { req, res, session, settings, features, domain, region, verifiedBot } = request;
  try {
    if (req.headers.authorization) return null;

    const user = session?.user;
    const browsingLevel = seedLandingBrowsingLevel({
      user,
      settingsShowNsfw: settings?.showNsfw,
      allowMatureContent: domain !== 'green',
      isRestricted: !!region && isRegionRestricted(region) && !user?.isModerator,
      verifiedBot,
      canViewNsfw: !!features.canViewNsfw,
    });
    // What the procedure's middleware makes of it, on a copy: it rewrites its input in place.
    const served = { browsingLevel };
    applyDomainBrowsingLevels(served, { user, features, req: req as never });
    if (served.browsingLevel !== browsingLevel) return null;

    // Tests pass every call; a render loads the real helpers here, once it is going to seed.
    const {
      createHelpers,
      prefetchHiddenPreferences,
      dehydrate,
      timeoutMs,
    }: ModelsLandingSeedDeps = deps?.createHelpers
      ? ({ timeoutMs: MODELS_LANDING_SEED_TIMEOUT_MS, ...deps } as ModelsLandingSeedDeps)
      : { ...(await defaultDeps()), ...deps };

    const seed = async (): Promise<ModelsLandingSeedProps> => {
      const ssg = await createHelpers({ req, res }, session, features);
      const { landing, spotlight } = landingSeedInputs(browsingLevel);
      await Promise.all([
        ssg.model.getLanding.prefetch(landing),
        ssg.landingSpotlight.getCards.prefetch(spotlight),
        prefetchHiddenPreferences({ ssg: ssg as never, req, session, features }),
      ]);
      return {
        // Success-only, as every page's: a failed query is left to the client.
        trpcState: dehydrate(ssg as never, req.url),
        landingSeed: { compact: isMobileUserAgent(req.headers['user-agent']) },
      };
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    try {
      return await Promise.race([seed(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    console.warn(
      `[models-landing-seed] rendering unseeded: ${e instanceof Error ? e.message : String(e)}`
    );
    return null;
  }
}
