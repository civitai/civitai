import { Prisma } from '@prisma/client';
import { isRedCapableHost } from '~/server/utils/server-domain';
import type { ModelHashType } from '~/shared/utils/prisma/enums';
import { isModelWithheld } from '~/shared/utils/model-withhold';
import { ModelFileVisibility, ModelModifier, ModelStatus } from '~/shared/utils/prisma/enums';
import type { NextApiRequest, NextApiResponse } from 'next';
import * as z from 'zod';

import { getEdgeUrl } from '~/client-utils/edge-url';
import { isProd } from '~/env/other';
import { servedModelFileName } from '~/utils/model-file-naming';
import { getServedModelNames } from '~/server/services/model-sfw-face.service';
import {
  createModelFileDownloadUrl,
  createSerializedFileDownloadUrl,
} from '~/server/common/model-helpers';
import { dbRead } from '~/server/db/client';
import { trainingDataListing } from '~/server/services/training-data-restricted.service';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import {
  readModelVersionPrivacyViaKysely,
  readModelVersionPrivacyViaPrisma,
} from '~/server/services/hot-reads-6.reads';
import type { ModelVersionApiReturn } from '~/server/selectors/modelVersion.selector';
import type { TrainingDetailsObj } from '~/server/schema/model-version.schema';
import { getImagesForModelVersion } from '~/server/services/image.service';
import { getVaeFiles, holdShowcaseImages } from '~/server/services/model.service';
import {
  getHiddenModelVersionIds,
  isPrivateModelVersion,
} from '~/server/services/model-visibility.service';
import type { PublicPaidAccessDto } from '~/server/services/paid-access.service';
import { getPaidAccess, toPublicPaidAccessDto } from '~/server/services/paid-access.service';
import { MixedAuthEndpoint } from '~/server/utils/endpoint-helpers';
import { getPrimaryFile } from '~/server/utils/model-helpers';
import { reduceToBasicFileMetadata } from '~/server/services/model-file.service';
import type { Session } from '~/types/session';
import { modelVersionToAir } from '~/server/utils/resource-air';
import { safeDecodeURIComponent } from '~/utils/string-helpers';
import {
  apiModelFaceSite,
  neutralVersionText,
  resolveModelFace,
  type ServedModelNames,
  servedVersionName,
  showsSfwFace,
} from '~/shared/utils/model-sfw-face';
import { getDisplayName } from '~/utils/string-helpers';
import { apiBrowsingLevel, downloadNameShowsSfwFace } from '~/server/utils/browsing-level';
import {
  hasCuratedShowcase,
  withCuratedShowcases,
} from '~/server/services/version-showcase.service';
import { showcaseSiteForBrowsingLevel } from '~/shared/constants/version-showcase.constants';
import {
  getShowcaseImageFilterByImageLevel,
  resolveShowcaseExclusions,
} from '~/server/services/blocked-browsing-tags.service';
import {
  allBrowsingLevelsFlag,
  isAboveSfwLevel,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { logToAxiom } from '~/server/logging/client';
import { hasValidCreatorMembershipCached } from '~/server/services/creator-program.service';
import {
  anyMetricHidden,
  getMetaMetricPrivacy,
  getUserMetricPrivacyDefaults,
  resolveVersionHiddenMetrics,
} from '~/server/utils/model-metric-privacy';
import { MODEL_VIEW_SCOPE } from '~/server/auth/route-scopes';
import { restModeratorViewer, restOwnerOrModeratorViewer } from '~/server/auth/rest-viewer';

const hashesAsObject = (hashes: { type: ModelHashType; hash: string }[]) =>
  hashes.reduce((acc, { type, hash }) => ({ ...acc, [type]: hash }), {});

const schema = z.object({ id: z.preprocess((val) => Number(val), z.number()) });
export default MixedAuthEndpoint(handler, ['GET'], { scope: MODEL_VIEW_SCOPE });

async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
  user: Session['user'] | undefined
) {
  const results = schema.safeParse(req.query);
  if (!results.success)
    return res.status(400).json({ error: z.prettifyError(results.error) ?? 'Invalid id' });

  const { id } = results.data;
  if (!id) return res.status(400).json({ error: 'Missing modelVersionId' });
  const status = restModeratorViewer(req, user)?.isModerator ? undefined : ModelStatus.Published;

  const allowedBrowsingLevels = apiBrowsingLevel(req);

  try {
    const modelVersion = await dbRead.$queryRaw<
      (ModelVersionApiReturn & { vaeId?: number | null })[]
    >`
      SELECT
        mv.id,
        mv."modelId",
        mv.name,
        mv."nsfwLevel",
        mv."createdAt",
        mv."updatedAt",
        mv.status,
        mv."publishedAt",
        mv."trainedWords",
        mv."trainingStatus",
        mv."trainingDetails",
        mv."baseModel",
        mv."baseModelType",
        mv.description,
        (SELECT rr."resourceId" FROM "RecommendedResource" rr
         WHERE rr."sourceId" = mv.id
           AND rr.settings->>'isLinkedComponent' = 'true'
           AND rr.settings->>'componentType' = 'VAE'
         LIMIT 1) AS "vaeId",
        mv."uploadType",
        mv."usageControl",
        mv."availability",
        COALESCE(
          (
            SELECT json_agg(
              json_build_object(
                'downloadCount', m."downloadCount",
                'ratingCount', m."ratingCount",
                'rating', m.rating,
                'thumbsUpCount', m."thumbsUpCount",
                'thumbsDownCount', m."thumbsDownCount"
              )
            )
            FROM "ModelVersionMetric" m
            WHERE m."modelVersionId" = mv.id AND m.timeframe = 'AllTime'
          ),
          '[]'::json
        ) as metrics,
        COALESCE(
          (
            SELECT json_agg(
              json_build_object(
                'id', mf.id,
                'url', mf.url,
                'sizeKB', mf."sizeKB",
                'name', mf.name,
                'overrideName', mf."overrideName",
                'type', mf.type,
                'visibility', mf.visibility,
                'metadata', mf.metadata,
                'pickleScanResult', mf."pickleScanResult",
                'pickleScanMessage', mf."pickleScanMessage",
                'virusScanResult', mf."virusScanResult",
                'virusScanMessage', mf."virusScanMessage",
                'scannedAt', mf."scannedAt",
                'modelVersionId', mf."modelVersionId",
                'hashes', COALESCE(
                  (
                    SELECT json_agg(
                      json_build_object(
                        'type', h.type,
                        'hash', h.hash
                      )
                    )
                    FROM "ModelFileHash" h
                    WHERE h."fileId" = mf.id
                  ),
                  '[]'::json
                )
              )
            )
            FROM "ModelFile" mf
            WHERE mf."modelVersionId" = mv.id
              AND mf."deletedAt" IS NULL
          ),
          '[]'::json
        ) as files,
        (
          SELECT json_build_object(
            'name', m.name,
            'sfwName', m."sfwName",
            'type', m.type,
            'nsfw', m.nsfw,
            'poi', m.poi,
            'mode', m.mode,
            'availability', m.availability,
            'userId', m."userId",
            'minor', m.minor,
            'sfwOnly', m."sfwOnly"
          )
          FROM "Model" m
          WHERE m.id = mv."modelId"
        ) as model
      FROM "ModelVersion" mv
      WHERE mv.id = ${id}
        ${
          status
            ? Prisma.sql`AND mv.status = ${status}::"ModelStatus"
              AND (mv."publishedAt" IS NULL OR mv."publishedAt" <= now())
              AND EXISTS (
                SELECT 1 FROM "Model" m WHERE m.id = mv."modelId" AND m.status = ${status}::"ModelStatus"
              )`
            : Prisma.empty
        }
        AND (mv."nsfwLevel" & ${allowedBrowsingLevels}) != 0
      LIMIT 1
    `.then((results) => results[0] || null);

    await resModelVersionDetails(req, res, modelVersion, async () =>
      restOwnerOrModeratorViewer(req, user)
    );
  } catch (e) {
    const error = e as Error;
    logToAxiom({
      type: 'error',
      name: 'api-model-version-details',
      message: error.message,
      cause: error.cause,
      stack: error.stack,
    });

    return res.status(500).json({ error: 'Failed to fetch model version details' });
  }
}

