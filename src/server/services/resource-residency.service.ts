import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import { dbRead } from '~/server/db/client';
import { REDIS_KEYS } from '~/server/redis/client';
import type { ResourceLoadAvailability } from '~/server/schema/resource-load.schema';
import { resourceAvailabilitySchema } from '~/server/schema/resource-load.schema';
import { getModelClient } from '~/server/services/orchestrator/models';
import { createCachedObject } from '~/server/utils/cache-helpers';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import {
  getGenerationFileChoices,
  modelVersionAirSelect,
  modelVersionToAir,
  type GenerationFileCandidate,
} from '~/server/utils/resource-air';
import { canPinGenerationFile } from '~/shared/form-graph/generation/pinned-file';
import { generatorReadiness } from '~/shared/generation/generator-readiness';
import type { ModelType } from '~/shared/utils/prisma/enums';

/** Each state fetch is an orchestrator grain call, so keep the fan-out bounded. */
export const STATE_FETCH_CONCURRENCY = 10;

export type VersionForAir = {
  id: number;
  name: string;
  usageControl?: string | null;
  baseModel: string;
  flags: number;
  model: { id: number; name: string; type: ModelType };
  files: GenerationFileCandidate[];
};

export async function getVersionsForAir(modelVersionIds: number[]) {
  return (await dbRead.modelVersion.findMany({
    where: { id: { in: modelVersionIds } },
    select: {
      ...modelVersionAirSelect,
      name: true,
      flags: true,
      usageControl: true,
      model: { select: { ...modelVersionAirSelect.model.select, name: true } },
    },
  })) as VersionForAir[];
}

export function parseAvailability(availability: unknown): ResourceLoadAvailability {
  const parsed = resourceAvailabilitySchema.safeParse(availability);
  return parsed.success ? parsed.data : { status: 'unknown' };
}

const RESIDENCY_CACHE_SECONDS = 30;

export type ResourceResidency = {
  modelVersionId: number;
  /** Set when the answer is for a file the user picked rather than the version's default. */
  modelFileId?: number;
  availability: ResourceLoadAvailability;
  /** Bytes. Absent when the resource is unknown to the orchestrator. */
  size?: number;
};

/** `fileId` is one of the version's file choices; the default's AIR stays unpinned (`modelVersionToAir`). */
async function fetchVersionResidency(
  version: VersionForAir,
  fileId?: number
): Promise<Omit<ResourceResidency, 'modelFileId'>> {
  if (generatorReadiness(version) === 'external')
    return { modelVersionId: version.id, availability: { status: 'external' } };
  const response = await getModelClient({
    client: internalOrchestratorClient,
    air: modelVersionToAir(version, fileId),
  });
  return {
    modelVersionId: version.id,
    availability: parseAvailability(response?.data?.availability),
    size: response?.data?.size,
  };
}

/** One orchestrator grain call per version — the cache's lookup. */
async function fetchResourceResidency(modelVersionIds: number[]) {
  const versions = await getVersionsForAir(modelVersionIds);

  const entries: Record<number, ResourceResidency> = {};
  const tasks = versions.map((version) => async () => {
    entries[version.id] = await fetchVersionResidency(version);
  });

  await limitConcurrency(tasks, STATE_FETCH_CONCURRENCY);
  return entries;
}

async function fetchFileResidency(fileIds: number[]) {
  const files = await dbRead.modelFile.findMany({
    where: { id: { in: fileIds } },
    select: { id: true, modelVersionId: true },
  });
  const versions = new Map(
    (await getVersionsForAir([...new Set(files.map((f) => f.modelVersionId))])).map((v) => [
      v.id,
      v,
    ])
  );

  const entries: Record<number, ResourceResidency> = {};
  const tasks = files.map((file) => async () => {
    const version = versions.get(file.modelVersionId);
    // Only a file that is one of its version's choices is answered, so the reply for a hidden file is
    // the same as for one that does not exist.
    const isChoice =
      !!version &&
      canPinGenerationFile(version) &&
      getGenerationFileChoices(version.files, version.model.type).some((f) => f.id === file.id);
    if (!version || !isChoice) return;
    entries[file.id] = { ...(await fetchVersionResidency(version, file.id)), modelFileId: file.id };
  });

  await limitConcurrency(tasks, STATE_FETCH_CONCURRENCY);
  return entries;
}

function createResourceResidencyCache() {
  return createCachedObject<ResourceResidency>({
    key: REDIS_KEYS.CACHES.RESOURCE_LOAD_RESIDENCY,
    idKey: 'modelVersionId',
    ttl: RESIDENCY_CACHE_SECONDS,
    // A hard miss takes no lock, and a popular checkpoint is asked for by every concurrent submit
    // naming it — so serve the expiring answer while one caller refreshes it.
    staleWhileRevalidate: true,
    lookupFn: (ids) => fetchResourceResidency(Array.isArray(ids) ? ids : [ids]),
  });
}

function createFileResidencyCache() {
  return createCachedObject<ResourceResidency & { modelFileId: number }>({
    key: REDIS_KEYS.CACHES.RESOURCE_LOAD_FILE_RESIDENCY,
    idKey: 'modelFileId',
    ttl: RESIDENCY_CACHE_SECONDS,
    staleWhileRevalidate: true,
    lookupFn: (ids) =>
      fetchFileResidency(Array.isArray(ids) ? ids : [ids]) as Promise<
        Record<number, ResourceResidency & { modelFileId: number }>
      >,
  });
}

// Built on first use, not on import: an eager cache fails every suite that wholesale-mocks redis or
// cache-helpers at collection. See `no-module-scope-cache`.
let residencyCacheInstance: ReturnType<typeof createResourceResidencyCache> | undefined;
function resourceResidencyCache() {
  return (residencyCacheInstance ??= createResourceResidencyCache());
}
let fileResidencyCacheInstance: ReturnType<typeof createFileResidencyCache> | undefined;
function fileResidencyCache() {
  return (fileResidencyCacheInstance ??= createFileResidencyCache());
}

export async function bustResourceResidency(modelVersionIds: number[]) {
  // Under staleWhileRevalidate a bust only backdates the entry, by default to leave it fresh for the
  // debounce window — serving the pre-change answer longer than not busting at all. Zero makes the
  // next read refresh it behind the lock.
  if (modelVersionIds.length)
    await resourceResidencyCache().bust(modelVersionIds, { debounceTime: 0 });
}

/**
 * Residency for versions at their default file and for picked files. A picked file is answered
 * for the AIR the generator loads it under, so a pick of the default reads the same unpinned AIR
 * the version does, which the orchestrator caches separately from the pinned one.
 *
 * `live` skips the shared caches, for a waiting generation's own few models: a cache can hold a
 * pre-queue `unavailable` for its whole TTL, which is exactly when the queue card needs a fresh one.
 */
export async function getResidency(
  {
    modelVersionIds = [],
    modelFileIds = [],
  }: { modelVersionIds?: number[]; modelFileIds?: number[] },
  { live = false }: { live?: boolean } = {}
): Promise<ResourceResidency[]> {
  const versionIds = [...new Set(modelVersionIds)];
  const fileIds = [...new Set(modelFileIds)];
  const [versions, files] = await Promise.all<Record<number, ResourceResidency>>([
    !versionIds.length
      ? {}
      : live
      ? fetchResourceResidency(versionIds)
      : resourceResidencyCache().fetch(versionIds),
    !fileIds.length ? {} : live ? fetchFileResidency(fileIds) : fileResidencyCache().fetch(fileIds),
  ]);
  return [...Object.values(versions), ...Object.values(files)];
}
