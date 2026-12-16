import { getRequestCredential } from '~/server/auth/request-credential';
import { modelFaceSite } from '~/shared/utils/model-sfw-face';
import { getRequestBoardDomainColor } from '~/server/utils/server-domain';
import { assertGenerationDataAccess } from '~/server/utils/generation-data-access';
import { isMediaGenerationDataType } from '~/shared/utils/generation-data-access';
import { getGenerationDataSchema } from '~/server/schema/generation.schema';
import { getGenerationData } from '~/server/services/generation/generation.service';
import { handleEndpointError, PublicEndpoint } from '~/server/utils/endpoint-helpers';
import { getApiAuthSession } from '~/server/auth/api-auth-session';
import { getFeatureFlagsLazy } from '~/server/services/feature-flags.service';
import { getRequestBrowsingLevel } from '~/server/utils/browsing-level';
import { TokenScope } from '~/shared/constants/token-scope.constants';

export default PublicEndpoint(
  async function handler(req, res) {
    try {
      const session = await getApiAuthSession(
        { req, res },
        {
          whenBanned: 'anonymous',
          scope: { anyOf: [TokenScope.AIServicesRead, TokenScope.ModelsRead] },
        }
      );

      // 🔴 civitai#3845 TIER 1. The catch below used to answer EVERY failure with
      // `400 { message: e.message }` on a `PublicEndpoint`, so a
      // `throwDbError`-wrapped driver error reached anonymous callers verbatim.
      //
      // The fix is NOT a blind delegation, because this catch had two populations
      // in it and only one of them is a disclosure:
      //
      //   • a zod rejection of `req.query` — feedback WE wrote about the caller's
      //     own query string. It discloses nothing, and turning it into a 500 would
      //     fix a leak by breaking the API contract for every client that sends a
      //     bad `?type=`. `safeParse` lifts it OUT of the catch entirely, so the
      //     split is structural rather than an `instanceof` inside the handler —
      //     which a ZodError re-thrown from deeper in the service would defeat.
      //     `result.error.message` is the SAME string `parse()` threw, so this 400
      //     is byte-identical to the pre-fix one.
      //
      //   • anything thrown past the parse — a service or driver failure whose
      //     message nobody wrote for a caller. That delegates.
      //
      // Ordered after `getServerAuthSession` on purpose: that call came first
      // before, and a session lookup that throws must keep landing in the catch
      // rather than being pre-empted by a query rejection.
      const queryInput = getGenerationDataSchema.safeParse(req.query);
      if (!queryInput.success) return res.status(400).json({ message: queryInput.error.message });

      const features = getFeatureFlagsLazy({ user: session?.user, req });
      // The 401 is `no-store` (`handleEndpointError`), so it never reaches the shared cache that a
      // signed-out 200 from this route can.
      if (isMediaGenerationDataType(queryInput.data.type))
        assertGenerationDataAccess({ user: session?.user, features });
      const queryResult = await getGenerationData({
        query: queryInput.data,
        user: session?.user,
        browsingLevel: getRequestBrowsingLevel({ features, user: session?.user, req }),
        site: modelFaceSite(getRequestBoardDomainColor(req)),
        // The media viewer carries the credential, because a token is not a session whatever owner or
        // moderator presents it. Of the request headers it carries only the host, which the domain cap
        // needs: the verified-crawler header is only stripped on proxied paths, and this route's
        // signed-out answers are edge-cached for everyone.
        mediaViewer: {
          ...getRequestCredential(req),
          user: session?.user,
          features,
          req: { headers: { host: req.headers.host } } as typeof req,
        },
      });
      return res.status(200).json(queryResult);
    } catch (e) {
      if (res.headersSent) return;
      // Status semantics change here, deliberately: a `throwNotFoundError` from
      // `getMediaGenerationData` now answers 404 instead of 400, and a
      // `throwAuthorizationError` 401 instead of 400 — both with the same
      // `{ message }` body the helper's 4xx arm emits. The two hand-written
      // `throw new Error(...)` client rejections in `generation.service.ts` were
      // converted to `throwBadRequestError` in the same commit so they KEEP their
      // 400 and their exact text instead of collapsing into a generic 500.
      return handleEndpointError(res, e);
    }
  },
  ['GET']
);
