import { ownerViewerId } from '~/server/auth/full-user-credential';
import type { Prisma } from '@prisma/client';
import { env } from '~/env/server';
import { isWeightsLockedStorageKey } from '~/server/services/weights-lock.service';
import type { ComponentFileType, ModelFileType } from '~/server/common/constants';
import { componentFileTypes } from '~/server/common/constants';
import { EntityAccessPermission, UploadType } from '~/server/common/enums';
import type { BaseFileSchema, GetFilesByEntitySchema } from '~/server/schema/file.schema';
import { getBountyEntryFilteredFiles } from '~/server/services/bountyEntry.service';
import { getPrimaryFile } from '~/server/utils/model-helpers';
import { preferCurrentFiles } from '~/server/schema/model-file.schema';
import { ScanResultCode } from '~/shared/utils/prisma/enums';
import { ModelUsageControl } from '~/shared/utils/prisma/enums';
import { articleReadSelect, canReadArticle } from '~/server/services/article-read';
import { canViewBounty } from '~/server/services/bounty-visibility';
import { getUsersBlockingViewer } from '~/server/services/user-preferences.service';
import { hasFailedScan } from '~/server/utils/failed-scan';
import { logToAxiom, safeError } from '~/server/logging/client';
import {
  deliveryKeyCandidates,
  resolveDownloadUrl,
  safeDecodeURIComponent,
} from '~/utils/delivery-worker';
import type { ResolveAttribution } from '~/utils/resolve-attribution';
import type { NameableFile, NameableModel, NameableVersion } from '~/utils/model-file-naming';
import { resolveModelFileName, servedModelFileName } from '~/utils/model-file-naming';
import { apiModelFaceSite } from '~/shared/utils/model-sfw-face';
import { getServedModelNames } from '~/server/services/model-sfw-face.service';
import { removeEmpty } from '~/utils/object-helpers';
import { isDefined } from '~/utils/type-guards';
import { canViewPoiModel } from '~/server/utils/poi-model-visibility';
import { ownerViewOrModerator } from '~/server/auth/full-user-credential';
import { throwBadRequestError } from '~/server/utils/errorHandling';
import { classifyUploadKey, parseUploadObjectUrl } from '~/server/utils/model-file-url-bound';
import { dbRead } from '../db/client';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import { isUserDownloadBlocklisted } from '~/server/services/download-blocklist.service';
import { readModelVersionForFileViaKysely } from '~/server/services/hot-reads-5.reads';
import {
  downloadFileSelect,
  readDownloadFilesViaKysely,
} from '~/server/services/hot-reads-6.reads';
import type { DownloadFilesWhere } from '@civitai/db-queries/hot-reads-6';
import { hasEntityAccess } from './common.service';
import { getModelVersionAccessPermissions } from './model-version-access.service';
import {
  holdsDownloadGrant,
  isVersionDownloadableFor,
} from '~/shared/utils/model-version-download';
import { trainingDataShareRestricted } from './training-data-restricted.service';
import { trainingDataServableOnHost } from '~/shared/utils/training-data-visibility';
import {
  getVersionEarlyAccess,
  isModelArchived,
  isModelDeleted,
  isModelTakenDown,
  isVersionPublished,
  isVersionWeightsLocked,
} from '~/server/utils/model-version-gates';

export const getFilesByEntity = async ({ id, ids, type }: GetFilesByEntitySchema) => {
  if (!id && (!ids || ids.length === 0)) {
    return [];
  }

  const files = await dbRead.file.findMany({
    where: { entityId: ids ? { in: ids } : id, entityType: type },
    select: { id: true, name: true, url: true, sizeKB: true, metadata: true, entityId: true },
  });

  return files.map(({ metadata, ...file }) => ({
    ...file,
    metadata: (metadata as Prisma.JsonObject) ?? {},
  }));
};

/** File metadata only the bounty entry file check and its moderator override write. Never taken from a caller. */
export const SERVER_FILE_METADATA_KEYS = [
  'sha256Server',
  'hashCheckedAt',
  'hashAttemptedAt',
  'hashFailCount',
  'hashLastError',
  'blockedReason',
  'checkOverride',
] as const;

