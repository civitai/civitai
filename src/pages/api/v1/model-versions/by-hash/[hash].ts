import type { NextApiRequest, NextApiResponse } from 'next';
import { restOwnerOrModeratorViewer } from '~/server/auth/rest-viewer';
import * as z from 'zod';

import { resModelVersionDetails } from '~/pages/api/v1/model-versions/[id]';
import { getApiAuthSession } from '~/server/auth/api-auth-session';
import { dbRead } from '~/server/db/client';
import { getModelVersionApiSelect } from '~/server/selectors/modelVersion.selector';
import { PublicEndpoint } from '~/server/utils/endpoint-helpers';
import { apiBrowsingLevel } from '~/server/utils/browsing-level';
import { canonicalHashFileArgs } from '~/server/utils/canonical-hash-file';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { Flags } from '~/shared/utils/flags';
import { isWeightsLocked } from '~/shared/constants/model-version-flags.constants';
import { MODEL_VIEW_SCOPE } from '~/server/auth/route-scopes';

const schema = z.object({
  hash: z.string().transform((hash) => hash.toUpperCase()),
});

export default PublicEndpoint(
  async function handler(req: NextApiRequest, res: NextApiResponse) {
    const results = schema.safeParse(req.query);
    if (!results.success)
      return res.status(400).json({ error: z.prettifyError(results.error) ?? 'Invalid hash' });

    const { hash } = results.data;
    if (!hash) return res.status(400).json({ error: 'Missing hash' });

    const { modelVersion } = (await dbRead.modelFile.findFirst({
      ...canonicalHashFileArgs(hash),
      take: 1,
      select: {
        modelVersion: {
          select: getModelVersionApiSelect,
        },
      },
    })) ?? { modelVersion: null };

    // Served at the same levels as /api/v1/model-versions/[id]: a version outside them is a 404. A
    // version above SFW is answered differently by region, which the shared cache does not key on.
    if (modelVersion && !Flags.hasFlag(sfwBrowsingLevelsFlag, modelVersion.nsfwLevel))
      res.setHeader('Cache-Control', 'private, no-store');
    // A weights-locked version's hashes resolve to nothing, for every caller.
    const servable =
      modelVersion &&
      Flags.intersects(modelVersion.nsfwLevel, apiBrowsingLevel(req)) &&
      !isWeightsLocked(modelVersion.flags)
        ? modelVersion
        : null;

    await resModelVersionDetails(req, res, servable, async () =>
      getApiAuthSession({ req, res }, { whenBanned: 'anonymous', scope: MODEL_VIEW_SCOPE }).then(
        (session) => restOwnerOrModeratorViewer(req, session?.user)
      )
    );
  },
  ['GET'],
  // A file's hash never changes; this mapping only shifts when a version is
  // unpublished/deleted (rare), and stale-while-revalidate softens that window.
  // Use a conservative 1h edge TTL (vs the shared 5-minute default meant for volatile
  // list endpoints): a bigger cache-offload win than the default while keeping the
  // resolve-after-takedown window bounded to ~1.5h (s-maxage + SWR) since there is no
  // edge-purge hook on unpublish/delete yet. Raise once purge-on-takedown lands.
  // Only the single GET is cacheable — the batch endpoints are POST.
  { maxAge: 60 * 60 }
);
