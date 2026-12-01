import { refreshTreeFarmBoards } from '~/server/events/tree-farm/boards.service';
import { createJob } from './job';

export const treeFarmBoardsJob = createJob('tree-farm-boards', '*/2 * * * *', async () =>
  refreshTreeFarmBoards()
);