function callerMetadata(metadata: unknown) {
  return Object.fromEntries(
    Object.entries((metadata ?? {}) as Record<string, unknown>).filter(
      ([key]) => !(SERVER_FILE_METADATA_KEYS as readonly string[]).includes(key)
    )
  );
}

/**
 * An attachment url a user sets must name their own upload in one of our upload buckets. Only a
 * bounty entry may hold a model upload (a model bounty's deliverable); elsewhere it would never serve.
 */
export function assertOwnUploadUrls(urls: string[], userId: number, entityType: string) {
  for (const url of urls) {
    const parsed = parseUploadObjectUrl(url);
    if (
      parsed.ok &&
      classifyUploadKey(parsed.key, userId).kind === 'own-upload' &&
      (entityType === 'BountyEntry' || !modelFileKeyOwner(url))
    )
      continue;
    throw throwBadRequestError(
      "This file's upload could not be matched to your account. Upload the file again."
    );
  }
}

export const updateEntityFiles = async ({
  tx,
  entityId,
  entityType,
  files,
  ownRights,
  userId,
}: {
  tx: Prisma.TransactionClient;
  entityId: number;
  entityType: string;
  files: BaseFileSchema[];
  ownRights: boolean;
  /** Who is saving: a new or changed url must be their own upload. */
  userId: number;
}) => {
  const updatedFiles = files.filter((f) => f.id);
  const storedUrls = new Map(
    (
      await tx.file.findMany({
        where: { id: { in: updatedFiles.map((f) => f.id as number) }, entityId, entityType },
        select: { id: true, url: true },
      })
    ).map((f) => [f.id, f.url])
  );
  assertOwnUploadUrls(
    files.filter((f) => !f.id || storedUrls.get(f.id) !== f.url).map((f) => f.url),
    userId,
    entityType
  );

  // A file saved again at the same url keeps its check result; a new url is checked afresh. The
  // result is read inside this UPDATE, from the row as it is written, so a moderator's change to it
  // is never written back over; read it in an earlier statement and that guarantee is gone. The
  // server keys must be read from `f`, the row being updated, not a joined or sub-selected copy. In
  // id order, so two saves of one item take the row locks in the same order.
  for (const file of [...updatedFiles].sort((a, b) => (a.id as number) - (b.id as number))) {
    const metadata = { ...callerMetadata(file.metadata), ownRights };
    const count = await tx.$executeRaw`
      UPDATE "File" f
      SET name = ${file.name}, url = ${file.url}, "sizeKB" = ${file.sizeKB},
        metadata = ${JSON.stringify(metadata)}::jsonb || CASE
          WHEN f.url = ${file.url} AND jsonb_typeof(f.metadata) = 'object' THEN COALESCE(
            (SELECT jsonb_object_agg(key, value) FROM jsonb_each(f.metadata)
              WHERE key = ANY(${[...SERVER_FILE_METADATA_KEYS]}::text[])),
            '{}'::jsonb
          )
          ELSE '{}'::jsonb
        END
      WHERE f.id = ${file.id} AND f."entityId" = ${entityId} AND f."entityType" = ${entityType}
    `;
    if (count !== 1) throw throwBadRequestError('A file to update is not part of this item.');
  }

  // Delete any files that were removed.
  const deletedFileIds = files.map((x) => x.id).filter(isDefined);

  if (deletedFileIds.length >= 0) {
    await tx.file.deleteMany({
      where: {
        entityId,
        entityType,
        id: { notIn: deletedFileIds },
      },
    });
  }

  const newFiles = files.filter((x) => !x.id);

  if (newFiles.length > 0) {
    // Create any new files.
    await tx.file.createMany({
      data: newFiles.map((file) => ({
        ...file,
        entityId,
        entityType,
        metadata: { ...callerMetadata(file.metadata), ownRights },
      })),
    });
  }
};

