import { refreshTreeFarmBoards } from '~/server/events/tree-farm/boards.service';
import { sendDueTreeFarmNotices } from '~/server/events/tree-farm/claim-notices';
import { refreshTreesPerHour } from '~/server/events/tree-farm/trees-per-hour';
import { logToAxiom, safeError } from '~/server/logging/client';
import { createJob } from './job';

export const treeFarmBoardsJob = createJob('tree-farm-boards', '*/2 * * * *', async () => {
  const result = await refreshTreeFarmBoards();
  if (!('skipped' in result))
    await refreshTreesPerHour().catch((e) =>
      logToAxiom({ type: 'error', name: 'tree-farm-per-hour-refresh', error: safeError(e) })
    );
  // After the boards, so a rung this run opened is notified this run. Also when the machinery is off:
  // the closing notices fall after the event, when the line may be switched off.
  if ('skipped' in result && result.skipped === 'outside window') return result;
  return { ...result, notices: await sendDueTreeFarmNotices() };
});
