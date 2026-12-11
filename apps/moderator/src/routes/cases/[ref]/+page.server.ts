import { error, fail } from '@sveltejs/kit';
import { z } from 'zod';
import { loadCaseDetail } from '$lib/server/cases/case-detail';
import { canReviewCases, caseActionFailure, withCaseData } from '$lib/server/cases/case-routes';
import {
  loadTargetVerdicts,
  recordVerdict,
  retryVerdictLabel,
} from '$lib/server/cases/case-verdict';
import { verdictTargetViews } from '$lib/server/cases/case-verdict-view';
import { caseDataBlocked } from '$lib/server/cases/cases.service';
import { PUBLIC_REF_PATTERN } from '$lib/server/cases/public-ref';
import { dbRead, dbWrite } from '$lib/server/db';
import { holdsCsamReview } from '$lib/server/held-media';
import { parseForm } from '$lib/server/query';
import { listWithheldIds } from '$lib/server/retracted-media';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

export const load: PageServerLoad = async ({ params, locals, setHeaders }) => {
  setHeaders({ 'cache-control': 'no-store' });
  if (!PUBLIC_REF_PATTERN.test(params.ref)) error(404, 'Unknown case.');
  const pii = !!locals.grants['cases.pii'];
  const review = canReviewCases(locals.grants);
  const read = await withCaseData(async () => {
    const detail = await loadCaseDetail(params.ref, { pii, actorId: locals.user.id, via: 'page' });
    if (!detail || !review) return { detail, verdicts: null };
    return { detail, verdicts: await loadTargetVerdicts(params.ref, { pii }) };
  });
  if (read.ok && !read.value.detail) error(404, 'Unknown case.');
  const detail = read.ok ? read.value.detail : null;
  const takedown = read.ok && read.value.verdicts?.takedown ? read.value.verdicts : null;

  const verdictView =
    detail && takedown
      ? {
          claimedWork: takedown.claimedWork,
          targets: await verdictTargetViews(detail.targets, takedown, {
            mainDb: dbRead,
            withheldIds: (ids) =>
              listWithheldIds(ids, { csamReview: holdsCsamReview(locals.user) }, 'case-targets'),
          }),
        }
      : null;

  return {
    ref: params.ref,
    detail,
    verdictView,
    storeError: read.ok ? null : read.message,
  };
};

const targetId = z.coerce.number().int().positive();
// seen: the verdict event the page showed, '' for none.
const verdictSchema = z.object({
  targetId,
  seen: z.union([z.literal('').transform(() => null), z.coerce.number().int().positive()]),
  status: z.string().min(1, 'Pick a verdict.'),
  resolvedReason: z.string().default(''),
  internalNotes: z.string().max(1000).default(''),
});
const retrySchema = z.object({ targetId });

/** targetId rides on every failure, so the page shows it in that target's row. */
async function guarded(
  scope: string,
  targetId: number,
  event: RequestEvent,
  run: () => Promise<Record<string, unknown>>
) {
  if (!canReviewCases(event.locals.grants))
    return fail(403, { scope, targetId, error: 'Recording a verdict needs cases.review.' });
  if (!PUBLIC_REF_PATTERN.test(event.params.ref))
    return fail(404, { scope, targetId, error: 'Unknown case.' });
  try {
    const blocked = await caseDataBlocked();
    if (blocked) return fail(503, { scope, targetId, error: blocked });
    return { scope, targetId, ...(await run()) };
  } catch (e) {
    const failed = caseActionFailure(scope, e);
    return fail(failed.status, { ...failed.data, targetId });
  }
}

export const actions: Actions = {
  verdict: async (event) => {
    const input = parseForm(verdictSchema, await event.request.formData());
    if (typeof input === 'string') return fail(400, { scope: 'verdict', error: input });
    return guarded('verdict', input.targetId, event, () =>
      recordVerdict(
        event.params.ref,
        input.targetId,
        {
          verdict: input.status,
          reason: input.resolvedReason,
          note: input.internalNotes,
          seen: input.seen,
        },
        { actorId: event.locals.user.id, origin: event.url.origin, mainDb: dbWrite }
      )
    );
  },
  retryLabel: async (event) => {
    const input = parseForm(retrySchema, await event.request.formData());
    if (typeof input === 'string') return fail(400, { scope: 'retryLabel', error: input });
    return guarded('retryLabel', input.targetId, event, async () => ({
      label: await retryVerdictLabel(event.params.ref, input.targetId, { mainDb: dbWrite }),
    }));
  },
};