export const getFileWithPermission = async ({
  fileId,
  userId,
  isModerator,
  ownerView,
  redCapable,
  attribution,
}: {
  fileId: number;
  userId?: number;
  isModerator?: boolean;
  /** The request carries the owner's view (a session or a full-scope key). */
  ownerView: boolean;
  /** For a bounty entry file that is a model file, which is served under the model's gates. */
  redCapable: boolean;
  attribution: ResolveAttribution;
}) => {
  const file = await dbRead.file.findUnique({
    where: { id: fileId },
    select: { url: true, name: true, metadata: true, entityId: true, entityType: true },
  });

  if (!file) return null;
  if (!isModerator && !deliveryKeyIsCanonical(file.url)) return null;

  const viewer = { id: ownerViewerId(userId, ownerView), isModerator };
  const awardedEntry = async (bountyId: number, entryId: number) =>
    !!userId &&
    (
      await dbRead.bountyBenefactor.findUnique({
        where: { bountyId_userId: { bountyId, userId } },
        select: { awardedToId: true },
      })
    )?.awardedToId === entryId;
  const blockedBy = (ownerId: number | null) =>
    ownerId !== null &&
    getUsersBlockingViewer({ id: userId, isModerator }).then((ids) => ids.has(ownerId));

  switch (file.entityType) {
    case 'BountyEntry': {
      const entry = await dbRead.bountyEntry.findUnique({
        where: { id: file.entityId },
        select: {
          userId: true,
          bountyId: true,
          bounty: { select: { availability: true, userId: true } },
        },
      });
      if (!entry) return null;
      if (!isModerator && !canViewBounty(entry.bounty, viewer)) return null;
      // The entrant and anyone who awarded the entry keep it, whoever blocks them later.
      if (
        ((await blockedBy(entry.bounty.userId)) || (await blockedBy(entry.userId))) &&
        userId !== entry.userId &&
        !(await awardedEntry(entry.bountyId, file.entityId))
      )
        return null;

      const bountyEntryFiles = await getBountyEntryFilteredFiles({
        id: file.entityId,
        userId,
        isModerator,
        ownerView,
      });
      if (!bountyEntryFiles.some((x) => x.id === fileId && !!x.url)) {
        return null;
      }

      const modelFile = await findModelFileForKey(file.url);
      if (!modelFile) return file;
      const download = await getFileForModelVersion({
        modelVersionId: modelFile.modelVersionId,
        fileId: modelFile.id,
        user: { id: userId, isModerator },
        poiOwnerView: ownerView,
        attribution,
        redCapable,
      });
      return download.status === 'success' ? file : null;
    }
    case 'Article': {
      if (modelFileKeyOwner(file.url) || (await findModelFileForKey(file.url))) return null;
      const article = await dbRead.article.findUnique({
        where: { id: file.entityId },
        select: articleReadSelect,
      });
      if (!article) return isModerator ? file : null;
      if (!canReadArticle(article, viewer)) return null;
      return (await blockedBy(article.userId)) ? null : file;
    }
    case 'Bounty': {
      if (modelFileKeyOwner(file.url) || (await findModelFileForKey(file.url))) return null;
      const bounty = await dbRead.bounty.findUnique({
        where: { id: file.entityId },
        select: { availability: true, userId: true },
      });
      if (!bounty) return isModerator ? file : null;
      if (!canViewBounty(bounty, viewer)) return null;
      return (await blockedBy(bounty.userId)) ? null : file;
    }
    default:
      return null;
  }
};

// Where model weights are uploaded: `model/<userId>/…` (`<userId>/model/…` before 2023-08), and
// `modelVersion/<versionId>/…` for a training checkpoint. Matched at any segment, so a bucket left
// in front of the key by an unrecognised host still matches.
const MODEL_KEY =
  /(?:^|\/)((?:model\/([1-9]\d*)|([1-9]\d*)\/model|modelVersion\/([1-9]\d*))\/[^/].*)$/s;
// Any upload, `<type>/<userId>/…` (`<userId>/<type>/…` before 2023-08): other model files (VAEs,
// configs, training data) are uploaded as `default` like attachments are.
const TYPES = Object.values(UploadType).join('|');
const UPLOAD_KEY = new RegExp(
  `(?:^|/)((?:(?:${TYPES})/([1-9]\\d*)|([1-9]\\d*)/(?:${TYPES})|modelVersion/([1-9]\\d*))/[^/].*)$`,
  's'
);

/**
 * Whether `url`'s key has no `.`/`..`, empty or `\` segment raw, decoded or decoded again, and
 * gains no `/` when decoded a second time.
 */
