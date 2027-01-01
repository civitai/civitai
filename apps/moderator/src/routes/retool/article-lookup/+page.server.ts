import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import type { Actions, PageServerLoad } from './$types';
import { requiresGrant } from '$lib/server/access';
import {
  getArticleCategory,
  returnArticleCategoryToScan,
  setArticleCategory,
} from '$lib/server/article-category';
import { getArticleLookup, resolveArticleId } from '$lib/server/article-lookup.service';
import { int4Id, lookupQuerySchema, parseForm, parseQuery } from '$lib/server/query';

export const load: PageServerLoad = async ({ url }) => {
  const { q } = parseQuery(url, lookupQuerySchema);
  if (!q) return { q, result: null, category: null, notFound: false };

  const articleId = resolveArticleId(q);
  const [result, category] = articleId
    ? await Promise.all([getArticleLookup(articleId), getArticleCategory(articleId)])
    : [null, null];

  return { q, result, category, notFound: !result };
};

const articleSchema = z.object({ articleId: int4Id });
const setCategorySchema = articleSchema.extend({ categoryId: int4Id });

export const actions: Actions = {
  setCategory: requiresGrant('article.category.override', async ({ request, locals }) => {
    const input = parseForm(setCategorySchema, await request.formData());
    if (typeof input === 'string') return fail(400, { error: input });
    const result = await setArticleCategory({ ...input, userId: locals.user.id });
    return result.ok ? { success: true } : fail(400, { error: result.error });
  }),

  clearCategory: requiresGrant('article.category.override', async ({ request, locals }) => {
    const input = parseForm(articleSchema, await request.formData());
    if (typeof input === 'string') return fail(400, { error: input });
    const result = await returnArticleCategoryToScan({ ...input, userId: locals.user.id });
    return result.ok ? { success: true } : fail(400, { error: result.error });
  }),
};
