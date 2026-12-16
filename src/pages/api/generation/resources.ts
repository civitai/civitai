import { getResourceData } from '~/server/services/generation/generation.service';
import { modelFaceSite } from '~/shared/utils/model-sfw-face';
import { getRequestBoardDomainColor } from '~/server/utils/server-domain';
import { handleEndpointError, PublicEndpoint } from '~/server/utils/endpoint-helpers';
import { getApiAuthSession } from '~/server/auth/api-auth-session';
import { getFeatureFlagsLazy } from '~/server/services/feature-flags.service';
import { getRequestBrowsingLevel } from '~/server/utils/browsing-level';
import { canViewPoiModel } from '~/server/utils/poi-model-visibility';
import z from 'zod';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const schema = z.object({
  ids: z
    .union([z.array(z.coerce.number()), z.coerce.number()])
    .transform((val) => (Array.isArray(val) ? val : [val])),
});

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

      // 🔴 civitai#3845 TIER 1 — see `generation/data.ts` for the full reasoning.
      // Same shape of bug and same fix: the catch answered EVERY failure with
      // `400 { message: e.message }` on a `PublicEndpoint`, so driver text reached
      // anonymous callers. `safeParse` lifts the one legitimate 4xx — a malformed
      // `?ids=` — out of the catch so it keeps its 400 AND its byte-identical
      // body; everything past the parse delegates and gets genericized + logged.
      const parsed = schema.safeParse(req.query);
      if (!parsed.success) return res.status(400).json({ message: parsed.error.message });

      const user = session?.user;
      const queryResult = await getResourceData(parsed.data.ids, {
        user,
        withPreview: true,
        browsingLevel: getRequestBrowsingLevel({
          features: getFeatureFlagsLazy({ user, req }),
          user,
          req,
        }),
        site: modelFaceSite(getRequestBoardDomainColor(req)),
      });
      return res
        .status(200)
        .json(queryResult.filter((r) => canViewPoiModel(r.model.poi, r.model.userId, user)));
    } catch (e) {
      if (res.headersSent) return;
      // `getResourceData` has no client-rejection path of its own — it returns []
      // for an empty id list — so everything reaching here is a server-side
      // failure. No 4xx is lost by delegating.
      return handleEndpointError(res, e);
    }
  },
  ['GET']
);
