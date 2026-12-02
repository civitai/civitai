import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import type { Actions, PageServerLoad } from './$types';
import { parseQuery } from '$lib/server/query';
import { BLOCKLIST_TYPES } from '$lib/blocklist';
import { normalizeScanTagName } from '@civitai/shared/scan-tag-names';
import { callModEndpoint } from '$lib/server/user-actions.service';
import { parseRowId } from '$lib/blocklist-form';
import { addBlocklistEntries, removeBlocklistEntries } from '$lib/server/blocklist-edit';
import { getBlocklistDTO, SCAN_MINOR_REVIEW_LOCKED_TYPE } from '$lib/server/blocklist.service';

const querySchema = z.object({
  type: z.enum(BLOCKLIST_TYPES).catch(BLOCKLIST_TYPES[0]),
});

export const load: PageServerLoad = async ({ url, locals }) => {
  const { type } = parseQuery(url, querySchema);
  const blocklist = await getBlocklistDTO({ type });
  const scanList = type === 'ScanMinorReviewTag';
  // Display only: the remove action enforces both.
  const canEdit = !scanList || !!locals.grants['blocklists.scanMinorReview'];
  const protectedEntries = scanList
    ? (await getBlocklistDTO({ type: SCAN_MINOR_REVIEW_LOCKED_TYPE })).data.map(
        normalizeScanTagName
      )
    : [];
  return { type, blocklist, canEdit, protectedEntries };
};

const parseItems = (raw: FormDataEntryValue | null) =>
  String(raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

const dryRunVerdict = z.object({
  verdict: z.union([z.string(), z.literal(false)]),
  result: z.enum(['allow', 'narrow', 'refuse']),
});
const dryRunResponse = z.object({ nonModerator: dryRunVerdict, moderator: dryRunVerdict });
export type DryRunState = z.infer<typeof dryRunResponse> & { query: string };

const profanityDryRunResponse = z.object({
  flagged: z.boolean(),
  listSource: z.enum(['managed', 'stale', 'fallback', 'shipped']),
});
export type ProfanityDryRunState = z.infer<typeof profanityDryRunResponse> & { text: string };

export const actions: Actions = {
  // The main app's server profanity filter; it answers flagged or not, never which entry matched.
  profanityDryRun: async ({ request }) => {
    const form = await request.formData();
    const text = String(form.get('text') ?? '').trim();
    if (!text) return fail(400, { profanityDryRunError: 'Enter some text to test.' });
    if (text.length > 500)
      return fail(400, { profanityDryRunError: 'Keep the text under 500 characters.' });

    const result = await callModEndpoint('profanity-dry-run', { text }, 'Dry run');
    if (!result.ok)
      return fail(result.status && result.status >= 400 ? result.status : 502, {
        profanityDryRunError: result.error,
      });
    const parsed = profanityDryRunResponse.safeParse(result.body);
    if (!parsed.success)
      return fail(502, { profanityDryRunError: 'The dry run answered in an unexpected shape.' });
    const profanityDryRun: ProfanityDryRunState = { text, ...parsed.data };
    return { profanityDryRun };
  },
  // The main app's query audit, rules included; it answers the verdict only, never what matched.
  dryRun: async ({ request }) => {
    const form = await request.formData();
    const query = String(form.get('query') ?? '').trim();
    if (!query) return fail(400, { dryRunError: 'Enter a query to test.' });
    if (query.length > 500)
      return fail(400, { dryRunError: 'Keep the query under 500 characters.' });

    const result = await callModEndpoint('search-query-rule-dry-run', { query }, 'Dry run');
    if (!result.ok)
      return fail(result.status && result.status >= 400 ? result.status : 502, {
        dryRunError: result.error,
      });
    const parsed = dryRunResponse.safeParse(result.body);
    if (!parsed.success)
      return fail(502, { dryRunError: 'The dry run answered in an unexpected shape.' });
    const dryRun: DryRunState = { query, ...parsed.data };
    return { dryRun };
  },
  add: async ({ request, locals }) => {
    const form = await request.formData();
    const id = parseRowId(form.get('id'));
    if (id === null) return fail(400, { error: 'Invalid blocklist row.' });
    // Asked once per submitted text: the page resubmits the same text with `confirmImpact` set.
    const raw = String(form.get('blocklist') ?? '');
    const result = await addBlocklistEntries({
      type: String(form.get('type') ?? ''),
      id,
      items: parseItems(raw),
      userId: locals.user.id,
      canEditScanList: !!locals.grants['blocklists.scanMinorReview'],
      impactConfirmed: form.get('confirmImpact') === raw,
    });
    if (!result.ok)
      return fail(result.status, {
        error: result.error,
        ...(result.needsImpactConfirm ? { confirmImpact: raw } : {}),
      });
    return { success: true, action: 'add', count: result.count, cacheStale: result.cacheStale };
  },
  remove: async ({ request, locals }) => {
    const form = await request.formData();
    const id = parseRowId(form.get('id'));
    if (!id) return fail(400, { error: 'Nothing to remove from.' });
    const result = await removeBlocklistEntries({
      type: String(form.get('type') ?? ''),
      id,
      items: parseItems(form.get('blocklist')),
      userId: locals.user.id,
      canEditScanList: !!locals.grants['blocklists.scanMinorReview'],
    });
    if (!result.ok) return fail(result.status, { error: result.error });
    return { success: true, action: 'remove', count: result.count, cacheStale: result.cacheStale };
  },
};