/**
 * A version's showcase at `browsingLevel`, with the tags `getShowcaseImageFilter` reads. What is
 * excluded at every region's level is also left out in SQL, so it doesn't use up the per-version
 * limit; what is excluded only above SFW stays in, for `showcaseVariesByRegion` to see.
 */
export async function getVersionShowcaseImages(modelVersionIds: number[], browsingLevel: number) {
  const [withinSfw, withinAll] = await Promise.all([
    resolveShowcaseExclusions({ browsingLevel: sfwBrowsingLevelsFlag }),
    resolveShowcaseExclusions({ browsingLevel: allBrowsingLevelsFlag }),
  ]);
  const excludedTagIds = withinSfw.excludedTagIds.filter((id) =>
    withinAll.excludedTagIds.includes(id)
  );
  const images = await getImagesForModelVersion({
    modelVersionIds,
    include: ['meta', 'tags'],
    imagesPerVersion: 10,
    browsingLevel,
    excludedTagIds,
    excludePoi: withinSfw.disablePoi && withinAll.disablePoi,
    excludeMinor: withinSfw.disableMinor && withinAll.disableMinor,
  });
  // The tag read answered for every image (it throws otherwise); one it has no entry for has no tags.
  return images.map((image) => ({ ...image, tags: image.tags ?? [] }));
}

