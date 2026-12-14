import { hasCuratedShowcase } from '~/server/services/version-showcase.service';
import type { NextApiRequest, NextApiResponse } from 'next';
import { restOwnerOrModeratorViewer } from '~/server/auth/rest-viewer';
import { isRedCapableHost } from '~/server/utils/server-domain';
import * as z from 'zod';
import { getServedModelNamesForResponse } from '~/server/services/model-sfw-face.service';
import { isProd } from '~/env/other';
import {
  getVersionShowcaseImages,
  prepareModelVersionResponse,
  showcaseVariesByRegion,
} from '~/pages/api/v1/model-versions/[id]';
import { apiBrowsingLevel, downloadNameShowsSfwFace } from '~/server/utils/browsing-level';
import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { showsSfwFace } from '~/shared/utils/model-sfw-face';
import { getApiAuthSession } from '~/server/auth/api-auth-session';
import { dbRead } from '~/server/db/client';
import { getModelVersionApiSelect } from '~/server/selectors/modelVersion.selector';
import {
  getHiddenModelVersionIds,
  isPrivateModelVersion,
} from '~/server/services/model-visibility.service';
import { getPublicPaidAccessForModelVersions } from '~/server/services/paid-access.service';
import { PublicEndpoint } from '~/server/utils/endpoint-helpers';
import { MODEL_VIEW_SCOPE } from '~/server/auth/route-scopes';
import { isWeightsLocked } from '~/shared/constants/model-version-flags.constants';

const schema = z
  .array(
    z
      .string()
      .refine((hash) => hash.length === 64, { error: 'Invalid hash' })
      .transform((hash) => hash.toUpperCase())
  )
  .max(100, { error: 'Too many hashes' });

export default PublicEndpoint(
  async function handler(req: NextApiRequest, res: NextApiResponse) {
    const results = schema.safeParse(req.body);
    if (!results.success)
      return res.status(400).json({
        error: `Request must include an array of SHA256 Hashes. ${results.error.message}`,
      });

    const matched = await dbRead.modelFile.findMany({
      where: {
        hashes: { some: { hash: { in: results.data }, type: 'SHA256' } },
        modelVersion: { model: { status: 'Published' }, status: 'Published' },
      },
      select: {
        modelVersion: {
          select: getModelVersionApiSelect,
        },
      },
    });

    const browsingLevel = apiBrowsingLevel(req);
    // Versions the caller may not see are left out, as if their hashes had not matched: those above
    // the request's level, as `[id]` refuses them, weights-locked ones, and those the visibility
    // rules hide.
    const atLevel = matched.filter(
      (file) =>
        (file.modelVersion.nsfwLevel & browsingLevel) !== 0 &&
        !isWeightsLocked(file.modelVersion.flags)
    );
    const hidden = await getHiddenModelVersionIds(
      atLevel.map((file) => file.modelVersion),
      async () =>
        restOwnerOrModeratorViewer(
          req,
          (
            await getApiAuthSession(
              { req, res },
              { whenBanned: 'anonymous', scope: MODEL_VIEW_SCOPE }
            )
          )?.user
        )
    );
    const files = atLevel.filter((file) => !hidden.has(file.modelVersion.id));

    const modelVersionIds = [...new Set(files.map((file) => file.modelVersion.id))];
    const images = await getVersionShowcaseImages(modelVersionIds, browsingLevel);
    const paidAccess = await getPublicPaidAccessForModelVersions(modelVersionIds);

    // Matches `resModelVersionDetails` in ./[id], which shapes the singular
    // by-hash response through the same `prepareModelVersionResponse`. The two
    // must derive the base URL identically or the batch and single lookups
    // advertise different download hosts for the same file.
    const baseUrl = new URL(
      isProd && req.headers.host ? `https://${req.headers.host}` : 'http://localhost:3000'
    );
    const showSfwFace = showsSfwFace(browsingLevel);
    const fileShowSfwFace = downloadNameShowsSfwFace(req);
    const servedNames = await getServedModelNamesForResponse(
      files.map((file) => file.modelVersion.modelId),
      showSfwFace,
      fileShowSfwFace
    );
    const imagesOf = (versionId: number) => images.filter((x) => x.modelVersionId === versionId);
    const modelVersions = await Promise.all(
      files.map((file) =>
        prepareModelVersionResponse(
          file.modelVersion,
          baseUrl,
          imagesOf(file.modelVersion.id),
          paidAccess[file.modelVersion.id] ?? null,
          showSfwFace,
          isRedCapableHost(req.headers.host),
          browsingLevel,
          undefined,
          fileShowSfwFace,
          servedNames
        )
      )
    );
    const variesByRegion = await Promise.all(
      files.map((file) =>
        showcaseVariesByRegion(file.modelVersion.nsfwLevel, imagesOf(file.modelVersion.id))
      )
    );

    // Only its owner or a moderator is still holding a Private version here.
    if (
      browsingLevel !== allBrowsingLevelsFlag ||
      files.some(
        (file) =>
          isPrivateModelVersion(file.modelVersion) ||
          file.modelVersion.model.sfwName != null ||
          file.modelVersion.model.nsfw
      ) ||
      variesByRegion.some(Boolean) ||
      (await hasCuratedShowcase(modelVersionIds))
    )
      res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).json(modelVersions);
  },
  ['POST']
);
