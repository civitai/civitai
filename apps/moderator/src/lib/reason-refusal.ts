import type { ActionResult } from '@sveltejs/kit';

/** The refusal message when the server refused a form's reason (`field: 'reason'`), else null. */
export const reasonRefusal = (result: ActionResult): string | null =>
  result.type === 'failure' &&
  result.data?.field === 'reason' &&
  typeof result.data.error === 'string'
    ? result.data.error
    : null;