function deliveryKeyIsCanonical(url: string) {
  const [decoded, raw] = deliveryKeyCandidates(url);
  const again = safeDecodeURIComponent(decoded);
  if (decoded.split('/').length !== again.split('/').length) return false;
  return [raw, decoded, again]
    .flatMap((key) => key.split('/'))
    .every((segment) => segment !== '' && !/^\.{1,2}$/.test(segment) && !segment.includes('\\'));
}

/**
 * The key `url` names under `layout`, with the user or the checkpoint's version it belongs to;
 * undefined when it names anything else.
 */
function keyOwner(url: string, layout: RegExp) {
  for (const key of deliveryKeyCandidates(url)) {
    const match = layout.exec(key);
    if (!match) continue;
    const [, ownedKey, userId, legacyUserId, modelVersionId] = match;
    return modelVersionId
      ? { key: ownedKey, modelVersionId: Number(modelVersionId) }
      : { key: ownedKey, userId: Number(userId ?? legacyUserId) };
  }
  return undefined;
}
const modelFileKeyOwner = (url: string) => keyOwner(url, MODEL_KEY);

/** The model file stored at the same key as `url`, looked up among the key owner's models. */
async function findModelFileForKey(url: string) {
  const owner = keyOwner(url, UPLOAD_KEY);
  if (!owner) return null;
  // A stored url may carry the name encoded or not, whichever form the attachment's url used.
  const lastSegment = (key: string) => key.slice(key.lastIndexOf('/') + 1);
  const names = [
    ...new Set([
      ...deliveryKeyCandidates(url).map(lastSegment),
      encodeURIComponent(lastSegment(owner.key)),
    ]),
  ];
  const candidates = await dbRead.modelFile.findMany({
    where: {
      OR: names.map((name) => ({ url: { endsWith: name } })),
      ...('userId' in owner
        ? { modelVersion: { model: { userId: owner.userId } } }
        : { modelVersionId: owner.modelVersionId }),
    },
    select: { id: true, url: true, modelVersionId: true },
  });
  return candidates.find((f) => keyOwner(f.url, UPLOAD_KEY)?.key === owner.key) ?? null;
}

/** Maps ModelFileType (with spaces) to ModelFileComponentType (camelCase) */
const fileTypeToComponentTypeMap: Record<string, ModelFileComponentType> = {
  VAE: 'VAE',
  'Text Encoder': 'TextEncoder',
  UNet: 'UNet',
  'Diffusion Model': 'DiffusionModel',
  CLIPVision: 'CLIPVision',
  ControlNet: 'ControlNet',
  Config: 'Config',
};

function isComponentFileType(type: string): type is ComponentFileType {
  return (componentFileTypes as readonly string[]).includes(type);
}

function fileTypeToComponentType(type: string): ModelFileComponentType | undefined {
  return fileTypeToComponentTypeMap[type];
}

type VersionDownloadAccessArgs = {
  modelVersionId: number;
  user?: { isModerator?: boolean | null; id?: number };
  poiOwnerView?: boolean;
  noAuth?: boolean;
  weightsLockExempt?: 'csam-report';
};

/**
 * The download route's version-level rule: whether `user` may download some file of this version.
 * File-level checks (visibility, scans, the training-data rules) come after it, in
 * `getFileForModelVersion`.
 */
