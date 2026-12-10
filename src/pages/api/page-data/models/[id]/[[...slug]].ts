import type { GetServerSidePropsContext, NextApiRequest, NextApiResponse } from 'next';
import { logToAxiom } from '~/server/logging/client';
import { MODEL_PAGE_ROUTE, resolveModelDetailPageData } from '~/server/page-data/model-detail';
import { resolveChatSettings } from '~/server/schema/chat.schema';
import type { UserSettingsChat } from '~/server/schema/chat.schema';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import {
  computeUserFeatureFlagsOverlay,
  getFeatureFlagsAsync,
  getFliptGatedEligibility,
} from '~/server/services/feature-flags.service';
import { getServerAuthSession } from '~/server/auth/get-server-auth-session';
import { withModeratorRightsFor } from '~/server/auth/full-user-credential';
import { getRequestCredential } from '~/server/auth/request-credential';
import {
  bootstrapSession,
  resolveSettingsBootstrapSeeds,
  settingsBootstrapRequest,
} from '~/server/services/settings-bootstrap.service';
import { getRegion } from '~/server/utils/region-blocking';
import { syncShellRouteCookie } from '~/server/shell/shell-response';
import {
  dehydrateSsgState,
  getServerProxySSGHelpers,
  resolveAdsGated,
} from '~/server/utils/server-side-helpers';
import { refusePreviewApiRequest } from '~/server/auth/preview-api-gate';

/**
 * `GET /api/page-data/models/[id]/[[...slug]]` — everything a server render of
 * `/models/[id]/[[...slug]]` computes for ITS viewer, in one response, for the page's static
 * (viewer-independent) shell to read instead of being rendered per viewer: the settings bootstrap
 * and the session, the feature flags and their per-user overlay, chat settings, region,
 * `adsGated`, and the page's `trpcState`. The body has the members of the image page's
 * (`/api/page-data/images/[imageId]`), under the same names, so the shared shell boot
 * (`~/components/Shell`) adopts it unchanged.
 *
 * Its server data is the page's own resolver (`resolveModelDetailPageData`) with `pageData` set:
 * the same 404, access and slug decisions, and the `ssrSignedInSkipPrefetch` `skip` arm's
 * prefetches (`model.getById`, the hidden preferences); the client fetches the rest after mount,
 * as it does on that arm today.
 *
 * Any answer but a 200 sends the shell page to a full render (`?civ-shell=0`, `shellFallbackUrl`),
 * which then decides for itself: 404 where the page is a 404, 409 where the page redirects to its
 * canonical slug URL (the full render issues the redirect), 500 on any failure.
 *
 * 🔴 The body is the viewer's own, so every answer — errors included — is `private, no-store`,
 * set first and again just before the body is sent, so a header a procedure wrote on the way
 * cannot survive. Deliberately NOT `PublicEndpoint`, which stamps `public, s-maxage=300`.
 *
 * The session lookup gets the REAL response and runs first: it may roll the session cookie, which
 * a viewer of a shell page has no other request to do.
 *
 * Gated by the `shell-models` flag (dark): 404 for anyone it is off for, decided after the session
 * lookup alone (the flag is per user) — no bootstrap seed and no page data is read for them. It
 * keeps the route's `civ-shell-models` cookie in step with that flag
 * (`~/server/shell/shell-response`). Region blocking is the proxy's (`/api/page-data` is in its
 * matcher).
 */

const CACHE_CONTROL = 'private, no-store';

const jsonRoundTrip = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', CACHE_CONTROL);
  const send = (status: number, body: unknown) => {
    res.setHeader('Cache-Control', CACHE_CONTROL);
    res.status(status).json(body);
  };

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return send(405, { error: 'Method not allowed' });
  }

  try {
    // The session, from the request a server render's bootstrap reads (fixed path, so a `?token=`
    // here never replaces the cookie viewer), on the REAL response and the viewer's own host. The
    // credential the lookup records goes on THIS request's context, where the tRPC context reads it.
    const sessionContext = ((req as { context?: Record<string, unknown> }).context ??= {});
    const sessionRequest = settingsBootstrapRequest(req, {
      host: req.headers.host,
      context: sessionContext,
    });
    if (await refusePreviewApiRequest(sessionRequest as unknown as NextApiRequest, res)) return;
    // JSON round-tripped as a server render's bootstrap is, so the procedures below see the
    // session `_app` seeds a render's `req.session` with.
    const session = jsonRoundTrip(
      bootstrapSession(await getServerAuthSession({ req: sessionRequest, res }))
    );

    // The same evaluation as `_app` and `createServerSideProps`, before anything else is read.
    const flags = await getFeatureFlagsAsync({
      user: withModeratorRightsFor(session?.user, getRequestCredential(sessionRequest)),
      req,
    });
    if (!flags.shellModels) {
      syncShellRouteCookie(req, res, 'models', false);
      return send(404, { error: 'Not found' });
    }

    // The seeds, from the exact request a server render's bootstrap reads, so the host-derived
    // ones are the page's. Started now, read once the page data is decided; never left unhandled
    // on the early answers below.
    const bootstrapSeeds = resolveSettingsBootstrapSeeds(
      settingsBootstrapRequest(req),
      session,
      sessionContext
    );
    bootstrapSeeds.catch(() => undefined);

    const ssg = await getServerProxySSGHelpers({ req, res }, session, { ...flags });
    // As Next hands the page: the route params, and a query holding them and the search params.
    const ctx = {
      params: { id: req.query.id, slug: req.query.slug },
      query: req.query,
      req,
      res,
    } as unknown as Pick<GetServerSidePropsContext, 'params' | 'query' | 'req' | 'res'>;
    const result = await resolveModelDetailPageData({
      ctx,
      ssg,
      session,
      features: flags,
      pageData: true,
    });
    if ('notFound' in result) return send(404, { error: 'Not found' });
    if ('redirect' in result) return send(409, { error: 'Not the canonical URL' });
    const bootstrap = jsonRoundTrip(await bootstrapSeeds);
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

    // Refreshes the route cookie for a signed-in viewer, from this private response.
    syncShellRouteCookie(req, res, 'models', !!session?.user, { refresh: true });
    // Named one by one, under the `pageProps` names `_app` gives them, so a field the bootstrap
    // gains later is not published here unreviewed.
    send(200, {
      session,
      settings,
      tosMeta: bootstrap.tosMeta,
      announcements: bootstrap.announcements,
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
      adsGated: resolveAdsGated(result, flags),
      trpcState: dehydrateSsgState(ssg, req.url),
    });
  } catch (e) {
    logToAxiom({
      type: 'error',
      name: 'page-data failed',
      route: MODEL_PAGE_ROUTE,
      message: e instanceof Error ? e.message : String(e),
    });
    if (!res.headersSent) send(500, { error: 'Page data unavailable' });
    else if (!res.writableEnded) res.end();
  }
}
