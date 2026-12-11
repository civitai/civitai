import type { ReportListingFromFrameInput } from '~/server/schema/blocks/offsite-moderation.schema';
import { isAppBlocksChromeReportEnabled } from '~/server/services/app-blocks-flag';
import { resolveAppTargetListing } from '~/server/services/blocks/app-feedback.service';
import {
  OffsiteModerationError,
  REPORT_UNAVAILABLE_MESSAGE,
  type ReportListingResult,
  reportListing,
} from '~/server/services/blocks/offsite-moderation.service';
import { composeFrameReportDetails } from '~/shared/utils/app-report-route';
import type { SessionUser } from '~/types/session';

/**
 * A report filed from a running app's chrome. It lands as an ordinary `AppListingReport` row on
 * the app's seat listing, so it reaches the moderators' off-site reports queue with no new kind.
 *
 * - Behind `app-blocks-chrome-report` (fail-closed), so the hidden button is not the only brake.
 * - The listing comes from the access-checked target core shared with app feedback
 *   (`resolveAppTargetListing`: shadow→seat, store scope). Feedback's muted and blocked refusals
 *   are not applied: a report goes to moderators, not to the developer.
 * - Every refusal here, the flag included, is the report path's one generic NOT_REPORTABLE, so a
 *   caller learns nothing about a listing their scope hides. The approved-status gate, the one
 *   open report per reporter, and the procedure's rate limit are `reportListing`'s, unchanged.
 * - `appRoute` arrives already validated by the schema; it becomes the final `App route: /…`
 *   line of `details`, after any line of the reporter's own that starts `App route:` is removed.
 */
export async function reportListingFromFrame({
  user,
  input,
}: {
  user: SessionUser;
  input: ReportListingFromFrameInput;
}): Promise<ReportListingResult> {
  const notReportable = (reason: string) =>
    new OffsiteModerationError('NOT_REPORTABLE', REPORT_UNAVAILABLE_MESSAGE, {
      cause: { reason },
    });

  if (!(await isAppBlocksChromeReportEnabled({ user }))) throw notReportable('flag_off');
  const resolved = await resolveAppTargetListing(user, input.target);
  if (!resolved.ok) throw notReportable(resolved.reason);

  return reportListing({
    input: {
      appListingId: resolved.listing.seatListingId,
      reason: input.reason,
      details: composeFrameReportDetails(input.details, input.appRoute),
    },
    userId: user.id,
  });
}
