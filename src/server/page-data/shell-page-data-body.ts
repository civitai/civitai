import type { NextApiRequest } from 'next';
import { resolveChatSettings } from '~/server/schema/chat.schema';
import type { UserSettingsChat } from '~/server/schema/chat.schema';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import {
  computeUserFeatureFlagsOverlay,
  getFliptGatedEligibility,
} from '~/server/services/feature-flags.service';
import type {
  bootstrapSession,
  resolveSettingsBootstrapSeeds,
} from '~/server/services/settings-bootstrap.service';
import { getRegion } from '~/server/utils/region-blocking';

/**
 * What every static shell's page-data endpoint (`/api/page-data/*`) shares: its cache rule and the
 * body the shell boot adopts. Each endpoint keeps its own session lookup, flag gate, preview and
 * ban handling, and page resolver (the raw-session and preview-gate ledgers read those in the route
 * files themselves).
 */

/** The body is the viewer's own, so every answer — errors included — is private and unstored. */
export const PAGE_DATA_CACHE_CONTROL = 'private, no-store';

/** A value as the page receives it in `__NEXT_DATA__`: dates as ISO strings, no `undefined`. */
export const jsonRoundTrip = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

type BootstrapSeeds = Awaited<ReturnType<typeof resolveSettingsBootstrapSeeds>>;

/**
 * The 200 body of a shell page-data endpoint: the bootstrap seeds, the flags and their per-user
 * overlay, chat settings, region, `adsGated` and the page's `trpcState`. Named one by one, under
 * the `pageProps` names `_app` gives them, so a field the bootstrap gains later is published by
 * neither endpoint until it is added here, for both.
 */
export function shellPageDataBody({
  req,
  session,
  flags,
  bootstrap,
  adsGated,
  trpcState,
}: {
  req: NextApiRequest;
  session: ReturnType<typeof bootstrapSession>;
  flags: FeatureAccess;
  /** Already JSON round-tripped, as a server render's bootstrap is. */
  bootstrap: BootstrapSeeds;
  adsGated: boolean;
  trpcState: unknown;
}) {
  const { settings } = bootstrap;
  let userFeatureFlags: FeatureAccess | undefined;
  let chatSettings: UserSettingsChat | undefined;
  if (session?.user && settings) {
    userFeatureFlags = computeUserFeatureFlagsOverlay(
      settings.features,
      flags,
      getFliptGatedEligibility({ user: session.user, host: req.headers.host, req })
    );
    chatSettings = resolveChatSettings(settings.chat);
  }
  return {
    session,
    settings,
    tosMeta: bootstrap.tosMeta,
    announcements: bootstrap.announcements,
    siteAnnouncementsOff: bootstrap.siteAnnouncementsOff,
    following: bootstrap.following,
    browsingSettingsAddons: bootstrap.browsingSettingsAddons,
    liveNow: bootstrap.liveNow,
    navBanners: bootstrap.navBanners,
    siteAlerts: bootstrap.siteAlerts,
    eventSeeds: bootstrap.eventSeeds,
    flags,
    userFeatureFlags,
    chatSettings,
    region: getRegion(req),
    adsGated,
    trpcState,
  };
}
