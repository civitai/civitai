import { error, fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { z } from 'zod';
import {
  RESOLUTION_NOTE_MAX_LENGTH,
  resolutionReasonsFor,
} from '@civitai/shared/resolution-reasons';
import type { Actions, PageServerLoad } from './$types';
import { requiresGrant } from '$lib/server/access';
import { viewingOutputs } from '$lib/server/viewing-outputs';
import { requirePermission } from '$lib/server/api-guard';
import { releaseAction, rerateAction, reviewAction } from '$lib/server/blob-action-requests';
import {
  expireGenerationDispute,
  getDisputeHistory,
  getDraftAuthor,
  getGenerationDispute,
  getLastOverturnFailure,
  getUserDisputeRecord,
  overturnGenerationDispute,
  releaseGenerationDispute,
  restoreGenerationDisputes,
  saveOverturnDraft,
  revokeGenerationDisputes,
  upholdGenerationDispute,
  type RulingResult,
} from '$lib/server/generation-disputes.service';
import { getGenerationRequest } from '$lib/server/generation-request.service';
import { requestOutputCount } from '$lib/server/user-workflows.service';
import { orchestratorSignInExpiresAt } from '$lib/server/orchestrator-sign-in-expiry';
import { asModerator, signInPath } from '$lib/server/moderator-orchestrator';
import { int4Id, parseForm } from '$lib/server/query';
import { resolutionReasonFields, checkedResolutionReason } from '$lib/server/resolution-reason';
import { refundAction } from '$lib/server/workflow-refund-request';

// The page grant is the dispute queue's, by longest prefix. The outputs are a user's generated media,
// which is its own permission, as on the request view.
export const load: PageServerLoad = async ({ params, locals, url, setHeaders }) => {
  requirePermission(locals, 'user.generations.view');
  const id = int4Id.safeParse(params.id);
  if (!id.success) error(404, 'No such dispute.');
  const dispute = await getGenerationDispute(id.data);
  if (!dispute) error(404, 'No such dispute.');
  const [request, record, overturnFailure, history, draftAuthor, signInExpiresAt] =
    await Promise.all([
      getGenerationRequest(dispute.workflowId, asModerator(locals.user.id)),
      getUserDisputeRecord(dispute.userId),
      getLastOverturnFailure(dispute),
      getDisputeHistory(dispute),
      getDraftAuthor(dispute),
      orchestratorSignInExpiresAt(locals.user.id),
    ]);
  // The originals' links are short-lived and must not outlive this page in any cache.
  setHeaders({ 'cache-control': 'no-store' });
  return {
    signInExpiresAt,
    // What a released share divides by, by the rule the overturn itself uses.
    outputCount: request.kind === 'found' ? requestOutputCount(request.workflow) : 0,
    dispute,
    request,
    record,
    overturnFailure,
    history,
    draftAuthor,
    returnTo: url.pathname,
    wide: true,
  };
};

type DisputeEvent = RequestEvent<{ id: string }>;

/** A request-view action, run on this dispute's request (those actions take the workflow id). */
const onRequest =
  <R>(handler: (event: RequestEvent<{ workflowId: string }>) => R) =>
  async (event: DisputeEvent) => {
    const id = int4Id.safeParse(event.params.id);
    const dispute = id.success ? await getGenerationDispute(id.data) : null;
    if (!dispute) return fail(404, { error: 'No such dispute.' });
    const scoped = Object.create(event) as RequestEvent<{ workflowId: string }>;
    Object.defineProperty(scoped, 'params', { value: { workflowId: dispute.workflowId } });
    return handler(scoped);
  };

/** A ruling's result as the page shows it; a lost orchestrator sign-in goes to sign in. */
function answer(event: DisputeEvent, result: RulingResult) {
  if (result.ok) return { done: result.status, warning: result.warning };
  if (result.signInRequired) redirect(303, signInPath(event.url.pathname));
  return fail(result.status, { error: result.error, scope: 'ruling' });
}

const disputeId = (event: DisputeEvent) => {
  const id = int4Id.safeParse(event.params.id);
  return id.success ? id.data : null;
};

const messageField = z
  .string()
  .trim()
  .max(1000)
  .optional()
  .transform((v) => v || null);

const upholdSchema = z.object({ ...resolutionReasonFields, message: messageField });

/** The overturn's refund choice; anything unreadable is the whole refund, the default. */
function refundChoiceOf(form: FormData) {
  const choice = String(form.get('refundChoice') ?? 'whole');
  const amount = Number(String(form.get('refundAmount') ?? '').trim());
  const noRefundReason =
    String(form.get('noRefundReason') ?? '')
      .trim()
      .slice(0, 500) || null;
  return {
    choice: (['whole', 'share', 'custom', 'none'] as const).find((c) => c === choice) ?? 'whole',
    amount: Number.isFinite(amount) ? amount : undefined,
    noRefundReason,
  };
}
const draftSchema = z.object({
  resolvedReason: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((v) => v || null),
  internalNotes: z
    .string()
    .trim()
    .max(RESOLUTION_NOTE_MAX_LENGTH)
    .optional()
    .transform((v) => v || null),
  message: messageField,
});

export const actions: Actions = {
  // The request view's writes on an output, on this dispute's request.
  release: viewingOutputs('generation.output.moderate', onRequest(releaseAction)),
  review: viewingOutputs('generation.output.moderate', onRequest(reviewAction)),
  rerate: viewingOutputs('generation.output.moderate', onRequest(rerateAction)),
  refund: viewingOutputs('generation.refund', onRequest(refundAction)),

  // Overturn moves Buzz, so it needs the refund permission as well as the ruling one.
  overturn: viewingOutputs(
    'generation.dispute.resolve',
    requiresGrant('generation.refund', async (event: DisputeEvent) => {
      const id = disputeId(event);
      if (!id) return fail(404, { error: 'No such dispute.', scope: 'ruling' });
      const form = await event.request.formData();
      const input = parseForm(upholdSchema, form);
      if (typeof input === 'string') return fail(400, { error: input, scope: 'ruling' });
      const reason = checkedResolutionReason('generationDispute', 'Overturned', input);
      if (typeof reason === 'string')
        return fail(400, { error: reason, scope: 'ruling', field: 'reason' });
      const levels: Record<string, string> = {};
      for (const [key, value] of form)
        if (key.startsWith('level:') && typeof value === 'string') levels[key.slice(6)] = value;
      return answer(
        event,
        await overturnGenerationDispute({
          disputeId: id,
          moderatorId: event.locals.user.id,
          levels,
          reason: reason.resolvedReason,
          message: input.message,
          internalNote: reason.internalNotes ?? null,
          mayRefundLarge: !!event.locals.grants['generation.refund.large'],
          refund: refundChoiceOf(form),
        })
      );
    })
  ),

  uphold: requiresGrant('generation.dispute.resolve', async (event: DisputeEvent) => {
    const id = disputeId(event);
    if (!id) return fail(404, { error: 'No such dispute.', scope: 'ruling' });
    const input = parseForm(upholdSchema, await event.request.formData());
    if (typeof input === 'string') return fail(400, { error: input, scope: 'ruling' });
    const reason = checkedResolutionReason('generationDispute', 'Upheld', input);
    if (typeof reason === 'string')
      return fail(400, { error: reason, scope: 'ruling', field: 'reason' });
    return answer(
      event,
      await upholdGenerationDispute({
        disputeId: id,
        moderatorId: event.locals.user.id,
        reason: reason.resolvedReason,
        message: input.message,
        internalNote: reason.internalNotes ?? null,
      })
    );
  }),

  // The overturn form's own fields, kept without starting it; no field is required.
  saveOverturnDraft: requiresGrant('generation.dispute.resolve', async (event: DisputeEvent) => {
    const id = disputeId(event);
    if (!id) return fail(404, { error: 'No such dispute.', scope: 'ruling' });
    const form = await event.request.formData();
    const input = parseForm(draftSchema, form);
    if (typeof input === 'string') return fail(400, { error: input, scope: 'ruling' });
    const levels: Record<string, string> = {};
    for (const [key, value] of form)
      if (key.startsWith('level:') && typeof value === 'string') levels[key.slice(6)] = value;
    const result = await saveOverturnDraft({
      disputeId: id,
      moderatorId: event.locals.user.id,
      levels,
      // Only an overturn's own reason is kept; anything else is dropped, not refused.
      reason:
        input.resolvedReason &&
        resolutionReasonsFor('generationDispute', 'Overturned').some(
          (r) => r.value === input.resolvedReason
        )
          ? input.resolvedReason
          : null,
      message: input.message,
      internalNote: input.internalNotes,
      refund: refundChoiceOf(form),
    });
    return result.ok
      ? { done: 'draft' }
      : fail(result.status, { error: result.error, scope: 'ruling' });
  }),

  releaseClaim: requiresGrant('generation.dispute.resolve', async (event: DisputeEvent) => {
    const id = disputeId(event);
    if (!id) return fail(404, { error: 'No such dispute.', scope: 'ruling' });
    return answer(event, await releaseGenerationDispute(id, event.locals.user.id));
  }),

  expire: requiresGrant('generation.dispute.resolve', async (event: DisputeEvent) => {
    const id = disputeId(event);
    if (!id) return fail(404, { error: 'No such dispute.', scope: 'ruling' });
    return answer(
      event,
      await expireGenerationDispute({ disputeId: id, moderatorId: event.locals.user.id })
    );
  }),

  revoke: requiresGrant('generation.dispute.revoke', async (event: DisputeEvent) => {
    const id = disputeId(event);
    const dispute = id ? await getGenerationDispute(id) : null;
    if (!dispute) return fail(404, { error: 'No such dispute.', scope: 'revoke' });
    const reason = String((await event.request.formData()).get('reason') ?? '').trim();
    if (!reason || reason.length > RESOLUTION_NOTE_MAX_LENGTH)
      return fail(400, { error: 'Give a reason (internal).', scope: 'revoke', field: 'reason' });
    const result = await revokeGenerationDisputes({
      userId: dispute.userId,
      moderatorId: event.locals.user.id,
      reason,
    });
    return result.ok
      ? { done: 'revoked' }
      : fail(result.status, { error: result.error, scope: 'revoke' });
  }),

  restore: requiresGrant('generation.dispute.revoke', async (event: DisputeEvent) => {
    const id = disputeId(event);
    const dispute = id ? await getGenerationDispute(id) : null;
    if (!dispute) return fail(404, { error: 'No such dispute.', scope: 'revoke' });
    const result = await restoreGenerationDisputes({
      userId: dispute.userId,
      moderatorId: event.locals.user.id,
    });
    return result.ok
      ? { done: 'restored' }
      : fail(result.status, { error: result.error, scope: 'revoke' });
  }),
};
