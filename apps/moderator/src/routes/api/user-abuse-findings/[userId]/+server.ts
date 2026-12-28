import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireUserIdParam } from '$lib/server/api-guard';
import { getAbuseFindingsForUser } from '$lib/server/abuse-detection.service';
import { getExclusionState } from '$lib/server/reaction-exclusion';
import { moderatorDbStatus, storeUnavailableMessage } from '$lib/moderator-db-status';

const ABUSE_STORE = {
  tables: 'The abuse-detection tables',
  database: 'the abuse-detection database',
  schemaFile: 'schema.sql',
};

// Everything the automated detectors have said about ONE account, for the Moderation Activity
// section of User Lookup.
//
// 🔴 WHY THIS EXISTS. `/abuse` already links each finding's user id here, and until now the
// destination said nothing about abuse detection at all — a moderator followed the link from the
// evidence to a page with ~20 panels, none of which mentioned why the account had been flagged.
// The round trip was broken at the far end, not at the link.
//
// Fetched client-side like the mod-activity and security-signal panels: one indexed query
// (`abuse_detection_finding_user_idx` on `(user_id, created_at DESC)`), cheap on its own but not
// worth adding to the identity render path, which every section pays for.
//
// 🔴 NOT filtered on `actioned`, deliberately — the service function says so and it is the whole
// point of the panel. "We looked at this account twice and did nothing" is a real answer to "why
// is this creator complaining", and it is the most common one. Filtering to actioned findings
// would turn a record of restraint into a record of enforcement.
// 🔴 GRANTED ON `/abuse`, NOT ON THE PAGE THIS RENDERS IN. The panel lives inside User Lookup, so
// gating it on `/retool/user-lookup` is the obvious choice and it is WRONG: measured against the
// live grants, User Lookup is held by {senior, community-manager, staff, payroll} while `/abuse` is
// held by {senior, community-manager} only. The narrower set is deliberate — that page shows
// per-account evidence that feeds ban decisions — so gating on the container would have handed
// exactly that evidence to two roles it was withheld from, through a side door, with no page of
// their own ever showing it.
//
// ⚠️ `requireIdParam` takes an ARRAY, but it is `.some()` — passing both paths would be OR, i.e.
// WIDER. The data's own page is the only correct gate.
export const GET: RequestHandler = async ({ params, locals }) => {
  const userId = requireUserIdParam(locals, params, '/abuse');
  try {
    const [found, excluded] = await Promise.all([
      getAbuseFindingsForUser(userId),
      getExclusionState([userId]),
    ]);
    // `null` = it could not be checked: the panel shows no undo control and says it cannot tell.
    return json({
      ...found,
      excluded:
        excluded === null || excluded.unchecked.length ? null : excluded.excluded.has(userId),
    });
  } catch (e) {
    // 🔴 THE SAME DISCRIMINATION THE /abuse PAGES DO — but NOT the same delivery, and the
    // difference matters to whoever reads this next. Those pages render the discriminated copy as
    // visible page text; this panel's {:catch} takes no error binding and shows one fixed string
    // for all four states. What actually lands here is the 503 STATUS and the console.error line —
    // enough for an operator reading logs, not for a moderator reading the screen. Surfacing the
    // message in the panel is a further change, deliberately not made here.
    //
    // The reason for discriminating at all is unchanged: a flat 500 sends
    // an operator hunting a database outage when the tables have simply never been created, or were
    // created by the WRONG ROLE — two states that are likely, distinct, and otherwise
    // indistinguishable from a real outage. Without this, an environment missing schema.sql answers
    // 500 on EVERY visit to this section for EVERY account, and logs it as an unhandled error.
    console.error('[abuse-detection] per-user findings load failed', e);
    throw error(503, storeUnavailableMessage(moderatorDbStatus(e), ABUSE_STORE));
  }
};