async function resolveVersionDownloadAccess({
  modelVersionId,
  user,
  poiOwnerView = true,
  noAuth,
  weightsLockExempt,
}: VersionDownloadAccessArgs) {
  const refuse = (result: ModelVersionFileResult) => ({ ok: false as const, result });
  const { kyselyRead } = await loadKyselyDb();
  // The version and its model. The read's inner join drops a version whose model row was
  // hard-deleted (an orphaned foreign key), so that version is `not-found` (404), not a 500.
  const modelVersion = await readModelVersionForFileViaKysely(kyselyRead, modelVersionId);

  if (!modelVersion) return refuse({ status: 'not-found' });

  // disablePoi - Disables downloads for POI resources.
  const poiViewer = ownerViewOrModerator(user, poiOwnerView);
  if (!canViewPoiModel(modelVersion.model.poi, modelVersion.model.userId, poiViewer)) {
    return refuse({ status: 'not-found' });
  }

  const [versionAccess] = await hasEntityAccess({
    entityIds: [modelVersion?.id],
    entityType: 'ModelVersion',
    userId: user?.id,
    isModerator: user?.isModerator ?? undefined,
  });

  // Paid-access gate now sourced from PaidAccess (mirrors the old columns during Phase 1).
  const { inEarlyAccess, deadline } = await getVersionEarlyAccess(modelVersion.id);
  const isDownloadable = modelVersion.usageControl === ModelUsageControl.Download;

  if (!noAuth && isModelArchived(modelVersion)) return refuse({ status: 'archived' });

  const isMod = user?.isModerator;
  const userId = user?.id;
  const isOwner = !!userId && modelVersion.model.userId === userId;

  // A deleted or taken-down model is downloadable by moderators only — no exceptions. This
  // gate runs before every other access path (owner, internal noAuth callers,
  // and the published-state check) so such a model can never be served to its
  // owner or anyone else. Owners are otherwise allowed to download their own
  // unpublished work, but the owner is frequently the exact party a takedown
  // targets (the uploader). Both answer the same `not-found`.
  if ((isModelDeleted(modelVersion) || isModelTakenDown(modelVersion)) && !isMod)
    return refuse({ status: 'not-found' });

  const canDownload = noAuth || isMod || isOwner || isVersionPublished(modelVersion);

  if (!canDownload) return refuse({ status: 'not-found' });
  // After the not-found gates, so a caller who can't see the version can't learn it is locked;
  // before every exception below (grant, buyer), and it binds owners and moderators too.
  if (isVersionWeightsLocked(modelVersion) && weightsLockExempt !== 'csam-report')
    return refuse({ status: 'downloads-disabled' });

  let grantedDownload = false;
  if (modelVersion.usageControl !== ModelUsageControl.Download && !isMod && !isOwner) {
    const heldPermissions = userId
      ? await getModelVersionAccessPermissions(userId, modelVersion.id)
      : 0;
    grantedDownload = isVersionDownloadableFor({
      usageControl: modelVersion.usageControl,
      isOwnerOrMod: false,
      holdsDownload: holdsDownloadGrant(heldPermissions),
    });
    if (!grantedDownload) return refuse({ status: 'downloads-disabled' });
  }

  const requireAuth = modelVersion.requireAuth || !env.UNAUTHENTICATED_DOWNLOAD;
  if (requireAuth && !userId) return refuse({ status: 'unauthorized' });

  // The paid gate is checked BEFORE the generic access check so a gated version routes the user to
  // the purchase flow; the other order collapses it into a bare denial and loses the reason.
  // `permissions` only carries grant bits when there IS a grant — hasEntityAccess reports "no grant"
  // as -1 (every bit set), so testing the bit alone reads a buyer-less user as already owning the
  // download and skips the purchase route.
  const boughtDownload =
    !!versionAccess?.hasAccess &&
    (versionAccess.permissions & EntityAccessPermission.EarlyAccessDownload) !== 0;
  if (inEarlyAccess && !boughtDownload && !isMod && !isOwner) {
    return refuse({
      status: 'early-access',
      details: { deadline, baseModel: modelVersion.baseModel },
    });
  }

  // `unauthorized` means "no session" and callers answer it with a login redirect. A signed-in user
  // who lacks a grant must NOT get that — they bounce off /login straight back to the page they came
  // from, which reads as the download button doing nothing at all.
  if (!(versionAccess?.hasAccess ?? true)) {
    return refuse({ status: userId ? 'no-access' : 'unauthorized' });
  }

  return {
    ok: true as const,
    modelVersion,
    inEarlyAccess,
    isDownloadable,
    grantedDownload,
    isMod,
    isOwner,
    userId,
  };
}

/**
 * Whether `user` may download this version, by the download route's own rules: its user blocklist
 * and the version rule. Not its per-user download rate limit, nor the file-level checks.
 */
export async function mayDownloadModelVersion(
  modelVersionId: number,
  user: { id?: number; isModerator?: boolean | null } | undefined
) {
  if (user?.id && (await isUserDownloadBlocklisted(user.id))) return false;
  return (await resolveVersionDownloadAccess({ modelVersionId, user })).ok;
}

