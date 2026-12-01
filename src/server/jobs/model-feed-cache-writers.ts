import { refreshPersonalLeadCandidates } from '~/server/services/model.service';
import { refreshModelNewCreatorBoards } from '~/server/services/new-creators.service';
import { createJob } from './job';

/**
 * The cache entries model.getAll's Node implementation rebuilt as a side effect of serving, which the
 * Go feed service reads and never writes. That implementation is deleted (the procedure forwards to
 * the Go service), so without this job nothing would write them, and the Go service, which hands a
 * missing or stale entry back, would answer those requests with its hand-back-off 503 for good:
 *
 * - `packed:caches:personal-hot-lead-candidates`: the global candidate list of the personal Hot lead
 *   (apps/feed-go DESIGN.md §15.2.3). The Go service hands back a page whose list is older than
 *   5 minutes, so this runs every 3.
 * - `packed:caches:new-creators:new_creators` and `…:new_creators-red`: the models boards that
 *   model.getAll's `newCreators` reads (§15.2.8). Rewritten fresh each run, so the hour-long entry
 *   never expires between runs.
 *
 * Each writer is independent: one failing does not skip the other, and the run then fails, so the
 * job's own failure metric shows it.
 */
export const modelFeedCacheWritersJob = createJob(
  'model-feed-cache-writers',
  '*/3 * * * *',
  async () => {
    const [candidates, boards] = await Promise.allSettled([
      refreshPersonalLeadCandidates(),
      refreshModelNewCreatorBoards(),
    ]);
    if (candidates.status === 'rejected') throw candidates.reason;
    if (boards.status === 'rejected') throw boards.reason;
    return { candidates: candidates.value, boards: boards.value };
  }
);