/**
 * Whether a caller in a region served only SFW levels could get a different body than one served
 * every level: the version or a showcase image is above SFW, or the exclusions resolved at the two
 * levels keep different images.
 */
export async function showcaseVariesByRegion(
  versionNsfwLevel: number,
  images: AsyncReturnType<typeof getImagesForModelVersion>
) {
  if (isAboveSfwLevel(versionNsfwLevel) || images.some((image) => isAboveSfwLevel(image.nsfwLevel)))
    return true;
  const [withinSfw, withinAll] = await Promise.all([
    getShowcaseImageFilterByImageLevel({ browsingLevel: sfwBrowsingLevelsFlag }),
    getShowcaseImageFilterByImageLevel({ browsingLevel: allBrowsingLevelsFlag }),
  ]);
  return images.some((image) => withinSfw(image) !== withinAll(image));
}

/** The served names `prepareModelVersionResponse` reads, for both of the request's faces. */
export async function getServedModelNamesForResponse(
  modelIds: number[],
  showSfwFace: boolean,
  fileShowSfwFace: boolean
) {
  const served = await getServedModelNames(modelIds, apiModelFaceSite(showSfwFace), showSfwFace);
  const fileServed =
    fileShowSfwFace === showSfwFace
      ? served
      : await getServedModelNames(modelIds, apiModelFaceSite(fileShowSfwFace), fileShowSfwFace);
  return { served, fileServed };
}

