import { BlocklistType } from '~/server/common/enums';
import {
  countProfanityBlocklistCacheWrite,
  PROFANITY_BLOCKLIST_CACHE_WRITE_KEYS,
  type ProfanityBlocklistCacheWriteOutcome,
} from '~/server/prom/profanity-blocklist-cache-writer.metrics';
import { refreshBlocklistCache } from '~/server/services/blocklist.service';
import { createJob } from './job';

/**
 * Keeps the two profanity blocklist rows' cache keys present for the Go feed service, which reads
 * them for site search (`system:blocklist:ProfanityWord`, `system:blocklist:ProfanityBenignWord`) and
 * never writes them. On a miss it hands the search back to Node, whose profanity check refills the
 * key; this job is what keeps the keys filled once that Node path is gone.
 *
 * It runs BESIDE Node's on-demand populate and writes exactly what it writes (`refreshBlocklistCache`:
 * the same row read, key, JSON value and 5-minute expiry, and, like the populate, no lock), so it
 * changes no value a reader sees, only whether the key is there. Every minute: a key it wrote lives
 * 5 minutes, so it lapses only after four runs in a row fail to write it.
 *
 * Each key's outcome is counted (`civitai_app_profanity_blocklist_cache_writes_total{key,outcome}`),
 * because a write the cache refused ends the run without an error. A key whose read throws is counted
 * `error` and fails the run after the other key is written.
 */
export const profanityBlocklistCacheWriterJob = createJob(
  'profanity-blocklist-cache-writer',
  '* * * * *',
  async () => {
    const outcomes: Partial<
      Record<
        (typeof PROFANITY_BLOCKLIST_CACHE_WRITE_KEYS)[number],
        ProfanityBlocklistCacheWriteOutcome
      >
    > = {};
    const errors: unknown[] = [];

    for (const key of PROFANITY_BLOCKLIST_CACHE_WRITE_KEYS) {
      let outcome: ProfanityBlocklistCacheWriteOutcome;
      try {
        outcome = await refreshBlocklistCache(BlocklistType[key]);
      } catch (err) {
        outcome = 'error';
        errors.push(err);
      }
      outcomes[key] = outcome;
      countProfanityBlocklistCacheWrite(key, outcome);
    }

    if (errors.length) throw errors[0];
    return outcomes;
  }
);
