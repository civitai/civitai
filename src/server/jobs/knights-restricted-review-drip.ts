import { kyselyWrite } from '~/server/db/kyselyDb';
import { runRestrictedReviewDrip } from '~/server/services/knights/restricted-review';
import { readKnightsSourcesConfig } from '~/server/services/knights/sources';
import { createJob } from './job';

/**
 * Drains the Knights restricted-review backlog an hourly slice at a time (`restrictedReviewDrip` on the sources switch),
 * so the backlog trickles in instead of flooding players' queues. New restricted images arrive on their own; this only
 * reaches the ones restricted before restricted review existed.
 */
export const knightsRestrictedReviewDrip = createJob(
  'knights-restricted-review-drip',
  '30 * * * *',
  // primary: the open count decides how many to add, and the candidates must see items queued a moment ago.
  async () =>
    runRestrictedReviewDrip(kyselyWrite, {
      config: await readKnightsSourcesConfig(),
      now: new Date(),
    })
);
