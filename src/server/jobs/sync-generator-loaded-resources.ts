import { chunk, uniq } from 'lodash-es';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import { getLoadedResourceAirs } from '~/server/http/orchestrator/loaded-resources';
import { modelsSearchIndex } from '~/server/search-index';
import {
  bustGeneratorLoadedCaches,
  getResidentVersionIds,
  setGeneratorLoaded,
} from '~/server/services/generator-loaded.service';
import { createJob } from './job';

/** Ids per statement, so the first run does not lock or look up tens of thousands of rows at once. */
const BATCH = 5000;

type Version = { id: number; modelId: number };

async function findVersions(ids: number[]) {
  const found: Version[] = [];
  for (const batch of chunk(ids, BATCH))
    found.push(
      ...(await dbWrite.$queryRaw<Version[]>`
        SELECT id, "modelId" FROM "ModelVersion" WHERE id = ANY(${batch}::int[])
      `)
    );
  return found;
}

export const syncGeneratorLoadedResources = createJob(
  'sync-generator-loaded-resources',
  // Every run downloads the whole civitai resident list, uncompressed — the orchestrator ignores
  // Accept-Encoding. Weigh that before shortening the interval.
  //
  // 15 minutes, not 5, since /api/webhooks/resource-availability began carrying the same news within
  // seconds: this is the backstop for a delivery that never arrived, not the path a user waits on.
  '*/15 * * * *',
  async () => {
    if (!(await isFlipt(FLIPT_FEATURE_FLAGS.SYNC_GENERATOR_LOADED_RESOURCES)))
      return { skipped: 'flag off' };

    const airs = await getLoadedResourceAirs({ source: 'civitai' });
    if (!airs) return { skipped: 'orchestrator restarting' };
    const listed = new Set((await getResidentVersionIds(airs)).values());

    // Nearly every listed AIR is a version's default file, so an empty list or a mostly unresolved one
    // is an orchestrator restart or an AIR format this parser misses, and clearing on it would wipe
    // almost every badge at once.
    if (!listed.size || listed.size < airs.length / 2)
      throw new Error(
        `${airs.length} loaded resources resolved to ${listed.size} model versions; refusing to clear`
      );

    // Diffed here, not in SQL: joining the list makes the planner guess `unnest` yields 10 rows and
    // probe the table once per id. This read is index-only via ModelVersion_generatorLoaded_id_modelId_idx.
    const loaded = await dbWrite.$queryRaw<Version[]>`
      SELECT id, "modelId" FROM "ModelVersion" WHERE "generatorLoaded"
    `;
    const loadedIds = new Set(loaded.map((v) => v.id));

    const toUnload = loaded.filter((v) => !listed.has(v.id));
    const toLoad = await findVersions([...listed].filter((id) => !loadedIds.has(id)));

    await setGeneratorLoaded(
      toLoad.map((v) => v.id),
      true
    );
    await setGeneratorLoaded(
      toUnload.map((v) => v.id),
      false
    );

    const flipped = [...toLoad, ...toUnload];
    // Only after the writes: a models sync draining the queue mid-write would index the old value,
    // and once written these rows match the list, so no later run queues them again. Nothing touches
    // the parent Model's updatedAt either — the index's delta scan would re-pull them every cycle.
    const modelIds = uniq(flipped.map((v) => v.modelId));
    if (modelIds.length)
      await modelsSearchIndex.queueUpdate(
        modelIds.map((id) => ({ id, action: SearchIndexUpdateQueueAction.Update }))
      );

    // Last, and best-effort. It must not come before the enqueue: these rows now match the
    // orchestrator's list, so the next run's diff is empty and a throw here would strand them
    // unindexed with no retry.
    // Chunked: `toUnload` is every resident version absent from the orchestrator's list, so a fleet
    // scale-down hands this tens of thousands of ids and the cache layer fans its SETs out unbounded.
    if (flipped.length)
      await Promise.all(
        chunk(
          flipped.map((v) => v.id),
          1000
        ).map(bustGeneratorLoadedCaches)
      ).catch((e) => {
        logToAxiom({
          name: 'sync-generator-loaded-resources',
          type: 'error',
          message: String(e),
        }).catch(() => undefined);
      });

    return {
      airs: airs.length,
      listed: listed.size,
      loaded: loaded.length,
      flippedIn: toLoad.length,
      flippedOut: toUnload.length,
      queued: modelIds.length,
    };
  }
);
