import { TREE_FARM_CLAIM_END } from '~/shared/constants/treefarm2026.constants';
import { runTreeFarmPostEvent } from '~/server/events/tree-farm/post-event.service';
import { createJob } from './job';

// Each run scans UserCosmetic by cosmeticId, which no index leads, so the cron runs hourly and stops a
// day after claims close; a later grant is rare enough for the moderator trigger.
const RUN_UNTIL = new Date(TREE_FARM_CLAIM_END.getTime() + 24 * 60 * 60 * 1000);

export const treeFarmPostEventJob = createJob('tree-farm-post-event', '7 * * * *', async () =>
  Date.now() < RUN_UNTIL.getTime() ? runTreeFarmPostEvent() : { skipped: 'done' as const }
);
