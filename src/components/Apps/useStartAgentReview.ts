import { showErrorNotification, showWarningNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

function isAlreadyRunningError(e: { message?: string; data?: { code?: string } | null }): boolean {
  // Robust to the proc preserving the service's CONFLICT code OR (belt) matching
  // the "already running" message if a wrapper ever flattens the code.
  return e?.data?.code === 'CONFLICT' || /already running/i.test(e?.message ?? '');
}

/**
 * The agent review start/re-run mutation, shared by the review panel and the approve gate. Both
 * run lists are refetched whatever the outcome. A CONFLICT (a run already in flight, or a start or
 * teardown of this request under way) is not an error: the request was dropped, and the warning
 * says so rather than a green toast that reads as "re-run done".
 */
export function useStartAgentReview(
  publishRequestId: string,
  opts: { onSuccess?: () => void; onSettled?: () => void } = {}
) {
  const utils = trpc.useUtils();
  const refetchRuns = () =>
    Promise.all([
      utils.blocks.getAgentReview.invalidate({ publishRequestId }),
      utils.blocks.listAgentReviews.invalidate({ publishRequestId }),
    ]);
  return trpc.blocks.startAgentReview.useMutation({
    onSuccess: async () => {
      opts.onSettled?.();
      opts.onSuccess?.();
      await refetchRuns();
    },
    onError: (e) => {
      opts.onSettled?.();
      void refetchRuns();
      if (isAlreadyRunningError(e)) {
        showWarningNotification({
          title: 'Not re-run',
          message: /already running/i.test(e.message)
            ? 'A review is already running for this submission, so this request was dropped. Wait for it to finish, then try again.'
            : e.message,
        });
        return;
      }
      showErrorNotification({
        title: 'Could not start agentic review',
        error: new Error(e.message),
      });
    },
  });
}
