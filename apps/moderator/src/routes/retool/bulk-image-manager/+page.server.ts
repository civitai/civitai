import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import type { Actions, PageServerLoad } from './$types';
import { denied } from '$lib/server/access';
import { holdsCsamReview } from '$lib/server/held-media';
import { dbWrite } from '$lib/server/db';
import { withheldAccountRefusal, withheldRefusal } from '$lib/server/retracted-media';
import { secondReviewBulkRefusal } from '$lib/server/second-review';
import type { PermissionId } from '$lib/permissions';
import { parseForm, parseIdList, parseQuery, checkboxField } from '$lib/server/query';
import { BULK_SOURCES, REMOVED_FILTERS } from './sources';
import { DEFAULT_LIMIT, MAX_LIMIT, MAX_OFFSET } from './limits';
import { VIOLATION_TYPES } from '$lib/violations';
import { MAX_INT4, usersByIds } from '$lib/server/users.service';
import { resolveUserId, resolveUsername } from '$lib/server/user-lookup.service';
import {
  removeAllImagesForUser,
  restoreImages,
  setImageFlag,
} from '$lib/server/user-actions.service';
import { sendModNotification } from '$lib/server/moderation-memory.service';
import {
  countImagesForUser,
  capturesSkippedNote,
  reviewImagesSkippedNote,
  getBatchOwners,
  getImagesByIds,
  getImagesForCollection,
  getImagesForModel,
  getImagesForModelVersion,
  getImagesForPost,
  getImagesForUser,
  countBlockedImages,
  removeImagesWithFollowUps,
  type BulkBatch,
  withholdBatchMedia,
} from '$lib/server/bulk-image.service';
import { imageFlagValueSchema, splitImageFlagValue } from '$lib/image-flags';
import { HELD_FOLLOW_UPS_NOTE, heldRemovalMessage } from '$lib/server/removal-hold';

// `source` + `q` in the URL so a moderator can hand a colleague the exact batch they are looking at.
// `limit` and `offset` ride along for the same reason — a page of a 40k-image account is as much a
// thing to hand over as the account itself.
//
// Offset paging rather than a keyset cursor because the window has to be addressable in both
// directions and by number: a moderator working an account in 1000-image passes needs to say which
// pass they are on, and the post source orders by the author's own `index` rather than by id.
const querySchema = z.object({
  source: z.enum(BULK_SOURCES).catch('post'),
  q: z.string().trim().catch(''),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).catch(DEFAULT_LIMIT),
  offset: z.coerce.number().int().min(0).max(MAX_OFFSET).catch(0),
  removed: z.enum(REMOVED_FILTERS).optional().catch(undefined),
});

export const load: PageServerLoad = async ({ url, locals }) => {
  const { source, q, limit, offset, removed } = parseQuery(url, querySchema);
  const window = { limit, offset, removed };
  // Reaching the page is an investigation permission; removing content is not.
  const canAct = !!locals.grants['image.moderate'];
  const canStrike = !!locals.grants['user.strike'];

  // Every branch below returns these, including `wide` — this page is one image grid whatever the
  // source resolved to, and a sixth early return that forgot it would render the grid capped.
  const shell = {
    source,
    q,
    limit,
    offset,
    removed: removed ?? null,
    canAct,
    canStrike,
    wide: true,
  };

  if (!q)
    return {
      ...shell,
      batch: null,
      notFound: false,
      owners: [],
      subjectUserId: null,
      subjectImageTotal: null,
    };

  // The id-list source is the one that isn't a single id — Retool took it as newlines, and a pasted
  // column from a spreadsheet arrives that way, so both separators are accepted.
  if (source === 'imageIds') {
    const ids = parseIdList(q.replace(/[\s\n]+/g, ','));
    const batch = await withholdBatchMedia(await getImagesByIds(ids, window), {
      csamReview: holdsCsamReview(locals.user),
    });
    const ownerIds = [...new Set(batch.items.map((i) => i.userId))];
    const owners = [...(await usersByIds(ownerIds))].map(([id, u]) => ({ id, ...u }));
    return {
      ...shell,
      batch,
      notFound: batch.items.length === 0 && offset === 0 && !removed,
      owners,
      subjectUserId: null,
      subjectImageTotal: null,
    };
  }

  const byUser = source === 'user' || source === 'userRemoved';
  // Bound BEFORE resolving: `resolveUserId` compares an all-digit term against an int4 column, so one
  // fat-fingered extra digit errored out of `load` and rendered a 500 instead of "no images found".
  if (/^\d+$/.test(q) && Number(q) > MAX_INT4)
    return {
      ...shell,
      batch: null,
      notFound: true,
      owners: [],
      subjectUserId: null,
      subjectImageTotal: null,
    };

  const id = byUser ? await resolveUserId(q) : /^\d+$/.test(q) ? Number(q) : null;
  if (!id || id > MAX_INT4)
    return {
      ...shell,
      batch: null,
      notFound: true,
      owners: [],
      subjectUserId: null,
      subjectImageTotal: null,
    };

  const read: BulkBatch =
    source === 'post'
      ? await getImagesForPost(id, window)
      : source === 'model'
      ? await getImagesForModel(id, window)
      : source === 'modelVersion'
      ? await getImagesForModelVersion(id, window)
      : source === 'collection'
      ? await getImagesForCollection(id, window)
      : await getImagesForUser(id, window, source === 'userRemoved');
  const batch = await withholdBatchMedia(read, {
    csamReview: holdsCsamReview(locals.user),
  });

  // Whose content this batch actually is. A model's images belong to whoever posted them, which is
  // often not the model's owner — so a removal here can touch accounts the moderator did not look up.
  const ownerIds = [...new Set(batch.items.map((i) => i.userId))];
  const owners = [...(await usersByIds(ownerIds))].map(([id, u]) => ({ id, ...u }));

  const subjectUserId = byUser ? id : null;
  const subjectImageTotal = subjectUserId === null ? null : await countImagesForUser(subjectUserId);

  // The RESOLVED account, not the term that was typed: the removal is scoped by id, and `q` may be a
  // username, a display name or a stale id.
  return {
    ...shell,
    batch,
    notFound: batch.items.length === 0 && offset === 0 && !removed,
    owners,
    subjectUserId,
    subjectImageTotal,
  };
};

