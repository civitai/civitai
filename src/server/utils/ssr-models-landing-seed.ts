import type { GetServerSidePropsContext } from 'next';
import type { ModelsLandingSeedProps } from '~/components/Model/Landing/models-landing-seed';
import {
  landingSeedInputs,
  seedLandingBrowsingLevel,
} from '~/components/Model/Landing/models-landing-seed';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { applyDomainBrowsingLevels } from '~/server/utils/browsing-level';
import { isRegionRestricted } from '~/server/utils/region-blocking';
import { withTimeoutFallback } from '~/server/utils/timeout-helpers';
import type { ColorDomain } from '~/shared/constants/domain.constants';
import { isMobileUserAgent } from '~/shared/utils/mobile-user-agent';
import type { Session } from '~/types/session';

/**
 * Past this the page renders unseeded: a slow seed costs the time it exists to save.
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
 *   the viewer may not use, or over the domain's cap). Conservative: the seed would hold the same
 *   capped rows the client's own fetch returns, but the page renders unseeded rather than seeding
 *   under a level the request did not name;
 * - past `timeoutMs` (`withTimeoutFallback`: the seed keeps running, a late failure is swallowed),
 *   or on any failure.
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
    // The level the procedure would serve (on a copy, as the middleware applies it). A difference
    // only means the request named another level; declining then is a conservative choice.
    const served = { browsingLevel };
    applyDomainBrowsingLevels(served, { user, features, req: req as never });
    if (served.browsingLevel !== browsingLevel) return null;

    // Loaded lazily, so a request that is not seeded never imports the server graph; a caller that
    // supplies all three calls (the tests) loads nothing.
    const {
      createHelpers,
      prefetchHiddenPreferences,
      dehydrate,
      timeoutMs,
    }: ModelsLandingSeedDeps =
      deps?.createHelpers && deps.prefetchHiddenPreferences && deps.dehydrate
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
        // Dehydrates successful queries only; a failed one is left to the client.
        trpcState: dehydrate(ssg as never, req.url),
        landingSeed: { compact: isMobileUserAgent(req.headers['user-agent']) },
      };
    };

    return await withTimeoutFallback<ModelsLandingSeedProps | null>(seed(), timeoutMs, null);
  } catch (e) {
    console.warn(
      `[models-landing-seed] rendering unseeded: ${e instanceof Error ? e.message : String(e)}`
    );
    return null;
  }
}