export const getFileForModelVersion = async ({
  modelVersionId,
  type,
  format,
  size,
  fp,
  quantType,
  user,
  poiOwnerView = true,
  noAuth,
  fileId,
  direct,
  attribution,
  redCapable,
  showSfwFace = false,
  weightsLockExempt,
  keptTrainingDataFallback,
}: {
  modelVersionId: number;
  type?: ModelFileType;
  format?: ModelFileFormat;
  size?: ModelFileSize;
  fp?: string;
  quantType?: string;
  user?: {
    isModerator?: boolean | null;
    id?: number;
    permissions?: string[];
    tier?: string;
    filePreferences?: UserFilePreferences;
  };
  /** Whether `user` reads a POI-flagged model as its owner; false for a scoped API key. */
  poiOwnerView?: boolean;
  noAuth?: boolean;
  fileId?: number;
  /**
   * Resolve to an origin-direct URL rather than the CDN-fronted one. Affects only
   * which host serves the bytes — every access decision above is unchanged, and
   * this flag is read after all of them.
   */
  direct?: boolean;
  /**
   * Which code path and actor this resolve is for, forwarded to the storage
   * resolver for attribution only. Required so every caller names itself.
   */
  attribution: ResolveAttribution;
  /** Name the file by the model's .com face: set for a restricted region or a civitai.com request (`downloadNameShowsSfwFace`). */
  showSfwFace?: boolean;
  /** Whether the request's host serves mature content (`isRedCapableHost`). When false, a
   *  Training Data file rated above PG13 or not fully rated is not-found for anyone but its owner
   *  or a moderator. */
  redCapable: boolean;
  /** The CSAM report archiver's own server-side fetch, the one path the weights lock exempts.
   *  Every other check still applies. */
  weightsLockExempt?: 'csam-report';
  /** Take the latest kept (soft-deleted) Training Data when none is live. Only the report pack sets it. */
  keptTrainingDataFallback?: boolean;
}): Promise<ModelVersionFileResult> => {
  const { kyselyRead } = await loadKyselyDb();
  const access = await resolveVersionDownloadAccess({
    modelVersionId,
    user,
    poiOwnerView,
    noAuth,
    weightsLockExempt,
  });
  if (!access.ok) return access.result;
  const { modelVersion, inEarlyAccess, isDownloadable, grantedDownload, isMod, isOwner, userId } =
    access;

  // Get the correct file
  let file: FileResult | null = null;
  let versionFiles: FileResult[] = [];
  const readFiles = (where: DownloadFilesWhere) => readDownloadFilesViaKysely(kyselyRead, where);
  // Kept Training Data is evidence: only moderators (by file id) and the report pack reach it.
  if (fileId) {
    // Direct file lookup by ID — bypasses type-based resolution. Fetched as the whole version's
    // files rather than the one row so the siblings come along; it is the same single query.
    const found = await readFiles({
      modelVersionId,
      publicOnly: !isOwner && !isMod,
      ...(isMod && { includeDeleted: true }),
    });
    versionFiles = found.filter((candidate) => !candidate.deletedAt) as FileResult[];
    file =
      (found.find(
        (candidate) =>
          candidate.id === fileId && (!candidate.deletedAt || candidate.type === 'Training Data')
      ) as FileResult | undefined) ?? null;
  } else {
    const keptFallback = !!keptTrainingDataFallback && type === 'Training Data';
    // Try local files on this model version first. A replaced file is a quarantined component whose
    // linked replacement is the fallback below, so it must not win here.
    const files = await readFiles({
      modelVersionId,
      notReplaced: true,
      type,
      publicOnly: !isOwner && !isMod,
      ...(keptFallback && { includeDeleted: true }),
    });
    versionFiles = files.filter((candidate) => !candidate.deletedAt) as FileResult[];
    const metadata = {
      ...user?.filePreferences,
      ...removeEmpty({ format, size, fp, quantType }),
    } as FileMetadata;
    const castedFiles = preferCurrentFiles(files) as Array<
      Omit<FileResult, 'metadata'> & { metadata: FileMetadata }
    >;
    file = getPrimaryFile(castedFiles, { metadata });

    // If no local file found and the requested type is a component type,
    // fall back to linked components (external files on other model versions)
    if (!file && type && isComponentFileType(type)) {
      const componentType = fileTypeToComponentType(type);
      const linked = componentType
        ? await dbRead.recommendedResource.findFirst({
            where: {
              sourceId: modelVersionId,
              AND: [
                { settings: { path: ['isLinkedComponent'], equals: true } },
                { settings: { path: ['componentType'], equals: componentType } },
              ],
            },
            select: { resourceId: true },
          })
        : null;
      // The linked version is downloaded under its own gates, as a direct download of it would be;
      // anything but a served file serves nothing here.
      const linkedDownload = linked
        ? await getFileForModelVersion({
            modelVersionId: linked.resourceId,
            type: 'Model',
            user,
            poiOwnerView,
            noAuth,
            attribution,
            redCapable,
            showSfwFace,
          })
        : undefined;
      // A storage failure stays uncacheable rather than reading as a missing file.
      if (linkedDownload?.status === 'resolve-failed') return linkedDownload;
      if (linked && linkedDownload?.status === 'success') {
        const linkedFile = await dbRead.modelFile.findFirst({
          where: { id: linkedDownload.fileId, modelVersionId: linked.resourceId },
          select: downloadFileSelect,
        });
        if (linkedFile) {
          file = { ...linkedFile, type: type } as FileResult;
          // Belongs to the linked version, so this version's files are not its siblings.
          versionFiles = [];
        }
      }
    }
  }
  if (!file) return { status: 'not-found' };
  // The report archiver's own fetch is exempt: it packs the data a report is about.
  if (file.type === 'Training Data' && isMod && !isOwner && weightsLockExempt !== 'csam-report') {
    const { moderatorMayTakeTrainingData } = await import(
      '~/server/services/training-data-moderator-access.service'
    );
    if (!userId || !(await moderatorMayTakeTrainingData({ ...user, id: userId }, modelVersionId)))
      return { status: 'not-found' };
  }
  if (
    file.type === 'Training Data' &&
    !isOwner &&
    !isMod &&
    !trainingDataServableOnHost(
      file.metadata as { nsfwLevel?: unknown; fullyRated?: unknown } | null,
      redCapable
    )
  )
    return { status: 'not-found' };
  if (
    file.type === 'Training Data' &&
    !isOwner &&
    !isMod &&
    (await trainingDataShareRestricted(dbRead, modelVersionId))
  )
    return { status: 'not-found' };
  // Fails closed: an unscanned or failed dataset is served only to its owner and moderators.
  if (
    file.type === 'Training Data' &&
    !isOwner &&
    !isMod &&
    file.virusScanResult !== ScanResultCode.Success
  )
    return { status: 'not-found' };
  if (!isMod && hasFailedScan(file)) return { status: 'failed-scan' };
  // After every gate, so a caller who could not see the file still gets the plain not-found.
  if (file.type === 'Training Data' && file.dataPurged) return { status: 'data-removed' };

  // Named against every file on the version, not only the files this request could pick from:
  // otherwise two files sharing an uploaded name both download under it and overwrite each other.
  const pickedFromAll = !!fileId && (isOwner || !!isMod);
  if (versionFiles.length && !pickedFromAll) {
    versionFiles = (await readFiles({ modelVersionId })) as FileResult[];
  }

  const served = await getServedModelNames(
    [modelVersion.model.id],
    apiModelFaceSite(showSfwFace),
    showSfwFace
  );
  const filename = servedModelFileName(
    { modelId: modelVersion.model.id, model: modelVersion.model, modelVersion, file, versionFiles },
    served
  );
  // The lock protects the bytes, not the row: a file sharing a locked version's url is refused on
  // any version.
  if (weightsLockExempt !== 'csam-report' && (await isWeightsLockedStorageKey(file.url)))
    return { status: 'downloads-disabled' };
  try {
    const { url, urlExpiryDate } = await resolveDownloadUrl(file.id, file.url, filename, {
      direct,
      ...attribution,
    });
    return {
      status: 'success',
      url,
      // The legacy delivery-worker path hands this back as JSON text, not a Date.
      urlExpiresAt: new Date(urlExpiryDate),
      fileId: file.id,
      sizeKB: file.sizeKB,
      modelId: modelVersion.model.id,
      modelVersionId,
      nsfw: modelVersion.model.nsfw,
      inEarlyAccess,
      metadata: file.metadata as FileMetadata,
      isDownloadable,
      grantedDownload,
      // The download endpoint excludes unpublished versions from the download metric — a draft is only
      // reachable by its owner and by internal services, so anything fetching one isn't a download.
      published: isVersionPublished(modelVersion),
    };
  } catch (err) {
    // Both storage-resolver and delivery-worker fallback rejected this file —
    // usually an un-registered `file_locations` row on a bucket the
    // delivery-worker doesn't know, or a stored `file.url` whose delivery URL no
    // longer resolves. A broken/missing delivery URL is a *not-found* (the file
    // is not deliverable), NOT a server fault — so the endpoint should answer
    // 404, not 500. `resolveDownloadUrl` no longer throws `URI malformed` on a
    // malformed/already-encoded URL (delivery-worker now decodes best-effort),
    // so reaching this catch means the file genuinely can't be resolved.
    //
    // Use a DISTINCT `resolve-failed` status (not the deterministic `not-found`)
    // so the endpoint can mark this 404 `Cache-Control: no-store`. This catch
    // fires on TRANSIENT delivery-worker/storage-resolver non-2xx too (a storage
    // outage, not just a permanently-broken URL); under `PublicEndpoint`'s default
    // `s-maxage=300` a transient failure would otherwise let the CDN edge-cache
    // "File not found" for ~5 min for a file that actually exists, even after the
    // backend recovers. The deterministic by-id `not-found` stays cacheable.
    //
    // Still log so the leak is visible in production. safeError includes
    // `name: 'Error'` which must be spread BEFORE our literal `name` or the
    // event name gets overwritten.
    logToAxiom({
      type: 'error',
      ...safeError(err),
      name: 'resolve-download-url-failed',
      fileId: file.id,
      modelId: modelVersion.model.id,
      modelVersionId,
      fileUrl: file.url,
      fileType: file.type,
      userId: user?.id,
    });
    return { status: 'resolve-failed' };
  }
};

