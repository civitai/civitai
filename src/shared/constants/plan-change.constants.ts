/** The CONFLICT a plan change gets while another one for the same member holds the lock. */
export const PLAN_CHANGE_IN_PROGRESS_MESSAGE =
  'A plan change is already in progress. Please wait a moment and refresh.';

/** The CONFLICT a plan change gets when it was sent without the previewed amount: confirm and resend. */
export const PLAN_CHANGE_REFRESH_MESSAGE =
  'The amount due for this plan change could not be confirmed. Please refresh the page to see the current price. You have not been charged.';
