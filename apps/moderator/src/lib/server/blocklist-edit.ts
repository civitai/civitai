import { normalizeScanTagName } from '@civitai/shared/scan-tag-names';
import { whitelistWords } from '@civitai/mod-utils/profanity/lists';
import { BLOCKLIST_TYPES, type BlocklistType } from '$lib/blocklist';
import { denied } from '$lib/permissions';
import { allowedWordsWarning, inertEntries, inertEntriesError } from '$lib/blocklist-form';
import { logListChange } from './blocklist-log';
import {
  BlocklistBelowFloorError,
  BlocklistNotSeededError,
  BlocklistProtectedEntryError,
  BlocklistRowMismatchError,
  getBlocklistDTO,
  removeBlocklistItems,
  unknownTagNames,
  upsertBlocklist,
} from './blocklist.service';

// The checks and the write behind a blocklist add or remove, for both doors to a list: the
// `/blocklists` page's form actions and the `blocklist-add` / `blocklist-remove` mod actions the main
// app's moderator API calls. One implementation, so a check added to the page also binds a script.

export type BlocklistEditResult =
  | { ok: true; count: number; cacheStale: boolean }
  | {
      ok: false;
      status: 400 | 403 | 409;
      error: string;
      /** An add to the profanity list that matches allowed words: send it again, confirmed. */
      needsImpactConfirm?: true;
    };

type BlocklistEdit = {
  type: string;
  /** The row the caller read; absent acts on the row the type enforces. */
  id?: number;
  items: string[];
  userId: number;
  /** Holds `blocklists.scanMinorReview`, the grant the Scan Minor Review Tag list needs. */
  canEditScanList: boolean;
};

const refuse = (status: 400 | 403 | 409, error: string): BlocklistEditResult => ({
  ok: false,
  status,
  error,
});

export const isBlocklistType = (t: string): t is BlocklistType =>
  (BLOCKLIST_TYPES as readonly string[]).includes(t);

/** The scan minor review list is edited only under its own grant; a refusal is logged. */
function refuseScanListEdit(
  edit: BlocklistEdit,
  activity: 'add' | 'remove',
  entries: string[]
): BlocklistEditResult | null {
  if (edit.type !== 'ScanMinorReviewTag' || edit.canEditScanList) return null;
  logListChange(edit.type, {
    userId: edit.userId,
    rowId: edit.id,
    activity,
    entries,
    refused: 'permission',
  });
  return refuse(403, denied('blocklists.scanMinorReview'));
}

export async function addBlocklistEntries(
  edit: BlocklistEdit & { impactConfirmed: boolean }
): Promise<BlocklistEditResult> {
  const { type, id, userId } = edit;
  // unknownTagNames compares exact stored names, so normalize before validating and saving.
  const items = type === 'ScanMinorReviewTag' ? edit.items.map(normalizeScanTagName) : edit.items;

  if (!isBlocklistType(type)) return refuse(400, 'Invalid blocklist type.');
  if (items.length === 0) return refuse(400, 'No items to add.');
  const forbidden = refuseScanListEdit(edit, 'add', items);
  if (forbidden) return forbidden;

  const inert = inertEntries(type, items);
  if (inert.length > 0) return refuse(400, inertEntriesError(type, inert));
  if (type === 'ScanMinorReviewTag') {
    const unknown = await unknownTagNames(items);
    if (unknown.length > 0)
      return refuse(
        400,
        `The image tagger has never applied this tag, so it could never match: ${unknown
          .map((n) => `"${n}"`)
          .join(', ')}.`
      );
  }

  if (type === 'ProfanityWord' && !edit.impactConfirmed) {
    // The allow list the site applies: the moderators' row, or the shipped one when there is none.
    const benign = await getBlocklistDTO({ type: 'ProfanityBenignWord' });
    const warning = allowedWordsWarning(items, benign.id == null ? whitelistWords : benign.data);
    if (warning) return { ok: false, status: 409, error: warning, needsImpactConfirm: true };
  }

  // `type` and `id` arrive as two independent inputs, so the pair is checked in the statement
  // itself rather than here — see `upsertBlocklist`.
  let result;
  try {
    result = await upsertBlocklist({ id, type, blocklist: items, userId });
  } catch (error) {
    if (error instanceof BlocklistRowMismatchError)
      return refuse(409, 'That list has changed since this page loaded. Reload and try again.');
    if (error instanceof BlocklistNotSeededError)
      return refuse(
        409,
        'This list has not been set up yet. Ask an engineer to load the starting list.'
      );
    throw error;
  }

  // The count the row GAINED, not the count submitted. Re-adding entries already on the list is
  // a no-op, and reporting the submission as if it landed is the defect the removal count was
  // fixed for.
  if (result.count === 0)
    return refuse(409, 'Nothing was added — every one of those entries is already on this list.');
  return { ok: true, ...result };
}

export async function removeBlocklistEntries(edit: BlocklistEdit): Promise<BlocklistEditResult> {
  const { type, id, items, userId } = edit;

  if (!isBlocklistType(type)) return refuse(400, 'Invalid blocklist type.');
  if (items.length === 0) return refuse(400, 'No items to remove.');
  const forbidden = refuseScanListEdit(edit, 'remove', items);
  if (forbidden) return forbidden;

  let result;
  try {
    result = await removeBlocklistItems({ id, type, items, userId });
  } catch (error) {
    if (error instanceof BlocklistBelowFloorError)
      return refuse(
        409,
        `${error.message} Below that the site ignores this list and uses the built-in one, so add replacements before removing more.`
      );
    if (error instanceof BlocklistProtectedEntryError) return refuse(409, error.message);
    throw error;
  }
  // A submitted-but-unmatched removal is a failure, not a quiet "Removed 0 items." The list is
  // served from a short-lived Redis cache, so the likeliest cause is that the caller's copy is
  // stale. An id belonging to another type lands here too.
  if (result.count === 0)
    return refuse(
      409,
      'Nothing was removed — those entries are no longer on this list. Reload the page.'
    );
  return { ok: true, ...result };
}
