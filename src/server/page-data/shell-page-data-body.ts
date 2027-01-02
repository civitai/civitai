import type { NextApiRequest, NextApiResponse } from 'next';
import {
  encodeShellMainImageHeader,
  SHELL_MAIN_IMAGE_HEADER,
  SHELL_MAIN_IMAGE_SIZES_HEADER,
  SHELL_MAIN_IMAGE_SRCSET_HEADER,
} from '~/components/Shell/shell-page-data';
import { logToAxiom } from '~/server/logging/client';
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
import { getRegion, isViewerRegionRestricted } from '~/server/utils/region-blocking';
import { getRequestDomainColor } from '~/server/utils/server-domain';
import {
  domainAllowsMatureContent,
  signedInViewerBlurLevels,
} from '~/components/BrowsingLevel/blur-levels';
import type { UserContentSettings } from '~/server/schema/user.schema';

/**
 * What every static shell's page-data endpoint (`/api/page-data/*`) shares: its cache rule and the
 * body the shell boot adopts. Each endpoint keeps its own session lookup, flag gate, preview and ban
 * handling, and page resolver (the raw-session and preview-gate ledgers read those in the route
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

/**
 * The `ImageGuard2` blur levels the page this body boots renders with, from what the body hands the
 * client: the session, the `settings` seed, the region, and the domain of `req`'s host (the page's
 * own: `AppProvider`'s `allowMatureContent`). `undefined` — not known, so a caller withholds
 * anything that depends on it — for no signed-in viewer, or no settings (a failed read leaves
 * `user.getSettings` unseeded, and the client's answer can change when its own fetch lands).
 */
export function shellViewerBlurLevels({
  req,
  session,
  settings,
}: {
  req: NextApiRequest;
  session: ReturnType<typeof bootstrapSession>;
  settings: UserContentSettings | undefined;
}): number | undefined {
  const user = session?.user;
  if (!user || !settings) return undefined;
  return signedInViewerBlurLevels({
    user,
    settings,
    allowMatureContent: domainAllowsMatureContent(getRequestDomainColor(req)),
    isRestricted: isViewerRegionRestricted(getRegion(req), user),
  });
}

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

/** The request the page's main `<img>` makes: its `src`, and its `srcset`/`sizes` when it has them. */
export type ShellMainImage = { url: string; srcSet?: string; sizes?: string };

/**
 * Sends a 200's headers now, ahead of its body: the page's main image for this viewer
 * (`SHELL_MAIN_IMAGE_HEADER`, and `SHELL_MAIN_IMAGE_SRCSET_HEADER` / `SHELL_MAIN_IMAGE_SIZES_HEADER`
 * when the `<img>` has a `srcset` / `sizes`), so the shell's head script can start the image while the body is still being
 * computed. Per viewer, so a response header and never part of the cached shell HTML.
 *
 * `Cache-Control` is set again, last: a procedure may have written its own on the way here, and
 * after the flush nothing can replace this one. From here the status is a fixed 200: a later
 * failure can only end the response with no body (`failShellPageData`), which `readShellResponse`
 * treats as unusable, and the body goes out with `endShellPageData`.
 */
export function flushShellPageDataHeaders(
  res: NextApiResponse,
  mainImage: ShellMainImage | string | undefined
) {
  const image = typeof mainImage === 'string' ? { url: mainImage } : mainImage;
  if (image?.url) {
    res.setHeader(SHELL_MAIN_IMAGE_HEADER, encodeShellMainImageHeader(image.url));
    if (image.srcSet) {
      res.setHeader(SHELL_MAIN_IMAGE_SRCSET_HEADER, encodeShellMainImageHeader(image.srcSet));
    }
    if (image.sizes) {
      res.setHeader(SHELL_MAIN_IMAGE_SIZES_HEADER, encodeShellMainImageHeader(image.sizes));
    }
  }
  res.setHeader('Content-Type', JSON_CONTENT_TYPE);
  res.setHeader('Cache-Control', PAGE_DATA_CACHE_CONTROL);
  res.statusCode = 200;
  res.flushHeaders();
}

/** The body of a 200 whose headers `flushShellPageDataHeaders` sent: ONE write, whole or absent. */
export function endShellPageData(res: NextApiResponse, body: unknown) {
  res.end(JSON.stringify(body));
}

/**
 * A page-data endpoint's failure: a private 500 before the flush; after it, the 200 ended with no
 * body (the client does not adopt it). Logged either way — after the flush this is the only
 * place that says so.
 */
export function failShellPageData(
  res: NextApiResponse,
  send: (status: number, body: unknown) => void,
  { route, error }: { route: string; error: unknown }
) {
  logToAxiom({
    type: 'error',
    name: 'page-data failed',
    route,
    afterFlush: res.headersSent,
    message: error instanceof Error ? error.message : String(error),
  });
  if (!res.headersSent) send(500, { error: 'Page data unavailable' });
  else if (!res.writableEnded) res.end();
}
