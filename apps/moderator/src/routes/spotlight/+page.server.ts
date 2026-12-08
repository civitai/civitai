import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import { int4Id, parseForm, parseIdList, parseQuery } from '$lib/server/query';
import {
  SPOTLIGHT_CONFLICT,
  spotlightCreateBody,
  spotlightListSchema,
  spotlightSurfaceSchema,
  spotlightUpdateBody,
  type SpotlightRow,
} from '$lib/server/spotlight';
import { callModEndpoint, readModEndpoint } from '$lib/server/user-actions.service';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url }) => {
  const { surface } = parseQuery(
    url,
    z.object({ surface: spotlightSurfaceSchema.catch('Models') })
  );
  const result = await readModEndpoint(
    'landing-spotlight/list',
    { surface },
    'Load spotlight rows'
  );
  let rows: SpotlightRow[] = [];
  let loadError: string | null = null;
  if (!result.ok) loadError = result.error;
  else {
    const parsed = spotlightListSchema.safeParse(result.body);
    if (parsed.success) rows = parsed.data;
    else loadError = 'The main app sent spotlight rows this page cannot read.';
  }
  return { surface, rows, loadError };
};

const idForm = z.object({ id: int4Id });
const surfaceForm = z.object({ surface: spotlightSurfaceSchema });

export const actions = {
  create: async ({ request }) => {
    const form = await request.formData();
    const target = parseForm(surfaceForm, form);
    if (typeof target === 'string') return fail(400, { error: target, action: 'create' });
    const body = spotlightCreateBody(target.surface, form);
    if (typeof body === 'string') return fail(400, { error: body, action: 'create' });
    const result = await callModEndpoint('landing-spotlight/create', body, 'Create');
    if (!result.ok) return fail(400, { error: result.error, action: 'create' });
    return { success: true };
  },

  update: async ({ request }) => {
    const form = await request.formData();
    const target = parseForm(idForm.extend(surfaceForm.shape), form);
    if (typeof target === 'string') return fail(400, { error: target });
    const body = spotlightUpdateBody(target.id, target.surface, form);
    if (typeof body === 'string') return fail(400, { error: body, id: target.id });
    const result = await callModEndpoint('landing-spotlight/update', body, 'Save');
    if (!result.ok) return fail(400, { error: result.error, id: target.id });
    return { success: true };
  },

  enable: async ({ request }) => {
    const input = parseForm(
      idForm.extend({ updatedAt: z.string({ error: 'Missing updatedAt.' }).min(1) }),
      await request.formData()
    );
    if (typeof input === 'string') return fail(400, { error: input });
    const result = await callModEndpoint('landing-spotlight/enable', input, 'Enable');
    if (!result.ok && result.status === 409)
      return fail(409, { error: SPOTLIGHT_CONFLICT, id: input.id });
    if (!result.ok) return fail(400, { error: result.error, id: input.id });
    return { success: true };
  },

  disable: async ({ request }) => {
    const input = parseForm(idForm, await request.formData());
    if (typeof input === 'string') return fail(400, { error: input });
    const result = await callModEndpoint('landing-spotlight/disable', input, 'Disable');
    if (!result.ok) return fail(400, { error: result.error, id: input.id });
    return { success: true };
  },

  delete: async ({ request }) => {
    const input = parseForm(idForm, await request.formData());
    if (typeof input === 'string') return fail(400, { error: input });
    const result = await callModEndpoint('landing-spotlight/delete', input, 'Delete');
    if (!result.ok) return fail(400, { error: result.error, id: input.id });
    return { success: true };
  },

  reorder: async ({ request }) => {
    const form = await request.formData();
    const target = parseForm(surfaceForm, form);
    if (typeof target === 'string') return fail(400, { error: target });
    const orderedIds = parseIdList(String(form.get('orderedIds') ?? ''), 100);
    if (!orderedIds.length) return fail(400, { error: 'Nothing to reorder.' });
    const result = await callModEndpoint(
      'landing-spotlight/reorder',
      { surface: target.surface, orderedIds },
      'Reorder'
    );
    if (!result.ok) return fail(400, { error: result.error });
    return { success: true };
  },
} satisfies Actions;
