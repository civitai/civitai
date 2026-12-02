import { toJson } from '~/utils/json-helpers';
import { clickhouse } from '../clickhouse/client';
import { REDIS_SYS_KEYS, sysRedis } from '../redis/client';
import { createJob } from './job';

// API-engine versions (OpenAI, Imagen, Flux Kontext/2, Gemini, Qwen, Seedream, Grok, ZImage,
// Flux.2 Klein) never go on the unstable list: it describes hosted resources.
const apiEngineVersionIds = new Set([
  2880272, 3311434, 3311436, 1889632, 1945998, 1892509, 1892523, 2439067, 2439442, 2439047, 2547175,
  2612557, 2612552, 2612554, 2612548, 2154472, 2436219, 2110043, 2552908, 2133258, 2558804, 2208174,
  2208278, 2470991, 2720141, 2738377, 3225510, 2442439, 2635223,
]);

export const resourceGenerationAvailability = createJob(
  'resource-gen-availability',
  '*/10 * * * *',
  async () => {
    if (!clickhouse) return;

    try {
      const affectedResources = (
        await clickhouse.$query<{ modelVersionId: number }>`
        SELECT modelVersionId
        FROM (
          SELECT
            modelVersionId,
            COUNT() AS requested,
            SUM(failed) AS failed
          FROM (
            SELECT
              arrayJoin(resourcesUsed) as modelVersionId,
              1 AS failed
            FROM orchestration.failedTextToImageJobs
            WHERE createdAt > current_date() - interval '4 hours'

            UNION ALL

            SELECT
              arrayJoin(resourcesUsed) as modelVersionId,
              0 AS failed
            FROM orchestration.jobs
            WHERE createdAt > current_date() - interval '4 hours'
          )
          GROUP BY modelVersionId
        ) s
        WHERE failed > CAST(requested AS FLOAT) / 2
        AND requested > 10;
      `
      )
        .map(({ modelVersionId }) => modelVersionId)
        .filter((id) => !apiEngineVersionIds.has(id));

      // Store new data
      await sysRedis.hSet(
        REDIS_SYS_KEYS.SYSTEM.FEATURES,
        'generation:unstable-resources',
        toJson(affectedResources)
      );
    } catch (error) {
      throw error;
    }
  }
);
