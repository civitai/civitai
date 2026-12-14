import { clientAddress } from '$lib/server/request-meta';
import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { appRoles } from '@civitai/auth';
import { APP, canAccess } from '$lib/server/access';
import { z } from 'zod';
import { MAX_REPORT_DECISIONS, ReportStatus } from '$lib/reports';
import { parseForm } from '$lib/server/query';
import { ownedQueuePaths } from '$lib/server/queue-owners';
import { safeReturnPath } from '$lib/return-path';
import { setReportStatuses } from '$lib/server/reports.service';
import {
  SWEEP_TASKS,
  acknowledgeSweep,
  type SweepTask,
} from '$lib/server/moderation-board.service';

// `null` when ownership cannot be read: the dashboard then shows Everything with no My Tasks view,
// rather than an empty "My tasks" that reads as nothing needing attention.
async function ownedQueues(userId: number): Promise<string[] | null> {
  try {
    return await ownedQueuePaths(userId);
  } catch (e) {
    console.error('[dashboard] queue ownership unavailable', e);
    return null;
  }
}

export const load: PageServerLoad = async ({ locals, url }) => {
  // `?denied=` is where the access gate sends someone. Once the grant exists the address bar still says
  // "denied", and a refresh used to keep saying it — so a page the user can now open is opened.
  const returnTo = safeReturnPath(url.searchParams.get('denied'));
  // Never back to `/` itself: that is this page, and a `?denied=` nested inside one would chain.
  const target = returnTo ? new URL(returnTo, url).pathname : '/';
  if (returnTo && target !== '/' && canAccess(locals.user, target)) redirect(303, returnTo);
  return {
    roles: appRoles(locals.user, APP),
    returnTo,
    ownedQueues: await ownedQueues(locals.user.id),
    wide: true,
  };
};

/**
 * A page of marks, applied as one gesture. `<id>:<status>` per entry, because a form posts one value
 * per field name and two id lists cannot express "this row was marked twice and the last answer wins".
 */
const decisionsSchema = z.object({
  decisions: z
    .string()
    .transform((raw) =>
      raw
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const [id, status] = part.split(':');
          return { id: Number(id), status };
        })
    )
    .refine((list) => list.length > 0, 'Nothing was marked.')
    .refine((list) => list.length <= MAX_REPORT_DECISIONS, 'Too many at once — save what you have.')
    .refine(
      (list) =>
        list.every(
          (d) =>
            Number.isInteger(d.id) &&
            d.id > 0 &&
            (d.status === ReportStatus.Actioned || d.status === ReportStatus.Unactioned)
        ),
      'Unreadable decision.'
    )
    .transform((list) => list as { id: number; status: ReportStatus }[]),
});

export const actions: Actions = {
  // The most-reported table is fetched client-side, so this action is the dashboard's only server
  // surface for it — and `/` is reachable by every moderator, so it re-checks report access itself.
  saveReports: async ({ request, locals, getClientAddress }) => {
    if (!canAccess(locals.user, '/reports')) return fail(403, { error: 'No access to reports.' });

    const input = parseForm(decisionsSchema, await request.formData());
    if (typeof input === 'string') return fail(400, { error: input });

    const result = await setReportStatuses(input.decisions, {
      userId: locals.user.id,
      ip: clientAddress(getClientAddress),
    });

    // Partial success is the ordinary case here, not an error: another moderator resolving one of
    // these while the page was open is a race. Failing the whole batch would send this moderator back
    // to re-check every report they just ruled on.
    return {
      success: true,
      changed: result.changed,
      unchanged: result.unchanged,
      skipped: result.skipped,
      failed: result.failed,
    };
  },

  /**
   * The write half of Retool's task-timer protocol: "I have worked this queue up to now." Without it
   * the mark never advances and every since-last-sweep count grows forever.
   */
  sweep: async ({ request, locals }) => {
    if (!canAccess(locals.user, '/reports')) return fail(403, { error: 'Not permitted.' });
    const author = locals.user.username;
    if (!author) return fail(400, { error: 'Your account has no username to attribute this to.' });

    const form = await request.formData();
    const task = String(form.get('task'));
    // Narrowing, not just validating: `acknowledgeSweep` takes the column's enum, so the guard has to
    // convince the compiler as well as the operator.
    if (!SWEEP_TASKS.includes(task as SweepTask)) return fail(400, { error: 'Unknown queue.' });

    await acknowledgeSweep(task as SweepTask, author);
    return { success: true, swept: task };
  },
};
