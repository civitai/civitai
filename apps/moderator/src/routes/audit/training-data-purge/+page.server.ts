import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import type { Actions, PageServerLoad } from './$types';
import { requireAccess } from '$lib/server/access';
import { parseQueryKeys } from '$lib/server/query';
import { DELETED_PURGE_DAYS } from '$lib/training-data-purge';
import {
  confirmDeletedByHand,
  listDueTrainingFiles,
  PURGE_PAGE_SIZE,
  retryPurge,
} from '$lib/server/training-data-purge.service';

const querySchema = z.object({ page: z.coerce.number().int().min(1).catch(1) });

export const load: PageServerLoad = async ({ url }) => {
  const { page } = parseQueryKeys(url, querySchema);
  return { page, pageSize: PURGE_PAGE_SIZE, list: await listDueTrainingFiles(page) };
};

const fileId = z.coerce.number().int().positive();
const retrySchema = z.union([
  z.object({ fileId }),
  z.object({ reason: z.string().trim().min(1).max(64) }),
]);
const confirmSchema = z.object({
  fileId,
  backend: z.enum(['b2', 'default']),
  bucket: z.string().trim().min(1).max(128),
  key: z.string().trim().min(1).max(1024),
});

export const actions: Actions = {
  retry: async ({ request, locals, url }) => {
    requireAccess(locals.user, url.pathname);
    const form = Object.fromEntries(await request.formData());
    const parsed = retrySchema.safeParse(form.fileId ? { fileId: form.fileId } : form);
    if (!parsed.success) return fail(400, { error: 'Name a file id or a reason.' });
    const cleared = await retryPurge(locals.user.id, parsed.data);
    return { message: `${cleared} file(s) will be tried again on the next run.` };
  },
  confirmDeleted: async ({ request, locals, url }) => {
    requireAccess(locals.user, url.pathname);
    const parsed = confirmSchema.safeParse(Object.fromEntries(await request.formData()));
    if (!parsed.success) return fail(400, { error: 'Enter the file id, store, bucket and key.' });
    const { fileId: id, ...place } = parsed.data;
    const saved = await confirmDeletedByHand(locals.user.id, id, place);
    if (!saved)
      return fail(404, {
        error: `File ${id} is not a deleted Training Data file past its ${DELETED_PURGE_DAYS} days.`,
      });
    return {
      message: `File ${id}: the next run checks that place and the recorded address, then drops the row.`,
    };
  },
};
