import { isTrustedOrchestratorUrl } from '~/server/services/orchestrator/trusted-blob-url';
import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import { CSAM_REPORT_LISTED_IMAGE_IDS_SQL } from '@civitai/shared/held-media';
import { ModelFileVisibility, ScanResultCode } from '~/shared/utils/prisma/enums';
import { isWeightsLocked } from '~/shared/constants/model-version-flags.constants';
import {
  trainingDataServableOnHost,
  trainingDataVisibility,
} from '~/shared/utils/training-data-visibility';

// The read side of dataset sharing, kept apart from the write side so the listing paths and the
// model-file service that import it do not pull in the model-file cache.

/** The owner's dataset-sharing choice, stored on the `Training Data` file's metadata. */
export type TrainingDataShare = { ownRights: boolean; shareDataset: boolean };

/** Sharing needs the rights: a share without them is stored as not shared. */
export function normalizeTrainingDataShare(share: Partial<TrainingDataShare>): TrainingDataShare {
  const ownRights = share.ownRights === true;
  return { ownRights, shareDataset: ownRights && share.shareDataset === true };
}

/**
 * Whether `owner` (an int SQL expression) may not share a training dataset: named on a CSAM report,
 * any of their images under CSAM review, blocked for CSAM or listed on a report, or the placeholder
 * owner a deleted account handed its models to. Separate legs, so each image test uses its own index.
 */
export function trainingDataOwnerRestrictedSql(owner: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(
    (${owner}) = -1
    OR EXISTS (
      SELECT 1 FROM "CsamReport" tr
      WHERE tr."userId" = ${owner} OR tr.details ->> 'secondaryUserId' = (${owner})::text
    )
    OR EXISTS (SELECT 1 FROM "Image" ti WHERE ti."userId" = ${owner} AND ti."needsReview" = 'csam')
    OR EXISTS (SELECT 1 FROM "Image" ti WHERE ti."userId" = ${owner} AND ti."blockedFor" = 'CSAM')
    OR (${owner}) IN (
      SELECT ri."userId" FROM (${Prisma.raw(CSAM_REPORT_LISTED_IMAGE_IDS_SQL)}) l
      JOIN "Image" ri ON ri.id = CASE WHEN l.id ~ '^[0-9]{1,9}$' THEN l.id::int END
    )
  )`;
}

/**
 * Whether the model version `versionId` (an int SQL expression) is on a CSAM report not yet sent or
 * archived. Sending and archiving read its training data from storage, so nothing may purge it first.
 */
export function trainingDataOnOpenReportSql(versionId: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM "CsamReport" ocr
    WHERE (ocr."reportSentAt" IS NULL OR ocr."archivedAt" IS NULL)
      AND jsonb_typeof(ocr.details -> 'modelVersionIds') = 'array'
      AND ocr.details -> 'modelVersionIds' @> jsonb_build_array(${versionId})
  )`;
}

/**
 * Whether the model version `versionId` (an int SQL expression) carries restricted content. A run
 * held for review (Paused) or Denied counts, whoever set it.
 */
