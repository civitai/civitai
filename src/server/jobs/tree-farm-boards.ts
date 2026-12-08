import { refreshTreeFarmBoards } from '~/server/events/tree-farm/boards.service';
import { sendDueTreeFarmNotices } from '~/server/events/tree-farm/claim-notices';
import { createJob } from './job';

export const treeFarmBoardsJob = createJob('tree-farm-boards', '*/2 * * * *', async () => {
  const result = await refreshTreeFarmBoards();
  // After the boards, so a rung this run opened is notified this run. Also when the machinery is off:
  // the closing notices fall after the event, when the line may be switched off.
  if ('skipped' in result && result.skipped === 'outside window') return result;
  return { ...result, notices: await sendDueTreeFarmNotices() };
});
