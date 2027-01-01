import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import type { Actions, PageServerLoad } from './$types';
import { requireAccess, requiresGrant } from '$lib/server/access';
import { canRaiseThreshold } from '@civitai/shared/text-scan-thresholds';
import { parseForm } from '$lib/server/query';
import {
  getLyricsScanLabels,
  getLyricsThresholdHistory,
  getLyricsThresholds,
  setLyricsThreshold,
} from '$lib/server/scan-thresholds.service';

export const load: PageServerLoad = async ({ locals }) => {
  requireAccess(locals.user, '/xguard');
  const [stored, labels, history] = await Promise.all([
    getLyricsThresholds(),
    getLyricsScanLabels(),
    getLyricsThresholdHistory(),
  ]);
  return { ...stored, labels, history };
};

const RANGE = 'Threshold must be a number between 0 and 1.';
const saveForm = z.object({
  label: z.string().min(1, 'Pick a label.'),
  // An empty field coerces to 0, which reads as a real threshold.
  threshold: z
    .string()
    .trim()
    .min(1, RANGE)
    .transform(Number)
    .pipe(z.number(RANGE).min(0, RANGE).max(1, RANGE)),
});
const removeForm = z.object({ label: z.string().min(1, 'Pick a label.') });

const save = async (label: string, threshold: number | null, userId: number) => {
  try {
    const { changed } = await setLyricsThreshold({ label, threshold, userId });
    return { success: true, changed };
  } catch (error) {
    console.error('lyrics thresholds: could not save', { error });
    return fail(500, {
      error: 'The threshold could not be saved. Nothing was changed; try again.',
    });
  }
};

export const actions: Actions = {
  save: requiresGrant('textScan.thresholds.edit', async ({ request, locals }) => {
    requireAccess(locals.user, '/xguard');
    const input = parseForm(saveForm, await request.formData());
    if (typeof input === 'string') return fail(400, { error: input });
    if (!canRaiseThreshold(input.label))
      return fail(400, { error: "This label keeps XGuard's own threshold." });
    // A label XGuard never uses would match nothing and look saved.
    if (!(await getLyricsScanLabels()).includes(input.label))
      return fail(400, { error: 'XGuard has not triggered that label on lyrics.' });
    return save(input.label, input.threshold, locals.user.id);
  }),
  remove: requiresGrant('textScan.thresholds.edit', async ({ request, locals }) => {
    requireAccess(locals.user, '/xguard');
    const input = parseForm(removeForm, await request.formData());
    if (typeof input === 'string') return fail(400, { error: input });
    return save(input.label, null, locals.user.id);
  }),
};