export function trainingDataContentRestrictedSql(versionId: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(EXISTS (
    SELECT 1 FROM "ModelVersion" hv JOIN "Model" hm ON hm.id = hv."modelId"
    WHERE hv.id = ${versionId}
      AND (hm.poi OR hm.minor OR hm."tosViolation" OR hv."trainingStatus" IN ('Paused', 'Denied'))
  ) OR EXISTS (
    SELECT 1 FROM "Post" hp JOIN "Image" hi ON hi."postId" = hp.id
    WHERE hp."modelVersionId" = ${versionId}
      AND (hi."needsReview" IS NOT NULL OR hi."blockedFor" IS NOT NULL OR hi.ingestion = 'Blocked')
  ))`;
}

/**
 * Whether the training dataset of `modelVersionId` must not be shared: a restricted owner or
 * restricted content. `true` when that can't be read.
 */
export async function trainingDataShareRestricted(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  modelVersionId: number
): Promise<boolean> {
  const rows = await db.$queryRaw<{ restricted: unknown }[]>`
    SELECT (${trainingDataOwnerRestrictedSql(
      Prisma.raw('m."userId"')
    )} OR ${trainingDataContentRestrictedSql(Prisma.raw('mv.id'))}) AS restricted
    FROM "ModelVersion" mv JOIN "Model" m ON m.id = mv."modelId" WHERE mv.id = ${modelVersionId}
  `.catch((e: unknown) => {
    logToAxiom({
      type: 'error',
      name: 'training-data-share-restricted-check-failed',
      message: (e as Error).message,
    });
    return null;
  });
  if (!rows) return true;
  return rows.some((r) => r.restricted !== false);
}

type ListedFile = { id: number; type: string; visibility: string };

/**
 * `trainingDataListing`'s statement over the candidate versions. feed-go reads the same rows with an
 * embedded copy of this text (apps/feed-go/internal/v1models/training_data_listing.sql), held to it
 * byte for byte by feed-go-training-data-listing.parity.test.ts.
 */
export function trainingDataListingSql(candidates: number[]): Prisma.Sql {
  return Prisma.sql`
    SELECT mf.id, mf."virusScanResult", mf."pickleScanResult", mf.metadata -> 'nsfwLevel' AS "nsfwLevel",
      mf.metadata -> 'fullyRated' AS "fullyRated", (${trainingDataOwnerRestrictedSql(
        Prisma.raw('m."userId"')
      )}
      OR ${trainingDataContentRestrictedSql(Prisma.raw('mv.id'))}) AS restricted
    FROM "ModelFile" mf
    JOIN "ModelVersion" mv ON mv.id = mf."modelVersionId"
    JOIN "Model" m ON m.id = mv."modelId"
    WHERE mf."modelVersionId" = ANY(${candidates}::int[]) AND mf.type = 'Training Data'`;
}

/**
 * The version of `trainingDataListing`'s JS decision (its whole body, between the feed-go-rules
 * markers, src/shared/utils/training-data-visibility.ts, the source of isAboveSfwLevel, and the
 * values of sfwBrowsingLevelsFlag, ScanResultCode.Success and ScanResultCode.Danger it reads). feed-go mirrors it
 * (TrainingDataRulesVersion in apps/feed-go/internal/v1models/trainingdata.go) and lists Training
 * Data files only for a Node sending the same version. feed-go-training-data-listing.parity.test.ts hashes that source and fails
 * until this is bumped (in both places) whenever it changes.
 */
export const TRAINING_DATA_LISTING_RULES_VERSION = 4;

let listingSqlSha256: string | undefined;
/**
 * The SHA-256 (hex) of `trainingDataListingSql`'s text: the statement half of the rule set
 * `trainingDataListingRulesId` names (the decision half is TRAINING_DATA_LISTING_RULES_VERSION).
 */
export function trainingDataListingSqlSha256(): string {
  listingSqlSha256 ??= createHash('sha256').update(trainingDataListingSql([]).text).digest('hex');
  return listingSqlSha256;
}

/**
 * The rule set this build lists Training Data files by, as the feed-go shadow sends it with every
 * model sample: the statement's hash and the decision's version, `<sha256>;rules=<n>`. feed-go answers
 * a body with Training Data files only when both equal its own, and falls back otherwise.
 */
export function trainingDataListingRulesId(): string {
  return `${trainingDataListingSqlSha256()};rules=${TRAINING_DATA_LISTING_RULES_VERSION}`;
}

/**
 * Whether a file may be listed: a `Training Data` file is left out where its download would be
 * refused, so the listing never offers one. That is a shared dataset `trainingDataShareRestricted`
 * refuses, one `trainingDataServableOnHost` refuses on this host, one whose virus scan is not yet a
 * Success, or one whose pickle scan is a Danger. None applies to the owner and moderators (`viewerManages`). Fails closed: every
 * dataset is left out when the check can't be read.
 */
export async function trainingDataListing(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  versions: { id: number; files?: ListedFile[] | null }[],
  opts: { redCapable: boolean; viewerManages?: boolean }
): Promise<(file: ListedFile) => boolean> {
  return (await trainingDataListings(db, versions, opts)).listed;
}

/**
 * `trainingDataListing` for this host (`listed`) and, from the same rows, for a red-capable one
 * (`listedOnRed`): a file only the second lists is refused here by its rating alone.
 */
export async function trainingDataListings(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  versions: { id: number; files?: ListedFile[] | null }[],
  { redCapable, viewerManages = false }: { redCapable: boolean; viewerManages?: boolean }
): Promise<{ listed: (file: ListedFile) => boolean; listedOnRed: (file: ListedFile) => boolean }> {
  // feed-go-rules:begin (TRAINING_DATA_LISTING_RULES_VERSION: bump it when this body changes)
  const all = () => true;
  if (viewerManages) return { listed: all, listedOnRed: all };
  const candidates = versions
    // `files` is absent when the read did not select them (model-version getById without
    // `withFiles`): such a version lists nothing, so it has nothing to check.
    .filter((v) => v.files?.some((f) => f.type === 'Training Data'))
    .map((v) => v.id);
  if (!candidates.length) return { listed: all, listedOnRed: all };
  const rows = await db.$queryRaw<
    {
      id: number;
      nsfwLevel: unknown;
      fullyRated: unknown;
      virusScanResult: string;
      pickleScanResult: string;
      restricted: boolean | null;
    }[]
  >`${trainingDataListingSql(candidates)}`.catch((e: unknown) => {
    logToAxiom({
      type: 'error',
      name: 'training-data-share-check-failed',
      message: (e as Error).message,
    });
    return null;
  });
  if (!rows) {
    const none = (file: ListedFile) => file.type !== 'Training Data';
    return { listed: none, listedOnRed: none };
  }
  const listedOn = (red: boolean) => {
    const refused = new Set(
      rows
        .filter(
          (r) =>
            r.restricted !== false ||
            r.virusScanResult !== ScanResultCode.Success ||
            r.pickleScanResult === ScanResultCode.Danger ||
            !trainingDataServableOnHost(r, red)
        )
        .map((r) => r.id)
    );
    return (file: ListedFile) => !(file.type === 'Training Data' && refused.has(file.id));
  };
  const listed = listedOn(redCapable);
  return { listed, listedOnRed: redCapable ? listed : listedOn(true) };
  // feed-go-rules:end
}

type ViewedFile = { id: number; type: string; visibility: string; metadata?: unknown };

/** Training Data metadata the server writes for its own decisions; none of it is for display. */
const SERVER_ONLY_KEYS = ['datasetArchive', 'nsfwLevel', 'fullyRated'];

/**
 * The owner's view of their files: a share stored Private reads the same whatever kept it there,
 * with no reason attached.
 */
export function trainingDataOwnerView<
  T extends Pick<ViewedFile, 'type' | 'metadata'>[] | null | undefined
>(files: T): T {
  return files?.map((file) =>
    file.type === 'Training Data'
      ? { ...file, metadata: withoutServerOnlyKeys(file.metadata) }
      : file
  ) as T;
}

/**
 * A weights-locked version's files: moderators get them without epoch urls or hashes; everyone
 * else, the owner included, gets none (on the reads that apply this, not `getMyTrainingModels`).
 */
export function lockedVersionFiles<
  T extends { url?: unknown; metadata?: unknown; hashes?: unknown }[] | null | undefined
>(files: T, { isModerator }: { isModerator: boolean }): T {
  if (!files) return files;
  if (!isModerator) return [] as unknown as T;
  return withoutEpochUrls(files)!.map((file) =>
    'hashes' in file ? { ...file, hashes: [] } : file
  ) as T;
}

/** The version-level `hashes` is derived from the files, so it is emptied alongside them. */
export function lockedVersion<
  T extends {
    flags: number;
    files: { url?: unknown; metadata?: unknown; hashes?: unknown }[];
    hashes?: unknown[];
  }
>(version: T, viewer: { isModerator: boolean }): T {
  if (!isWeightsLocked(version.flags)) return version;
  return {
    ...version,
    files: lockedVersionFiles(version.files, viewer),
    ...('hashes' in version ? { hashes: [] } : {}),
  };
}

/**
 * Files without their training epochs' urls, which are the orchestrator's links to the run's
 * weights; everything else about each epoch is kept. A file whose own `url` is one of those links
 * (a Training Studio dataset placeholder holds its selected epoch until it is archived) loses it
 * too. For a model whose weights are withheld (`isModelDeletedOrTakenDown`) from everyone but moderators.
 */
export function withoutEpochUrls<
  T extends { url?: unknown; metadata?: unknown }[] | null | undefined
>(files: T): T {
  return files?.map((file) => {
    const metadata = file.metadata as Record<string, unknown> | null | undefined;
    const epochUrls = new Set<unknown>();
    let kept = metadata;
    if (metadata && typeof metadata === 'object') {
      const { selectedEpochUrl, ...rest } = metadata;
      epochUrls.add(selectedEpochUrl);
      const trainingResults = rest.trainingResults as { epochs?: unknown } | undefined;
      if (Array.isArray(trainingResults?.epochs)) {
        rest.trainingResults = {
          ...trainingResults,
          epochs: trainingResults.epochs.map((epoch: unknown) => {
            if (!epoch || typeof epoch !== 'object') return epoch;
            const { modelUrl, model_url, ...epochRest } = epoch as Record<string, unknown>;
            epochUrls.add(modelUrl);
            epochUrls.add(model_url);
            return epochRest;
          }),
        };
      }
      kept = rest;
    }
    const url =
      typeof file.url === 'string' &&
      (epochUrls.has(file.url) || isTrustedOrchestratorUrl(file.url))
        ? undefined
        : file.url;
    return { ...file, ...('url' in file ? { url } : {}), metadata: kept };
  }) as T;
}

/** Whether any of `files` could hold an epoch url, so a view need not look its model up otherwise. */
export function mayCarryEpochUrls(
  files: { url?: unknown; metadata?: unknown }[] | null | undefined
) {
  return !!files?.some((file) => {
    const metadata = file.metadata as Record<string, unknown> | null | undefined;
    return (
      !!metadata?.selectedEpochUrl ||
      !!metadata?.trainingResults ||
      (typeof file.url === 'string' && isTrustedOrchestratorUrl(file.url))
    );
  });
}

/** A `Training Data` file's metadata as its owner sees it (`trainingDataOwnerView`). */
export function withoutServerOnlyKeys<M>(metadata: M): M {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata;
  const copy = { ...(metadata as Record<string, unknown>) };
  for (const key of SERVER_ONLY_KEYS) delete copy[key];
  return copy as M;
}

/**
 * Everyone else's view (not the owner, not a moderator): a `Training Data` file is listed only
 * while it is Public and `trainingDataListing` lists it, and then without its metadata, so a row
 * that is absent reads the same as one never shared.
 */
export async function trainingDataPublicView<F extends ViewedFile>(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  versions: { id: number; files?: F[] | null }[],
  { redCapable }: { redCapable: boolean }
): Promise<TrainingDataPublicView<F>> {
  const { listed, listedOnRed } = await trainingDataListings(db, versions, { redCapable });
  const pointerOn =
    !redCapable &&
    versions.some((v) => v.files?.some((f) => f.type === 'Training Data')) &&
    (await isFlipt(FLIPT_FEATURE_FLAGS.TRAINING_DATA_RED_POINTER));
  // An absent `files` (not selected by the read) is passed through as it came.
  const view = <T extends F[] | null | undefined>(files: T): T =>
    files == null
      ? files
      : (files
          .filter((f) => f.type !== 'Training Data' || (f.visibility === 'Public' && listed(f)))
          .map((f) => (f.type === 'Training Data' ? { ...f, metadata: {} } : f)) as typeof files);
  const offDomain = (files: F[] | null | undefined): OffDomainTrainingData | null => {
    if (!pointerOn) return null;
    const file = files?.find(
      (f) => f.type === 'Training Data' && f.visibility === 'Public' && !listed(f) && listedOnRed(f)
    );
    return file
      ? { id: file.id, type: 'Training Data', visibility: file.visibility, offDomain: true }
      : null;
  };
  return Object.assign(view, { offDomain });
}

/**
 * A Public dataset this host refuses only for its rating: enough to point the viewer at civitai.red,
 * and nothing about the file itself.
 */
export type OffDomainTrainingData = {
  id: number;
  type: 'Training Data';
  visibility: string;
  offDomain: true;
};

type TrainingDataPublicView<F extends ViewedFile> = (<T extends F[] | null | undefined>(
  files: T
) => T) & { offDomain: (files: F[] | null | undefined) => OffDomainTrainingData | null };

/**
 * The visibility of a Training Studio dataset row. Only an archived zip that holds the whole run
 * (`complete`) can be shared; a placeholder never can.
 */
export async function studioDatasetVisibility(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  {
    modelVersionId,
    metadata,
    complete,
  }: { modelVersionId: number; metadata: Record<string, unknown>; complete: boolean }
) {
  const choice = normalizeTrainingDataShare(metadata);
  if (!choice.shareDataset) return trainingDataVisibility(choice);
  // A share that can't be honoured fails closed to Private, not to the owner-only Sensitive.
  if (!complete || (await trainingDataShareRestricted(db, modelVersionId)))
    return ModelFileVisibility.Private;
  return ModelFileVisibility.Public;
}

const VISIBILITY_RANK: Record<ModelFileVisibility, number> = {
  [ModelFileVisibility.Private]: 0,
  [ModelFileVisibility.Sensitive]: 1,
  [ModelFileVisibility.Public]: 2,
};

/**
 * Whether `modelVersionId` is a Training Studio version: it has a Studio dataset row, or it or its
 * model was published from Studio (a server-owned meta key, so deleting the row does not change the
 * answer). Any other `Training Data` file on that version stays Private for everyone but
 * moderators, so a second upload can't share what the Studio rules keep unshared.
 */
export async function versionHasStudioDataset(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  modelVersionId: number
): Promise<boolean> {
  const rows = await db.$queryRaw<{ id: number }[]>`
    SELECT mf.id FROM "ModelFile" mf
    WHERE mf."modelVersionId" = ${modelVersionId} AND mf.type = 'Training Data'
      AND mf.metadata ? 'selectedEpochUrl'
    UNION ALL
    SELECT mv.id FROM "ModelVersion" mv JOIN "Model" m ON m.id = mv."modelId"
    WHERE mv.id = ${modelVersionId}
      AND (mv.meta ? 'trainingStudioWorkflowId' OR m.meta ? 'trainingStudioWorkflowId')
    LIMIT 1
  `;
  return rows.length > 0;
}

/**
 * Makes every `Training Data` file on a Training Studio version Private, other than an archived
 * Studio dataset row, which keeps its own rules (`datasetArchive` is written only by the archive
 * job). For writes that put files on a version without going through the upload and edit paths,
 * such as a version merge. Returns the number of files changed.
 */
export async function keepTrainingDataPrivateOnStudioVersion(
  db: Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>,
  modelVersionId: number
): Promise<number> {
  if (!(await versionHasStudioDataset(db, modelVersionId))) return 0;
  return db.$executeRaw`
    UPDATE "ModelFile" SET visibility = 'Private'
    WHERE "modelVersionId" = ${modelVersionId}
      AND type = 'Training Data'
      AND visibility <> 'Private'
      AND NOT COALESCE(
        metadata ? 'selectedEpochUrl' AND metadata -> 'datasetArchive' ->> 'status' = 'archived',
        false
      )
  `;
}

/** A Training Studio dataset row: its sharing is decided by `studioDatasetVisibility`. */
export function isStudioDataset(file: { type: string; metadata: unknown }) {
  return (
    file.type === 'Training Data' &&
    !!file.metadata &&
    typeof file.metadata === 'object' &&
    'selectedEpochUrl' in file.metadata
  );
}

/**
 * Whether a Studio dataset row is still the placeholder the publish created: it holds the run's
 * selected epoch as its url until the archive job swaps the zip in. A file the owner uploaded in its
 * place has its own url, whatever its size.
 */
export function isStudioDatasetPlaceholder(file: {
  url: string;
  sizeKB: number;
  metadata: unknown;
}) {
  const epochUrl = (file.metadata as { selectedEpochUrl?: unknown } | null)?.selectedEpochUrl;
  return file.sizeKB === 0 && typeof epochUrl === 'string' && file.url === epochUrl;
}

/**
 * The visibility a Studio dataset row takes when its owner edits it directly: what they asked for,
 * but never above what `studioDatasetVisibility` allows for the stored zip, which an unrated item
 * also keeps unshared. A placeholder allows only Private.
 */
export async function cappedStudioDatasetVisibility(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  {
    modelVersionId,
    sizeKB,
    metadata,
    requested,
  }: {
    modelVersionId: number;
    sizeKB: number;
    metadata: Record<string, unknown>;
    requested: ModelFileVisibility;
  }
): Promise<ModelFileVisibility> {
  const archive = metadata.datasetArchive as { status?: string; complete?: boolean } | undefined;
  const allowed =
    sizeKB > 0 && archive?.status === 'archived'
      ? await studioDatasetVisibility(db, {
          modelVersionId,
          metadata,
          complete: archive.complete === true && metadata.fullyRated !== false,
        })
      : ModelFileVisibility.Private;
  return VISIBILITY_RANK[requested] <= VISIBILITY_RANK[allowed] ? requested : allowed;
}
