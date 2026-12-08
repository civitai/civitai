import { refreshTreeFarmBoards } from '~/server/events/tree-farm/boards.service';
import { sendDueTreeFarmNotices } from '~/server/events/tree-farm/claim-notices';
import { createJob } from './job';

export const treeFarmBoardsJob = createJob('tree-farm-boards', '*/2 * * * *', async () => {
  const result = await refreshTreeFarmBoards();
  // After the boards, so a rung this run opened is notified this run. Not on a skipped run: that is
  // outside the window or with the machinery off.
  if ('skipped' in result) return result;
  return { ...result, notices: await sendDueTreeFarmNotices() };
});