export function getDownloadFilename({
  model,
  modelVersion,
  file,
  versionFiles,
}: {
  model: NameableModel;
  modelVersion: NameableVersion;
  file: NameableFile;
  versionFiles?: NameableFile[];
}) {
  return resolveModelFileName({ model, modelVersion, file, versionFiles });
}

/** The report pack's server-side Training Data fetch. */
export function getReportPackTrainingDataFile(
  modelVersionId: number,
  user: Parameters<typeof getFileForModelVersion>[0]['user']
) {
  return getFileForModelVersion({
    modelVersionId,
    type: 'Training Data',
    user,
    attribution: { caller: 'other', actor: 'internal' },
    redCapable: true,
    weightsLockExempt: 'csam-report',
    keptTrainingDataFallback: true,
  });
}

type ModelVersionFileResult =
  | {
      status:
        | 'not-found'
        | 'resolve-failed'
        | 'unauthorized'
        | 'no-access'
        | 'archived'
        | 'data-removed'
        | 'downloads-disabled'
        | 'failed-scan'
        | 'error';
    }
  | {
      status: 'early-access';
      details: {
        deadline?: Date;
        /** Lets the caller say a non-commercial version can't be bought, instead of offering a purchase. */
        baseModel: string;
      };
    }
  | {
      status: 'success';
      url: string;
      urlExpiresAt: Date;
      fileId: number;
      sizeKB: number;
      modelId: number;
      modelVersionId: number;
      nsfw: boolean;
      inEarlyAccess: boolean;
      metadata: FileMetadata;
      isDownloadable?: boolean;
      /** Served on a version that is not `Download` under the viewer's own download grant (a past buyer). */
      grantedDownload?: boolean;
      published: boolean;
    };

type FileResult = {
  type: string;
  id: number;
  name: string;
  overrideName?: string | null;
  metadata: Prisma.JsonValue;
  sizeKB: number;
  hashes: {
    hash: string;
  }[];
  url: string;
  pickleScanResult: ScanResultCode;
  virusScanResult: ScanResultCode;
  dataPurged: boolean;
};
