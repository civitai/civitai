import { refreshTreeFarmBoards } from '~/server/events/tree-farm/boards.service';
import { createJob } from './job';

// Holiday Tree Farm: rebuilds both leaderboards and the trees-shipped goal in Redis, and opens each
// milestone cosmetic for claiming once its threshold is crossed. Gates are in refreshTreeFarmBoards.
export const treeFarmBoardsJob = createJob('tree-farm-boards', '*/2 * * * *', async () =>
  refreshTreeFarmBoards()
);
