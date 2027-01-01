import type { GetServerSidePropsContext, NextApiRequest, NextApiResponse } from 'next';
import {
  MODEL_PAGE_ROUTE,
  modelDetailMainImageFor,
  resolveModelDetailPageData,
} from '~/server/page-data/model-detail';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';
import {
  endShellPageData,
  failShellPageData,
  flushShellPageDataHeaders,
  jsonRoundTrip,
  PAGE_DATA_CACHE_CONTROL,
  shellPageDataBody,
} from '~/server/page-data/shell-page-data-body';
import { getServerAuthSession } from '~/server/auth/get-server-auth-session';
import { withTrpcModeratorView } from '~/server/auth/full-user-credential';
import { getRequestCredential } from '~/server/auth/request-credential';
import {
  bootstrapSession,
  resolveSettingsBootstrapSeeds,
  settingsBootstrapRequest,
} from '~/server/services/settings-bootstrap.service';
import { recordShellMainImage } from '~/server/prom/shell-main-image.metrics';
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
 * `adsGated`, and the page's `trpcState` — plus, in the `SHELL_MAIN_IMAGE_HEADER` response header
 * (and `SHELL_MAIN_IMAGE_SRCSET_HEADER`), the request of the page's main image for this viewer, its
 * carousel's first slide, for the shell to preload. The body has the members of the image page's
 * (`/api/page-data/images/[imageId]`), under the same names, so the shared shell boot
 * (`~/components/Shell`) adopts it unchanged.
 *
 * Its server data is the page's own resolver (`resolveModelDetailPageData`) with `pageData` set:
 * the same 404, access and slug decisions, and the `ssrSignedInSkipPrefetch` `skip` arm's
 * prefetches (`model.getById`, the hidden preferences) plus the carousel's images for the version
 * the page shows, which the main image is decided from (`modelDetailMainImageFor`); the client
 * fetches the rest after mount, as it does on that arm today.
 *
 * The bootstrap seeds are read in parallel with the page data, and discarded on a 404 or 409.
 * Headers (main image, route cookie, `private, no-store`) are flushed as soon as the page data is
 * resolved, whether or not the seeds have answered (`flushShellPageDataHeaders`, as the image
 * page's endpoint does), so the shell can start the image before the body is done. A seeds failure
 * known by then is still a 500; after the flush the status is a fixed 200, and a later failure ends
 * the response with no body, which the shell does not adopt (`failShellPageData`). Whether the main
 * image was named, and why not, is counted (`civitai_app_shell_main_image_total`).
 *
 * Any answer but a 200 sends the shell page to a full render (`?civ-shell=0`, `shellFallbackUrl`),
 * which then decides for itself: 404 where the page is a 404, 409 where the page redirects to its
 * canonical slug URL (the full render issues the redirect), 500 on any failure.
 *
 * 🔴 The body is the viewer's own, so every answer — errors included — is `private, no-store`,
 * set first and again just before the headers go out (the flush, or a non-200's `send`), so a
 * header a procedure wrote on the way cannot survive. Deliberately NOT `PublicEndpoint`, which stamps `public, s-maxage=300`.
 *
 * The session lookup gets the REAL response and runs first: it may roll the session cookie, which
 * a viewer of a shell page has no other request to do.
 *
 * Gated by the `shell-models` flag: 404 for anyone it is off for, decided after the session
 * lookup alone (the flag is per user) — no bootstrap seed and no page data is read for them. It
 * keeps the route's `civ-shell-models` cookie in step with that flag
 * (`~/server/shell/shell-response`). Region blocking is the proxy's (`/api/page-data` is in its
 * matcher).
 */

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', PAGE_DATA_CACHE_CONTROL);
  const send = (status: number, body: unknown) => {
    res.setHeader('Cache-Control', PAGE_DATA_CACHE_CONTROL);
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
      user: withTrpcModeratorView(session?.user, getRequestCredential(sessionRequest)),
      req,
    });
    if (!flags.shellModels) {
      syncShellRouteCookie(req, res, 'models', false);
      return send(404, { error: 'Not found' });
    }

    const ssg = await getServerProxySSGHelpers({ req, res }, session, { ...flags });
    // As Next hands the page: the route params, and a query holding them and the search params.
    const ctx = {
      params: { id: req.query.id, slug: req.query.slug },
      query: req.query,
      req,
      res,
    } as unknown as Pick<GetServerSidePropsContext, 'params' | 'query' | 'req' | 'res'>;
    const pageData = resolveModelDetailPageData({
      ctx,
      ssg,
      session,
      features: flags,
      pageData: true,
    });
    // The seeds, in parallel with the page data (as the image page's endpoint reads them), from the
    // exact request a server render's bootstrap reads, so the host-derived ones are the page's.
    // Discarded on a 404 or 409.
    let bootstrapFailed = false;
    const bootstrapSeeds = resolveSettingsBootstrapSeeds(
      settingsBootstrapRequest(req),
      session,
      sessionContext
    );
    bootstrapSeeds.catch(() => {
      bootstrapFailed = true;
    });

    const result = await pageData;
    if ('notFound' in result) return send(404, { error: 'Not found' });
    if ('redirect' in result) return send(409, { error: 'Not the canonical URL' });

    const mainImage =
      'mainImage' in result && result.mainImage
        ? modelDetailMainImageFor({
            mainImage: result.mainImage,
            viewer: session?.user,
            canViewNsfw: !!flags.canViewNsfw,
            hiDpi: flags.hiDpiPreviews,
            modRetractedMedia: flags.modRetractedMedia,
          })
        : ({ outcome: 'read_failed' } as const);
    // A failure already known is still a 500: nothing is flushed yet.
    if (bootstrapFailed) await bootstrapSeeds;

    // Refreshes the route cookie for a signed-in viewer, from this private response.
    syncShellRouteCookie(req, res, 'models', !!session?.user, { refresh: true });
    flushShellPageDataHeaders(res, mainImage.outcome === 'sent' ? mainImage.request : undefined);
    recordShellMainImage(MODEL_PAGE_ROUTE, mainImage.outcome);

    const bootstrap = jsonRoundTrip(await bootstrapSeeds);

    endShellPageData(
      res,
      shellPageDataBody({
        req,
        session,
        flags,
        bootstrap,
        adsGated: resolveAdsGated(result, flags),
        trpcState: dehydrateSsgState(ssg, req.url),
      })
    );
  } catch (e) {
    failShellPageData(res, send, { route: MODEL_PAGE_ROUTE, error: e });
  }
}
