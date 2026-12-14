import type { NextApiRequest, NextApiResponse } from 'next';
import {
  encodeShellMainImageHeader,
  SHELL_MAIN_IMAGE_HEADER,
} from '~/components/Shell/shell-page-data';
import { logToAxiom } from '~/server/logging/client';
import {
  imageDetailMainImageUrlFor,
  startImageDetailPageData,
} from '~/server/page-data/image-detail';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';
import {
  jsonRoundTrip,
  PAGE_DATA_CACHE_CONTROL as CACHE_CONTROL,
  shellPageDataBody,
} from '~/server/page-data/shell-page-data-body';
import { getServerAuthSession } from '~/server/auth/get-server-auth-session';
import { withModeratorRightsFor } from '~/server/auth/full-user-credential';
import { getRequestCredential } from '~/server/auth/request-credential';
import {
  bootstrapSession,
  resolveSettingsBootstrapSeeds,
  settingsBootstrapRequest,
} from '~/server/services/settings-bootstrap.service';
import { syncShellRouteCookie } from '~/server/shell/shell-response';
import {
  dehydrateSsgState,
  getServerProxySSGHelpers,
  resolveAdsGated,
} from '~/server/utils/server-side-helpers';
import { refusePreviewApiRequest } from '~/server/auth/preview-api-gate';

/**
 * `GET /api/page-data/images/[imageId]` — everything a server render of `/images/[imageId]`
 * computes for ITS viewer, in one response: the settings bootstrap and the session, the feature
 * flags and their per-user overlay, chat settings, region, `adsGated`, and the page's `trpcState` —
 * plus, in the `SHELL_MAIN_IMAGE_HEADER` response header, the URL of the page's main image for
 * this viewer, for the shell to preload.
 * It is what the static (viewer-independent) shell of the page reads instead of being rendered
 * per viewer.
 *
 * Headers (main-image URL, route cookie, `private, no-store`) are flushed once the main image is
 * decided, so the shell can start the image before the body is done. After the flush the status
 * is a fixed 200: a later failure ends the response with no body, which `readShellResponse`
 * treats as unusable; the body goes out with `res.end` because no header can be set.
 *
 * Built from the same pieces as the render: the page's resolver (`~/server/page-data/image-detail`),
 * the SSG helpers and dehydrate of `createServerSideProps`, and the bootstrap's request builder and
 * seeds (`settingsBootstrapRequest`, `resolveSettingsBootstrapSeeds`). Not shared, and pinned by tests
 * instead: `trpcState` equal to the page's for the same viewer, and the bootstrap request (`?token=`
 * ignored, the render's host for the seeds). The chat-settings and overlay seeds mirror `_app`'s by
 * hand.
 *
 * 🔴 The body is the viewer's own, so every answer — errors included — is `private, no-store`, set
 * first and again just before the headers go out (the flush, or a non-200's `send`), so a header a
 * procedure wrote on the way cannot survive. Deliberately NOT `PublicEndpoint`, which stamps
 * `public, s-maxage=300`.
 *
 * The session lookup gets the REAL response, and runs before anything else: it may roll the
 * session cookie on it, which is the point — a viewer of a shell page has no other request that
 * would — and that cookie is then set before the flush.
 *
 * Gated by the `shell-images` flag: 404 for anyone it is off for. Only the session lookup runs
 * first (the flag is per user); no bootstrap seed and no page data is read for them. It keeps the
 * route's `civ-shell-images` cookie in step with that flag (`~/server/shell/shell-response`).
 * Region blocking is the proxy's (`apiRegionBlockMiddleware`; `/api/page-data` is in its matcher).
 */

