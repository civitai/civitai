import {
  countModelFeedCacheWrite,
  type ModelFeedCacheWriteKey,
  type ModelFeedCacheWriteOutcome,
} from '~/server/prom/model-feed-cache-writers.metrics';
import { refreshPersonalLeadCandidates } from '~/server/services/model.service';
import {
  FEED_NEW_CREATOR_BOARDS,
  refreshNewCreatorBoard,
} from '~/server/services/new-creators.service';
import { createJob } from './job';

/**
 * Keeps cache entries fresh that the Go feed service reads for model.getAll and image.getInfinite
 * and never writes, which today only Node's own reads refresh:
 *
 * - `packed:caches:personal-hot-lead-candidates`: the personal Hot lead's global candidate list
 *   (read by page 1 of a flagged viewer's Hot feed, with `FEED_GO_GETALL_SERVE_PERSONAL_LEAD_PAGE1` on;
 *   later pages read only the per-viewer entry the Go service writes). The Go service hands back a page 1
 *   whose list is older than 5 minutes, so this runs every 3.
 * - `packed:caches:new-creators:new_creators` and `…-red`: the models new-creators boards (read with
 *   `FEED_GO_GETALL_SERVE_INPUT_NEW_CREATORS` on), rebuilt fresh each run.
 * - `packed:caches:new-creators:images-new` and `…-red`: the images new-creators boards (read by
 *   image.getInfinite's and the post feed's `newCreators`), rebuilt fresh each run. The Go service
 *   hands back a board older than its hour, and once image.getInfinite's Node implementation is
 *   deleted nothing else writes them.
 *
 * It runs BESIDE Node's on-demand writers and writes exactly what they write: the same functions'
 * write paths (the same key, entry shape, TTL and refresh lock), so it changes no value a reader
 * sees, only how stale an entry can get. Each key's outcome is counted
 * (`civitai_app_model_feed_cache_writes_total{key,outcome}`), because a best-effort write that the
 * cache refused, a run that found the lock held and a lock command that failed all end the run
 * without an error. A key whose read throws is
 * counted `error` and fails the run after the other keys are written.
 */
export const modelFeedCacheWritersJob = createJob(
  'model-feed-cache-writers',
  '*/3 * * * *',
  async () => {
    const outcomes: Partial<Record<ModelFeedCacheWriteKey, ModelFeedCacheWriteOutcome>> = {};
    const errors: unknown[] = [];

    try {
      outcomes['personal-hot-lead-candidates'] = await refreshPersonalLeadCandidates();
    } catch (err) {
      outcomes['personal-hot-lead-candidates'] = 'error';
      errors.push(err);
    }

    for (const boardId of FEED_NEW_CREATOR_BOARDS) {
      try {
        outcomes[`new-creators:${boardId}`] = await refreshNewCreatorBoard(boardId);
      } catch (err) {
        outcomes[`new-creators:${boardId}`] = 'error';
        errors.push(err);
      }
    }

    for (const [key, outcome] of Object.entries(outcomes))
      countModelFeedCacheWrite(key as ModelFeedCacheWriteKey, outcome);
    if (errors.length) throw errors[0];
    return outcomes;
  }
);
