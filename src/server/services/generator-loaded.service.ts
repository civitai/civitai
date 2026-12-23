import { chunk, groupBy, uniq } from 'lodash-es';
import { dbRead, dbWrite } from '~/server/db/client';
import { resourceDataCache } from '~/server/redis/resource-data.redis';
import { bustResourceResidency } from '~/server/services/resource-residency.service';
import { getGenerationFile } from '~/server/utils/resource-air';
import { parseAIRSafe, versionIdFromAir } from '~/shared/utils/air';

const READ_BATCH = 5000;
const WRITE_BATCH = 5000;

async function getDefaultFileIds(versionIds: number[]) {
  const defaults = new Map<number, number>();
  for (const batch of chunk(versionIds, READ_BATCH)) {
    const files = await dbRead.modelFile.findMany({
      where: { modelVersionId: { in: batch }, replacedAt: null, deletedAt: null },
      select: { id: true, modelVersionId: true, type: true, metadata: true, visibility: true },
    });
    const byVersion = groupBy(
      files.map((file) => ({ ...file, metadata: file.metadata as BasicFileMetadata })),
      'modelVersionId'
    );
    for (const [versionId, versionFiles] of Object.entries(byVersion)) {
      const file = getGenerationFile(versionFiles);
      if (file) defaults.set(Number(versionId), file.id);
    }
  }
  return defaults;
}

/** Keyed by AIR. Omits a version's non-default files: only the default is what generation loads unasked. */
export async function getResidentVersionIds(airs: string[]) {
  const named = airs.flatMap((air) => {
    const versionId = versionIdFromAir(air);
    if (versionId == null) return [];
    const fileId = parseAIRSafe(air)?.modelFileId;
    return [{ air, versionId, fileId: fileId ? Number(fileId) : undefined }];
  });
  const defaultFileIds = await getDefaultFileIds(
    uniq(named.filter((x) => x.fileId != null).map((x) => x.versionId))
  );
  return new Map(
    named
      .filter((x) => x.fileId == null || x.fileId === defaultFileIds.get(x.versionId))
      .map((x) => [x.air, x.versionId])
  );
}

/**
 * Raw SQL rather than updateMany: Prisma's @updatedAt would bump ModelVersion."updatedAt", which is
 * on the public v1 payload and is remove-old-drafts' activity fence.
 */
export async function setGeneratorLoaded(ids: number[], loaded: boolean) {
  let updated = 0;
  for (const batch of chunk(ids, WRITE_BATCH))
    updated += await dbWrite.$executeRaw`
      UPDATE "ModelVersion" SET "generatorLoaded" = ${loaded} WHERE id = ANY(${batch}::int[])
    `;
  return updated;
}

/**
 * Every cache that serves residency, cleared after a `setGeneratorLoaded`: resourceDataCache to the
 * submit path (an hour, refusing a resource that has loaded) and the residency cache to the
 * Generation rows and submit's download estimate. Callers clear only after the search-index
 * enqueue — see the sync job.
 */
export async function bustGeneratorLoadedCaches(ids: number[]) {
  if (!ids.length) return;
  await Promise.all([resourceDataCache.bust(ids), bustResourceResidency(ids)]);
}
