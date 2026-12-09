import { error, fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { moderatorDbStatus, storeUnavailableMessage } from '$lib/moderator-db-status';
import {
  getAbuseFindings,
  getAbuseRun,
  getAbuseVerdictSummary,
  isUserInRun,
  recordAbuseVerdict,
} from '$lib/server/abuse-detection.service';
import { isAbuseVerdict } from '$lib/abuse-verdicts';
import { canAccess } from '$lib/server/access';
import {
  REACTION_ABUSE_DETECTOR,
  getExclusionState,
  liftReactionExclusions,
} from '$lib/server/reaction-exclusion';
import type { ExclusionOutcome } from '$lib/reaction-exclusion';

/** How long after a run is reported its own exclusions may still be written. An exclusion later than
 *  that came from later evidence, and an `fp` on this run does not lift it. */
const FP_EVIDENCE_MARGIN_MS = 60 * 60 * 1000;

const ABUSE_STORE = {
  tables: 'The abuse-detection tables',
  database: 'the abuse-detection database',
  schemaFile: 'schema.sql',
};

/** Shared by the load's 404 and the action's refusal, so the two cannot drift apart. */
const parseRunId = (raw: string): number | null => {
  const runId = Number(raw);
  // `Number.isSafeInteger`, not just `!isNaN`: `Number('1e999')` is `Infinity`, which is neither NaN
  // nor a valid bigint id, and `id` is `bigserial` so an absurd value still costs a query.
  return Number.isSafeInteger(runId) && runId > 0 ? runId : null;
};

export const load: PageServerLoad = async ({ params }) => {
  const runId = parseRunId(params.runId);
  if (runId === null) throw error(404, 'No such run.');

  try {
    // A dedicated single-run read. Filtering a bounded list in memory made any run outside that
    // window 404 as "No such run" — false, and reachable long before the limit looks close.
    //
    // 🔴 `getAbuseVerdictSummary` answers `null` — it does NOT throw — on a deployment whose DDL has
    // not been applied, which is what keeps this page loading read-only in that window. It is in the
    // same `Promise.all` as the two reads the page cannot render without, so it must not be able to
    // fail them; that is a property of the service function, not of this call site.
    const [run, findings, verdicts] = await Promise.all([
      getAbuseRun(runId),
      getAbuseFindings(runId),
      getAbuseVerdictSummary(runId),
    ]);
    if (!run) throw error(404, 'No such run.');
    // Which accounts on this run are excluded now, for the "Undo exclusion" control. Only a
    // reaction-abuse run has exclusions to undo; `null` means the read failed and the page says so.
    const exclusion: Awaited<ReturnType<typeof getExclusionState>> =
      run.detector === REACTION_ABUSE_DETECTOR
        ? await getExclusionState(findings.findings.map((f) => f.userId))
        : { excluded: new Set(), unchecked: [], updatedAt: new Map() };
    const excludedUserIds: number[] | null = exclusion === null ? null : [...exclusion.excluded];
    const exclusionUncheckedIds: number[] = exclusion?.unchecked ?? [];
    return {
      run,
      findings: findings.findings,
      truncated: findings.truncated,
      verdicts,
      excludedUserIds,
      exclusionUncheckedIds,
    };
  } catch (e) {
    // A SvelteKit `error()` carries a numeric status; rethrow it rather than reporting a missing run
    // as a database outage. Anything else genuinely is one.
    if (typeof (e as { status?: number }).status === 'number') throw e;
    console.error('[abuse-detection] run load failed', e);
    // Same discrimination as the list page. A flat "could not read the tables" here sends an
    // operator hunting a database outage when the tables have simply never been created, or were
    // created by the wrong role.
    throw error(503, storeUnavailableMessage(moderatorDbStatus(e), ABUSE_STORE));
  }
};

/**
 * The board's FIRST write, and the only one.
 *
 * 🔴 IT GRANTS NOTHING NEW. Whoever can open `/abuse` can rule; the page grant is enforced in
 * `hooks.server.ts` before any handler runs, so there is no permission check to add here and adding
 * one would be a second, drifting copy of the routing authority. Widening who reaches this board is
 * a separate, deliberate decision and is NOT made by this change.
 *
 * 🔴 CSRF IS THE FRAMEWORK'S, DELIBERATELY. SvelteKit refuses a cross-origin form POST at the
 * `csrf.checkOrigin` gate in `handle`, which is ON by default and which `svelte.config.js` does not
 * disable — the same protection every other form action in this app relies on. A hand-rolled token
 * here would be a second mechanism guarding one route while the other thirty rely on the first.
 */
export const actions: Actions = {
  verdict: async ({ request, params, locals }) => {
    const runId = parseRunId(params.runId);
    if (runId === null) return fail(400, { error: 'No such run.' });

    const form = await request.formData();
    const findingId = Number(form.get('findingId'));
    const verdict = form.get('verdict');

    // 🔴 VALIDATED AGAINST THE SAME TUPLE THE TABLE'S CHECK CONSTRAINT USES. Left unchecked, a
    // hand-posted value reaches the UPDATE and Postgres refuses it — a 500 on a moderator's click,
    // for an input this route could have named precisely.
    if (!isAbuseVerdict(verdict))
      return fail(400, { error: 'A verdict must be one of tp, fp or skip.' });
    if (!Number.isSafeInteger(findingId) || findingId <= 0)
      return fail(400, { error: 'Missing finding id.' });

    // 🔴 THE ID, NOT THE USERNAME — and the comment that used to sit here claimed the opposite of
    // what the code did. It said the audit field "has to still identify someone after a rename" and
    // then stored `locals.user.username`, which is precisely the value a rename changes: the record
    // would go on naming a handle that now belongs to nobody, or to somebody else. `id` is the one
    // identifier this app cannot reassign.
    //
    // The cost is that the board renders an id rather than a name; the page labels it as one. That
    // is the right trade for a field whose entire job is to say, months later, who stands behind a
    // ruling — a name that resolves to the wrong person is worse than a number that resolves to the
    // right one. Resolving the id back to a display name at render time is a further improvement and
    // is not made here: it needs a user lookup this board does not currently do.
    const verdictBy = String(locals.user.id);

    try {
      const { updated, groupKey, userIds } = await recordAbuseVerdict({
        runId,
        findingId,
        verdict,
        verdictBy,
      });
      // Zero rows is not success. It means the finding is not on this run — a stale page, or a post
      // aimed at another run — and reporting it as recorded would leave the moderator believing a
      // row was graded that was not.
      if (updated === 0)
        return fail(404, { error: 'That finding is not part of this run — reload the page.' });

      // The verdict is saved and stays saved whatever happens below: lifting the exclusion is a
      // second write to another system, and its failure is reported, never rolled back into this.
      let exclusion: ExclusionOutcome = { state: 'none' };
      // `tp` never re-applies an exclusion (that is the detector's job), so a `tp` on an account that
      // is not excluded — e.g. one an earlier `fp` lifted — says so rather than implying it is.
      let notExcluded: number[] = [];
      if (verdict !== 'skip') {
        try {
          const run = await getAbuseRun(runId);
          if (run?.detector === REACTION_ABUSE_DETECTOR) {
            if (verdict === 'fp')
              exclusion = await liftReactionExclusions(
                userIds,
                locals.user.id,
                new Date(run.receivedAt.getTime() + FP_EVIDENCE_MARGIN_MS)
              );
            else {
              const state = await getExclusionState(userIds);
              if (state)
                notExcluded = userIds.filter(
                  (id) => !state.excluded.has(id) && !state.unchecked.includes(id)
                );
            }
          }
        } catch (e) {
          console.error('[abuse-detection] exclusion step after verdict failed', e);
          if (verdict === 'fp') exclusion = { state: 'unknown' };
        }
      }
      return {
        success: true,
        findingId,
        verdict,
        verdictBy,
        updated,
        groupKey,
        exclusion,
        notExcluded,
      };
    } catch (e) {
      console.error('[abuse-detection] verdict failed', e);
      // Refused, never swallowed — see `recordAbuseVerdict`. The message names the file to run,
      // because "the DDL is not applied here" is the overwhelmingly likely cause on a fresh deploy
      // and is otherwise indistinguishable from an outage.
      return fail(503, {
        error:
          e instanceof Error && e.message.includes('schema.sql')
            ? e.message
            : 'The verdict was NOT recorded — the database refused the write.',
      });
    }
  },

  /**
   * "Undo exclusion" on one account, from the finding card. The grant is re-checked here because
   * this action writes to the main app.
   */
  undoExclusion: async ({ request, params, locals }) => {
    if (!canAccess(locals.user, '/abuse')) return fail(403, { error: 'Not permitted.' });
    const runId = parseRunId(params.runId);
    if (runId === null) return fail(400, { error: 'No such run.' });

    const form = await request.formData();
    const userId = Number(form.get('userId'));
    if (!Number.isSafeInteger(userId) || userId <= 0)
      return fail(400, { error: 'Missing user id.' });
    // This card lifts only accounts this run reported. Any excluded account can be lifted from User
    // Lookup; from here, a foreign id is a forged or stale post.
    let member: boolean;
    try {
      member = await isUserInRun(runId, userId);
    } catch (e) {
      console.error('[abuse-detection] run membership read failed', e);
      return fail(503, { error: 'Could not check this run — nothing was changed. Try again.' });
    }
    if (!member) return fail(400, { error: 'That account is not part of this run.' });

    const exclusion = await liftReactionExclusions([userId], locals.user.id);
    if (exclusion.state === 'none')
      return fail(409, { error: 'That account is not excluded — reload the page.' });
    return { success: true, exclusion };
  },
};
