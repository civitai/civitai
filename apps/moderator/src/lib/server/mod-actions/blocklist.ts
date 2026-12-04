import type { z } from 'zod';
import { blocklistAddInput, blocklistRemoveInput } from '@civitai/moderation';
import { canAccess, resolvePermissions } from '../access';
import {
  addBlocklistEntries,
  removeBlocklistEntries,
  type BlocklistEditResult,
} from '../blocklist-edit';
import { moderatorById } from './moderator';

/**
 * The moderator behind a blocklist edit, held to what the `/blocklists` page holds them to: the page
 * grant to edit any list, and `blocklists.scanMinorReview` for that one list. Resolved here from the
 * asserted id rather than taken from the caller, so a script can do no more than the page would let
 * the same moderator do.
 */
async function blocklistEditor(userId: number) {
  const moderator = await moderatorById(userId);
  if (!canAccess(moderator, '/blocklists'))
    throw Object.assign(new Error('Editing blocklists needs access to the /blocklists page.'), {
      status: 403,
      public: true,
    });
  return { canEditScanList: !!resolvePermissions(moderator)['blocklists.scanMinorReview'] };
}

/** A refusal keeps the page's status and message; the endpoint passes a `public` 4xx through. */
function blocklistAnswer(result: BlocklistEditResult) {
  if (result.ok) return { count: result.count, cacheStale: result.cacheStale };
  throw Object.assign(new Error(result.error), { status: result.status, public: true });
}

/** Backs the main app's `/api/mod/blocklist/add` (a moderator's API key). */
export const blocklistAdd = {
  schema: blocklistAddInput,
  handler: async ({
    type,
    id,
    entries,
    confirmImpact,
    userId,
  }: z.infer<typeof blocklistAddInput>) =>
    blocklistAnswer(
      await addBlocklistEntries({
        type,
        id,
        items: entries,
        userId,
        ...(await blocklistEditor(userId)),
        impactConfirmed: confirmImpact === true,
      })
    ),
};

/** Backs the main app's `/api/mod/blocklist/remove` (a moderator's API key). */
export const blocklistRemove = {
  schema: blocklistRemoveInput,
  handler: async ({ type, id, entries, userId }: z.infer<typeof blocklistRemoveInput>) =>
    blocklistAnswer(
      await removeBlocklistEntries({
        type,
        id,
        items: entries,
        userId,
        ...(await blocklistEditor(userId)),
      })
    ),
};