const actionFail = (message: string) => fail(400, { error: message });
/** A batch with an image withheld from this moderator (`withheldRefusal`) is refused whole. */
const refuseWithheld = async (user: App.Locals['user'], imageIds: number[]) => {
  const error = await withheldRefusal(user, imageIds);
  return error ? fail(403, { error }) : null;
};
/** A list with an image marked for a second reviewer is refused whole, even a list of one. */
const refuseSecondReview = async (imageIds: number[]) => {
  const error = await secondReviewBulkRefusal(dbWrite, imageIds);
  return error ? fail(409, { error }) : null;
};
// The action grants every page that makes these writes checks — User Reports, the report queues, Image
// Lookup — so a selection here is no way round them.
const refuse = (id: PermissionId) => fail(403, { error: denied(id) });

const idsSchema = z.object({
  imageIds: z
    .string()
    .transform((s) => parseIdList(s, 5001))
    .refine((ids) => ids.length > 0, 'Select at least one image.')
    .refine((ids) => ids.length <= 5000, 'Too many images in one batch — narrow the selection.'),
});

export const actions: Actions = {
  remove: async ({ request, locals }) => {
    if (!locals.grants['image.moderate']) return refuse('image.moderate');
    const input = parseForm(
      idsSchema.extend({
        reason: z.string().trim().max(500).optional(),
        violationType: z.enum(VIOLATION_TYPES).optional(),
        // Retool's TosReasons carried a flag alongside the message; setting it is part of the same
        // gesture, so a POI removal does not need a second pass to mark the images.
        alsoFlag: z.enum(['poi', 'minor', 'tag']).optional(),
        strikeOwners: checkboxField,
      }),
      await request.formData()
    );
    if (typeof input === 'string') return actionFail(input);
    const withheldRemove = await refuseWithheld(locals.user, input.imageIds);
    if (withheldRemove) return withheldRemove;
    const markedRemove = await refuseSecondReview(input.imageIds);
    if (markedRemove) return markedRemove;
    // Striking the owners rides on the removal, so it needs the strike grant as a strike does anywhere.
    if (input.strikeOwners && !locals.grants['user.strike']) return refuse('user.strike');

    const result = await removeImagesWithFollowUps({
      ...input,
      moderatorId: locals.user.id,
      canConfirmReRemoval: !!locals.grants['image.removal.confirm'],
    });
    if (!result.ok) return actionFail(result.error);

    const flagWarning =
      result.flag && !result.flag.applied
        ? `The ${result.flag.flag} flag was NOT applied: ${result.flag.error}`
        : undefined;
    const strikeWarning =
      [
        result.struck?.error
          ? `Struck ${result.struck.struck} of ${result.struck.owners} owners: ${result.struck.error}`
          : '',
        capturesSkippedNote(result.struck?.capturesSkipped ?? 0),
        reviewImagesSkippedNote(result.struck?.reviewImagesSkipped ?? 0),
      ]
        .filter(Boolean)
        .join(' ') || undefined;

    return {
      success: true,
      removed: result.removed,
      alreadyBlocked: result.alreadyBlocked,
      struck: result.struck?.struck,
      held: result.held.length
        ? `${heldRemovalMessage(result.held)}${
            input.strikeOwners || input.alsoFlag ? ` ${HELD_FOLLOW_UPS_NOTE}` : ''
          }`
        : undefined,
      // Both halves are reported, and the strike one wins the single warning slot: a missing flag is
      // recoverable from this screen, an unissued strike is not. A removal that changed nothing is
      // last, because it is the only one of the three that is not a partial failure of the action.
      warning:
        strikeWarning ??
        flagWarning ??
        (result.removed - result.alreadyBlocked === 0 && !result.held.length
          ? 'Nothing changed — every image submitted was already blocked.'
          : undefined),
    };
  },

  // Retool's image-only account nuke. Unlike every other action here it is NOT scoped to the ids on
  // screen — the endpoint takes the account and blocks everything it owns, however many pages that is.
  removeAllForUser: async ({ request, locals }) => {
    if (!locals.grants['image.moderate']) return refuse('image.moderate');
    const input = parseForm(
      z.object({
        userId: z.coerce.number().int().positive().max(MAX_INT4),
        confirm: z.string().trim().min(1),
        reason: z.string().trim().max(500).optional(),
        violationType: z.enum(VIOLATION_TYPES).optional(),
      }),
      await request.formData()
    );
    if (typeof input === 'string') return actionFail(input);

    // Resolved SERVER-side and compared here: the confirmation has to name the account the server is
    // about to empty, not the one the page happened to render.
    const account = await resolveUsername(input.userId);
    if (!account) return actionFail('User not found.');
    const expected = account.username ?? String(input.userId);
    if (input.confirm.toLowerCase() !== expected.toLowerCase())
      return actionFail(`Type ${expected} exactly to confirm — nothing was removed.`);
    const withheld = await withheldAccountRefusal(locals.user, input.userId);
    if (withheld) return fail(403, { error: withheld });

    const result = await removeAllImagesForUser({
      userId: input.userId,
      reason: input.reason || undefined,
      violationType: input.violationType,
      moderatorId: locals.user.id,
    });
    if (!result.ok) return actionFail(result.error);
    return { success: true, removedAll: result.count, account: expected };
  },

  restore: async ({ request, locals }) => {
    if (!locals.grants['image.moderate']) return refuse('image.moderate');
    const input = parseForm(idsSchema, await request.formData());
    if (typeof input === 'string') return actionFail(input);
    const withheldRestore = await refuseWithheld(locals.user, input.imageIds);
    if (withheldRestore) return withheldRestore;
    const markedRestore = await refuseSecondReview(input.imageIds);
    if (markedRestore) return markedRestore;

    const blocked = await countBlockedImages(input.imageIds);

    const result = await restoreImages({
      imageIds: input.imageIds,
      moderatorId: locals.user.id,
      csamReview: holdsCsamReview(locals.user),
    });
    if (!result.ok) return actionFail(result.error);
    return { success: true, restored: result.count, wasBlocked: blocked };
  },

  // Retool's TogglePoIMakeSureToEdit. It hardcoded poi/true; both are choices here, so a flag set in
  // error can be cleared from the same screen.
  setFlag: async ({ request, locals }) => {
    if (!locals.grants['image.moderate']) return refuse('image.moderate');
    const input = parseForm(
      // A submit button carries one name/value pair, so the flag and the direction share a field.
      idsSchema.extend({
        flagValue: imageFlagValueSchema,
      }),
      await request.formData()
    );
    if (typeof input === 'string') return actionFail(input);
    const withheldFlag = await refuseWithheld(locals.user, input.imageIds);
    if (withheldFlag) return withheldFlag;
    const markedFlag = await refuseSecondReview(input.imageIds);
    if (markedFlag) return markedFlag;

    const result = await setImageFlag({
      ...splitImageFlagValue(input.flagValue),
      imageIds: input.imageIds,
      moderatorId: locals.user.id,
      csamReview: holdsCsamReview(locals.user),
    });
    if (!result.ok) return actionFail(result.error);
    return { success: true, flagged: result.count };
  },

  // Retool's GetBulkRemoveImageUserIdsForNotifs + SendNotification2: one message per affected ACCOUNT.
  // Notifying per image would send a 300-image removal as 300 notifications to 40 people.
  notifyOwners: async ({ request, locals }) => {
    if (!locals.grants['user.strike']) return refuse('user.strike');
    const input = parseForm(
      idsSchema.extend({ message: z.string().trim().min(1).max(1000) }),
      await request.formData()
    );
    if (typeof input === 'string') return actionFail(input);

    const { owners, capturesSkipped } = await getBatchOwners(input.imageIds);
    if (!owners.length)
      return actionFail(
        capturesSkipped
          ? capturesSkippedNote(capturesSkipped)
          : 'Those images have no resolvable owners.'
      );

    const results = await Promise.all(
      owners.map((userId) =>
        sendModNotification({ userId, message: input.message, moderatorId: locals.user.id })
      )
    );
    const failed = results.filter((r) => !r.ok).length;
    if (failed === owners.length) return actionFail('Could not notify any of the owners.');

    return {
      success: true,
      notified: owners.length - failed,
      // A partial failure is reported rather than swallowed: the moderator has to know which of the
      // affected accounts were actually told.
      warning:
        [
          failed ? `${failed} of ${owners.length} owners could not be notified.` : '',
          capturesSkippedNote(capturesSkipped),
        ]
          .filter(Boolean)
          .join(' ') || undefined,
    };
  },
};
