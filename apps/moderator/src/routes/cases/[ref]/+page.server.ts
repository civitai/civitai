import { error, fail } from '@sveltejs/kit';
import { z } from 'zod';
import { loadCaseDetail } from '$lib/server/cases/case-detail';
import { linkCase, unlinkCase } from '$lib/server/cases/case-link';
import { caseActionFailure, withCaseData } from '$lib/server/cases/case-routes';
import {
  loadTargetVerdicts,
  recordVerdict,
  retryVerdictLabel,
} from '$lib/server/cases/case-verdict';
import { clearValidity, recordValidity, reviewLateInfo } from '$lib/server/cases/case-decide';
import { verdictTargetViews } from '$lib/server/cases/case-verdict-view';
import { peekPendingTargets, readTargetLive } from '$lib/server/cases/case-target-live';
import { clearTargetRemoval, recordTargetRemoval } from '$lib/server/cases/case-target-removal';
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
  const intake = !!locals.grants['cases.act'];
  const read = await withCaseData(async () => {
    const detail = await loadCaseDetail(params.ref, { pii, actorId: locals.user.id, via: 'page' });
    if (!detail || !intake) return { detail, verdicts: null, removalLive: null };
    const verdicts = await loadTargetVerdicts(params.ref, { pii });
    return {
      detail,
      verdicts,
      removalLive: verdicts.removals
        ? await peekPendingTargets(params.ref).catch(() => null)
        : null,
    };
  });
  if (read.ok && !read.value.detail) error(404, 'Unknown case.');
  const detail = read.ok ? read.value.detail : null;
  const takedown = read.ok && read.value.verdicts?.removals ? read.value.verdicts : null;

  const takedownView =
    detail && takedown
      ? {
          copyVerdicts: takedown.copyVerdicts,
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
    takedownView,
    removalLive: read.ok ? read.value.removalLive : null,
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
const removalSchema = z.object({
  targetId,
  seen: z.string().min(1).max(32),
  actedAt: z.string().min(1, 'Enter the removal time.').max(64),
  note: z.string().max(1000).default(''),
  beforeValidReason: z.string().max(1000).default(''),
});
const clearRemovalSchema = z.object({ targetId, reason: z.string().max(1000).default('') });
const validitySchema = z.object({
  validAt: z.string().min(1, 'Enter the ruling time.').max(64),
  note: z.string().max(1000).default(''),
});
const reviewLateInfoSchema = z.object({ seen: z.coerce.number().int().positive() });
const linkSchema = z.object({
  otherRef: z
    .string()
    .trim()
    .toUpperCase()
    .regex(PUBLIC_REF_PATTERN, 'Enter a case reference like TD-26-XXXXXX.'),
});
const clearValiditySchema = z.object({ reason: z.string().max(1000).default('') });

async function guarded(
  scope: string,
  targetId: number | null,
  event: RequestEvent,
  run: () => Promise<Record<string, unknown>>,
  denied = 'Recording a verdict needs cases.act.'
) {
  const at = targetId == null ? {} : { targetId };
  if (!event.locals.grants['cases.act']) return fail(403, { scope, ...at, error: denied });
  if (!PUBLIC_REF_PATTERN.test(event.params.ref))
    return fail(404, { scope, ...at, error: 'Unknown case.' });
  try {
    const blocked = await caseDataBlocked();
    if (blocked) return fail(503, { scope, ...at, error: blocked });
    return { scope, ...at, ...(await run()) };
  } catch (e) {
    const failed = caseActionFailure(scope, e);
    return fail(failed.status, { ...failed.data, ...at });
  }
}

const LINK_DENIED = 'Linking cases needs cases.act.';

export const actions: Actions = {
  linkCase: async (event) => {
    const input = parseForm(linkSchema, await event.request.formData());
    if (typeof input === 'string') return fail(400, { scope: 'linkCase', error: input });
    return guarded(
      'linkCase',
      null,
      event,
      async () => {
        await linkCase(event.params.ref, input.otherRef, { actorId: event.locals.user.id });
        return {};
      },
      LINK_DENIED
    );
  },
  unlinkCase: async (event) => {
    const input = parseForm(linkSchema, await event.request.formData());
    if (typeof input === 'string') return fail(400, { scope: 'unlinkCase', error: input });
    return guarded(
      'unlinkCase',
      null,
      event,
      async () => {
        await unlinkCase(event.params.ref, input.otherRef, { actorId: event.locals.user.id });
        return {};
      },
      LINK_DENIED
    );
  },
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
  recordRemoval: async (event) => {
    const input = parseForm(removalSchema, await event.request.formData());
    if (typeof input === 'string') return fail(400, { scope: 'recordRemoval', error: input });
    return guarded(
      'recordRemoval',
      input.targetId,
      event,
      () =>
        recordTargetRemoval(event.params.ref, input.targetId, input, {
          actorId: event.locals.user.id,
          readLive: readTargetLive,
        }),
      'Recording a removal needs cases.act.'
    );
  },
  clearRemoval: async (event) => {
    const input = parseForm(clearRemovalSchema, await event.request.formData());
    if (typeof input === 'string') return fail(400, { scope: 'clearRemoval', error: input });
    return guarded(
      'clearRemoval',
      input.targetId,
      event,
      () =>
        clearTargetRemoval(event.params.ref, input.targetId, input, {
          actorId: event.locals.user.id,
        }),
      'Clearing a removal needs cases.act.'
    );
  },
  reviewLateInfo: async (event) => {
    const input = parseForm(reviewLateInfoSchema, await event.request.formData());
    if (typeof input === 'string') return fail(400, { scope: 'reviewLateInfo', error: input });
    if (!event.locals.grants['cases.pii'])
      return fail(403, {
        scope: 'reviewLateInfo',
        error: 'Reading what was sent needs cases.pii, so marking it reviewed does too.',
      });
    return guarded(
      'reviewLateInfo',
      null,
      event,
      async () => {
        await reviewLateInfo(event.params.ref, input, { actorId: event.locals.user.id });
        return {};
      },
      'Marking new information reviewed needs cases.act.'
    );
  },
  recordValidity: async (event) => {
    const input = parseForm(validitySchema, await event.request.formData());
    if (typeof input === 'string') return fail(400, { scope: 'recordValidity', error: input });
    return guarded(
      'recordValidity',
      null,
      event,
      () => recordValidity(event.params.ref, input, { actorId: event.locals.user.id }),
      'Recording Valid needs cases.act.'
    );
  },
  clearValidity: async (event) => {
    const input = parseForm(clearValiditySchema, await event.request.formData());
    if (typeof input === 'string') return fail(400, { scope: 'clearValidity', error: input });
    return guarded(
      'clearValidity',
      null,
      event,
      () => clearValidity(event.params.ref, input, { actorId: event.locals.user.id }),
      'Clearing Valid needs cases.act.'
    );
  },
};
