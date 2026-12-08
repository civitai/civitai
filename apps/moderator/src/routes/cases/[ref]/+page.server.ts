import { error } from '@sveltejs/kit';
import { loadCaseDetail } from '$lib/server/cases/case-detail';
import { withCaseData } from '$lib/server/cases/case-routes';
import { PUBLIC_REF_PATTERN } from '$lib/server/cases/public-ref';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params, locals, setHeaders }) => {
  setHeaders({ 'cache-control': 'no-store' });
  if (!PUBLIC_REF_PATTERN.test(params.ref)) error(404, 'Unknown case.');
  const read = await withCaseData(() =>
    loadCaseDetail(params.ref, {
      pii: !!locals.grants['cases.pii'],
      actorId: locals.user.id,
      via: 'page',
    })
  );
  if (read.ok && !read.value) error(404, 'Unknown case.');
  return {
    ref: params.ref,
    detail: read.ok ? read.value : null,
    storeError: read.ok ? null : read.message,
  };
};