export async function prepareModelVersionResponse(
  modelVersion: ModelVersionApiReturn & { vaeId?: number | null },
  baseUrl: URL,
  images?: AsyncReturnType<typeof getImagesForModelVersion>,
  // `null` means known-ungated; only `undefined` self-fetches.
  paidAccess?: PublicPaidAccessDto | null,
  // Whether the caller is served only safe levels, which gives it .com's model face.
  showSfwFace = false,
  // `isRedCapableHost` of the request: decides which training datasets are offered.
  redCapable = false,
  // `apiBrowsingLevel` of the request: the showcase's levels, and the level its exclusions resolve at.
  browsingLevel = sfwBrowsingLevelsFlag,
  curate: typeof withCuratedShowcases = withCuratedShowcases,
  // `downloadNameShowsSfwFace` of the request: files carry the name the download route serves.
  fileShowSfwFace = showSfwFace,
  // `getServedModelNames` for both faces, read once by a caller shaping many versions.
  servedNames?: { served: ServedModelNames; fileServed: ServedModelNames }
) {
  // `availability` and the owner only decide visibility; they are not part of the response.
  const { files, model: modelRow, metrics, vaeId, availability, ...storedVersion } = modelVersion;
  const {
    availability: modelAvailability,
    userId: ownerId,
    minor,
    sfwOnly,
    ...storedModel
  } = modelRow;
  const modelId = storedVersion.modelId;
  const { served, fileServed } =
    servedNames ?? (await getServedModelNamesForResponse([modelId], showSfwFace, fileShowSfwFace));
  const servedName = served.models.get(modelId);
  const model = {
    ...resolveModelFace(storedModel, false),
    ...(servedName != null && { name: servedName }),
  };
  // A .com face has no per-version description; the .red one is not shown in its place.
  let version = servedName != null ? { ...storedVersion, description: null } : storedVersion;
  if (served.neutral.has(modelId)) {
    const [{ files: _files, ...neutral }] = neutralVersionText(
      [
        {
          ...version,
          trainingDetails: version.trainingDetails as TrainingDetailsObj | null,
          files: [],
        },
      ],
      getDisplayName(model.type)
    );
    version = {
      ...neutral,
      trainingDetails: neutral.trainingDetails as Prisma.JsonValue,
      name: servedVersionName(served, modelId, version.id, version.name),
    };
  }
  const vae = !!vaeId ? await getVaeFiles({ vaeIds: [vaeId] }) : [];
  files.push(...vae);
  const castedFiles = files as Array<
    Omit<(typeof files)[number], 'metadata'> & { metadata: FileMetadata }
  >;
  const primaryFile = getPrimaryFile(castedFiles);
  if (!primaryFile) return null;

  images ??= await getVersionShowcaseImages([version.id], browsingLevel);
  images = (
    await curate({ [version.id]: { images } }, showcaseSiteForBrowsingLevel(browsingLevel))
  )[version.id].images;
  const shows = await getShowcaseImageFilterByImageLevel({ browsingLevel });
  images = images.filter((image) => (image.nsfwLevel & browsingLevel) !== 0 && shows(image));
  images = (
    await holdShowcaseImages(
      { [version.id]: { images } },
      new Map([[version.id, { modelId: version.modelId, minor, sfwOnly }]])
    )
  )[version.id].images;
  if (paidAccess === undefined)
    paidAccess = toPublicPaidAccessDto(
      (await getPaidAccess('ModelVersion', [version.id]))[version.id]
    );
  const includeDownloadUrl = model.mode !== ModelModifier.Archived;
  const includeImages = !isModelWithheld(model);
  const listed = await trainingDataListing(dbRead, [{ id: version.id, files }], { redCapable });

  // Creator Controls: gate the version download count (public API — no owner/mod
  // bypass wired here, matching the public model API). The base query doesn't
  // carry meta/owner, so fetch the privacy inputs directly.
  const { kyselyRead } = await loadKyselyDb();
  let privacy = await readModelVersionPrivacyViaKysely(kyselyRead, version.id);
  // `undefined` is a version whose model or user row is gone; the Prisma read throws for it.
  if (privacy === undefined) privacy = await readModelVersionPrivacyViaPrisma(dbRead, version.id);
  // Only resolve CP membership when something is actually hidden (version meta, model
  // meta, or the owner's user default). When nothing is hidden, the resolver returns
  // NONE regardless of membership, so the cached membership read can be skipped —
  // byte-identical output. The check, when needed, is served from the read-through cache.
  const ownerHidesAnything =
    anyMetricHidden(getMetaMetricPrivacy(privacy?.meta)) ||
    anyMetricHidden(getMetaMetricPrivacy(privacy?.model?.meta)) ||
    anyMetricHidden(getUserMetricPrivacyDefaults(privacy?.model?.user?.settings));
  const hidden = resolveVersionHiddenMetrics({
    versionMeta: privacy?.meta,
    modelMeta: privacy?.model?.meta,
    userSettings: privacy?.model?.user?.settings,
    isOwnerOrModerator: false,
    hasValidMembership:
      ownerHidesAnything && privacy?.model?.userId
        ? await hasValidCreatorMembershipCached(privacy.model.userId)
        : false,
  });

  return {
    ...version,
    // licensingFee is a Prisma Decimal; coerce so the public API keeps emitting a number, not a JSON string.
    licensingFee: version.licensingFee != null ? Number(version.licensingFee) : null,
    paidAccess,
    air: modelVersionToAir({
      id: version.id,
      baseModel: version.baseModel,
      model: { id: version.modelId, type: model.type },
      files: castedFiles,
    }),
    stats: {
      downloadCount: hidden.downloads ? null : metrics[0]?.downloadCount ?? 0,
      thumbsUpCount: metrics[0]?.thumbsUpCount ?? 0,
    },
    model: { ...model, mode: model.mode == null ? undefined : model.mode },
    files: includeDownloadUrl
      ? castedFiles
          .filter((file) => file.visibility === ModelFileVisibility.Public && listed(file))
          .map(({ hashes, url, visibility, metadata, modelVersionId, ...file }) => ({
            ...file,
            // Under a served face, `name` is the file's only name.
            ...(fileServed.models.has(modelId) ? { overrideName: null } : {}),
            metadata: reduceToBasicFileMetadata(metadata),
            hashes: hashesAsObject(hashes),
            name: safeDecodeURIComponent(
              // Named as the download route names it, so the advertised name is the one served.
              servedModelFileName(
                {
                  modelId,
                  model: storedModel,
                  modelVersion: storedVersion,
                  file,
                  versionFiles: castedFiles,
                },
                fileServed
              )
            ),
            primary: primaryFile.id === file.id,
            // Pin the URL to THIS file — see the matching note in
            // src/pages/api/v1/models/[id].ts. Without `fileId` the download
            // route re-resolves the file from the caller's filePreferences, so
            // the advertised `hashes`/`sizeKB`/`name` and the bytes actually
            // served can disagree on a multi-file version.
            //
            // `castedFiles` is NOT all this version's own files: the `vaeId`
            // splice above pushes files that live on the LINKED VAE version.
            // createSerializedFileDownloadUrl pins ONLY a file this version
            // owns; a spliced one keeps its original discriminator URL, which
            // the download route resolves through the linked-component
            // fallback. See the invariant note on that helper.
            downloadUrl: `${baseUrl.origin}${createSerializedFileDownloadUrl({
              file: { id: file.id, modelVersionId, type: file.type, metadata },
              hostVersionId: version.id,
              primary: primaryFile.id === file.id,
            })}`,
          }))
      : [],
    images: includeImages
      ? images.map(({ url, id, userId, name, modelVersionId, tags, ...image }) => ({
          url: getEdgeUrl(url, {
            original: true,
            name: id.toString(),
            type: image.type,
          }),
          ...image,
        }))
      : [],
    downloadUrl: includeDownloadUrl
      ? `${baseUrl.origin}${createModelFileDownloadUrl({
          versionId: version.id,
          primary: true,
        })}`
      : undefined,
  };
}