const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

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
    // here never replaces the cookie viewer), with two differences: the REAL response, so the
    // session cookie can roll, and the viewer's own host, which that cookie's Domain comes from.
    // The credential the lookup records goes on THIS request's context, where the tRPC context
    // below reads it.
    const sessionContext = ((req as { context?: Record<string, unknown> }).context ??= {});
    const sessionRequest = settingsBootstrapRequest(req, {
      host: req.headers.host,
      context: sessionContext,
    });
    // Dev-database previews: the gate decides on this same fixed-path request, so a `?token=` on
    // the real URL is not what it resolves either.
    if (await refusePreviewApiRequest(sessionRequest as unknown as NextApiRequest, res)) return;
    // JSON round-tripped exactly as a server render's bootstrap is
    // (`resolveSettingsBootstrapForRender`), so the session the procedures below see is the one
    // `_app` seeds a render's `req.session` with — dates as ISO strings, not `Date`s.
    const session = jsonRoundTrip(
      bootstrapSession(await getServerAuthSession({ req: sessionRequest, res }))
    );

    // The same evaluation as both `_app` (which passes the request's own host) and
    // `createServerSideProps`. Decided before the rest of the bootstrap is read.
    const flags = await getFeatureFlagsAsync({
      user: withModeratorRightsFor(session?.user, getRequestCredential(sessionRequest)),
      req,
    });
    // The route cookie follows the flag from here too: a viewer the flag went off for stops being
    // considered for the shell, and one it is on for keeps the cookie from expiring.
    if (!flags.shellImages) {
      syncShellRouteCookie(req, res, 'images', false);
      return send(404, { error: 'Not found' });
    }

    const ssg = await getServerProxySSGHelpers({ req, res }, session, { ...flags });
    const pageData = startImageDetailPageData({
      ctx: { params: { imageId: req.query.imageId }, req },
      ssg,
      session,
      features: flags,
    });
    if ('notFound' in pageData) return send(404, { error: 'Not found' });

    // The seeds, from the exact request a server render's bootstrap reads (the internal bootstrap
    // host for ToS, the viewer's host for announcements), so the host-derived ones are the page's.
    let bootstrapFailed = false;
    const bootstrapSeeds = resolveSettingsBootstrapSeeds(
      settingsBootstrapRequest(req),
      session,
      sessionContext
    );
    bootstrapSeeds.catch(() => {
      bootstrapFailed = true;
    });
    // Not awaited on the early-exit paths below (a 500 before the flush); never let it go unhandled.
    pageData.result.catch(() => undefined);

    const mainImage = await pageData.mainImage;
    if (bootstrapFailed) await bootstrapSeeds; // throws: still a 500, nothing flushed yet

    // Per viewer, so a response header and never part of the cached shell HTML.
    const mainImageUrl = imageDetailMainImageUrlFor({
      query: req.query,
      mainImage,
      viewer: session?.user,
      canViewNsfw: !!flags.canViewNsfw,
    });
    if (mainImageUrl) {
      res.setHeader(SHELL_MAIN_IMAGE_HEADER, encodeShellMainImageHeader(mainImageUrl));
    }
    syncShellRouteCookie(req, res, 'images', !!session?.user, { refresh: true });
    res.setHeader('Content-Type', JSON_CONTENT_TYPE);
    // Again, last: a procedure may have written its own on the way here; after the flush nothing
    // can replace this one.
    res.setHeader('Cache-Control', CACHE_CONTROL);
    res.statusCode = 200;
    res.flushHeaders();

    const bootstrap = jsonRoundTrip(await bootstrapSeeds);

    const result = await pageData.result;

    // ONE write: the body is whole or absent.
    res.end(
      JSON.stringify(
        shellPageDataBody({
          req,
          session,
          flags,
          bootstrap,
          adsGated: resolveAdsGated(result, flags),
          trpcState: dehydrateSsgState(ssg, req.url),
        })
      )
    );
  } catch (e) {
    logToAxiom({
      type: 'error',
      name: 'page-data failed',
      route: '/images/[imageId]',
      // After the flush the client sees a 200 with no body; this is the only place that says so.
      afterFlush: res.headersSent,
      message: e instanceof Error ? e.message : String(e),
    });
    if (!res.headersSent) send(500, { error: 'Page data unavailable' });
    else if (!res.writableEnded) res.end();
  }
}
