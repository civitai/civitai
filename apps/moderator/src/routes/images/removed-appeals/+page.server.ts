import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { openLinkedAppeal } from '$lib/server/appeal-link.service';
import { appealLinkId } from '$lib/server/query';
import {
  getRemovedAppeals,
  parseRemovedAppealRuling,
  resolveRemovedAppeal,
} from '$lib/server/removed-appeals.service';
import { holdsCsamReview } from '$lib/server/held-media';
import { restrictedImageAccess } from '$lib/server/retracted-media';
import { REMOVED_APPEALS_PATH } from '$lib/tickets/appeals';

const LIMIT = 100;

export const load: PageServerLoad = async ({ locals, url }) => {
  const read = (appealId?: number) =>
    getRemovedAppeals({
      limit: LIMIT,
      appealId,
      withheld: async (ids) =>
        (await restrictedImageAccess(ids, { csamReview: holdsCsamReview(locals.user) })).kept,
    });
  const linked = appealLinkId(url);
  if (linked) {
    const { row, notice } = await openLinkedAppeal(
      linked,
      REMOVED_APPEALS_PATH,
      locals.user,
      async () => (await read(linked)).items[0]
    );
    return {
      items: row ? [row] : [],
      hasMore: false,
      limit: LIMIT,
      singleAppeal: linked,
      appealNotice: notice,
    };
  }
  return { ...(await read()), limit: LIMIT, singleAppeal: null, appealNotice: null };
};

const ALREADY_DECIDED = 'Another moderator already resolved this appeal. Reload.';

const appealIdOf = (form: FormData) => {
  const appealId = Number(form.get('appealId'));
  return appealId > 0 ? appealId : null;
};

export const actions: Actions = {
  resolve: async ({ request, locals }) => {
    const form = await request.formData();
    const appealId = appealIdOf(form);
    if (!appealId) return fail(400, { error: 'Missing appeal id.' });
    const ruling = parseRemovedAppealRuling(form);
    if (typeof ruling === 'string') return fail(400, { error: ruling, appealId });

    const closed = await resolveRemovedAppeal({
      appealId,
      decision: ruling.status,
      resolvedMessage: ruling.resolvedMessage,
      resolvedReason: ruling.resolvedReason,
      internalNotes: ruling.internalNotes,
      moderatorId: locals.user.id,
    });
    if (!closed) return fail(409, { error: ALREADY_DECIDED, appealId });
    return { success: true, appealId, refundFailed: closed.refundFailed };
  },

  ownerDeleted: async ({ request, locals }) => {
    const form = await request.formData();
    const appealId = appealIdOf(form);
    if (!appealId) return fail(400, { error: 'Missing appeal id.' });

    const closed = await resolveRemovedAppeal({
      appealId,
      decision: 'OwnerDeleted',
      moderatorId: locals.user.id,
    });
    if (!closed) return fail(409, { error: ALREADY_DECIDED, appealId });
    return { success: true, appealId, refundFailed: closed.refundFailed };
  },
};