type Viewer = { id?: number | null; isModerator?: boolean | null } | null | undefined;

/**
 * `getViewer` is only called for a version of a flagged or Private model, so a public caller pays
 * for no session lookup. A version the viewer may not see gets the same 404 as one that does not
 * exist.
 */
export async function resModelVersionDetails(
  req: NextApiRequest,
  res: NextApiResponse,
  modelVersion: ModelVersionApiReturn | null,
  getViewer: () => Promise<Viewer>
) {
  const hidden =
    !!modelVersion && (await getHiddenModelVersionIds([modelVersion], getViewer)).size > 0;
  const browsingLevel = apiBrowsingLevel(req);
  if (!modelVersion || hidden) {
    // A region held to SFW is refused versions the others are served.
    if (browsingLevel !== allBrowsingLevelsFlag)
      res.setHeader('Cache-Control', 'private, no-store');
    return res.status(404).json({ error: 'Model not found' });
  }

  const baseUrl = new URL(
    isProd && req.headers.host ? `https://${req.headers.host}` : 'http://localhost:3000'
  );
  const showSfwFace = showsSfwFace(browsingLevel);
  const images = await getVersionShowcaseImages([modelVersion.id], browsingLevel);
  const body = await prepareModelVersionResponse(
    modelVersion,
    baseUrl,
    images,
    undefined,
    showSfwFace,
    isRedCapableHost(req.headers.host),
    browsingLevel,
    undefined,
    downloadNameShowsSfwFace(req)
  );
  if (!body) return res.status(404).json({ error: 'Missing model file' });
  // Only its owner or a moderator gets here with a Private version: never let a cache keep it.
  // Nor a response that varies by region, which the shared cache doesn't key on. A region held to
  // SFW can't tell what it was not sent, so none of its responses are kept.
  if (
    isPrivateModelVersion(modelVersion) ||
    browsingLevel !== allBrowsingLevelsFlag ||
    modelVersion.model.sfwName != null ||
    modelVersion.model.nsfw ||
    (await showcaseVariesByRegion(modelVersion.nsfwLevel, images)) ||
    (await hasCuratedShowcase([modelVersion.id]))
  )
    res.setHeader('Cache-Control', 'private, no-store');
  res.status(200).json(body);
}
