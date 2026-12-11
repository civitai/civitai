import * as z from 'zod';
import type { ResolvedSpotlight } from '~/server/schema/landing-spotlight.schema';
import {
  SPOTLIGHT_HOOK_MAX,
  SPOTLIGHT_TITLE_MAX,
  spotlightUrl,
} from '~/server/schema/landing-spotlight.schema';
import type { MediaType } from '~/shared/utils/prisma/enums';

export const SPOTLIGHT_SURFACES = ['Models', 'Music'] as const;
export type SpotlightSurface = (typeof SPOTLIGHT_SURFACES)[number];

/** One row of `/api/mod/landing-spotlight/list`, as JSON. */
export type SpotlightRow = {
  id: number;
  position: number;
  enabled: boolean;
  title: string;
  hook: string | null;
  isLaunch: boolean;
  entityType: string;
  entityId: number;
  modelVersionId: number | null;
  articleId: number | null;
  coverImageId: number | null;
  createdById: number;
  /** Kept as the string the API sent, so `enable` gets back exactly the version the moderator saw. */
  updatedAt: string;
  skipReason: string | null;
  /** 1-based place in the hero, or null when the row is not on it. */
  heroPosition: number | null;
  /** A Models row's cover, a Music row's song cover. */
  thumbnail: { id: number; url: string; type: MediaType } | null;
};

export const SPOTLIGHT_CONFLICT_MESSAGE =
  'This row changed since you loaded it; reload and review it again.';

/** The write's content: the ids from the resolved links, the text from the form. */
export type SpotlightContent = {
  title: string;
  hook: string | null;
  entityId: number;
  modelVersionId?: number | null;
  coverImageId?: number | null;
  articleId?: number | null;
  isLaunch?: boolean;
};

const ENTITY_TYPE: Record<SpotlightSurface, string> = { Models: 'Model', Music: 'Image' };

const title = z
  .string()
  .trim()
  .min(1, 'Title is required.')
  .max(SPOTLIGHT_TITLE_MAX, `Title is at most ${SPOTLIGHT_TITLE_MAX} characters.`);
const hook = z
  .string()
  .trim()
  .max(SPOTLIGHT_HOOK_MAX, `Hook is at most ${SPOTLIGHT_HOOK_MAX} characters.`);
const id = z.number().int().positive();

/** Each surface's write content: the API refuses the model-only fields on a Music row, so its schema has none. */
const modelContentSchema = z.object({
  title,
  hook: hook.nullable().transform((value) => value || null),
  entityId: id,
  modelVersionId: id.nullish().transform((value) => value ?? null),
  coverImageId: id,
  articleId: id.nullish().transform((value) => value ?? null),
  isLaunch: z.boolean().default(false),
});
const songContentSchema = modelContentSchema.pick({ title: true, hook: true, entityId: true });

/** The add/edit form: links are resolved to ids before a write. */
export const spotlightFormSchema = z.object({
  url: z.string().trim().min(1, 'Paste a link.'),
  title,
  hook,
  // Models only.
  articleUrl: z.string().trim().optional(),
  isLaunch: z.boolean().optional(),
});
export type SpotlightFormValues = z.input<typeof spotlightFormSchema>;

export function spotlightFormValues(
  surface: SpotlightSurface,
  row?: SpotlightRow
): SpotlightFormValues {
  return {
    url: row
      ? spotlightUrl(
          surface === 'Models'
            ? { kind: 'model', id: row.entityId, modelVersionId: row.modelVersionId }
            : { kind: 'song', id: row.entityId }
        )
      : '',
    title: row?.title ?? '',
    hook: row?.hook ?? '',
    articleUrl: row?.articleId ? spotlightUrl({ kind: 'article', id: row.articleId }) : '',
    isLaunch: row?.isLaunch ?? false,
  };
}

/** The write body's content for `surface`; z.object strips keys it does not declare. */
function contentBody(surface: SpotlightSurface, content: SpotlightContent) {
  const schema = surface === 'Models' ? modelContentSchema : songContentSchema;
  const parsed = schema.safeParse(content);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? 'Invalid form.');
  return parsed.data;
}

async function errorMessage(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as {
    message?: unknown;
    error?: unknown;
    issues?: { path?: (string | number)[]; message?: string }[];
  } | null;
  const message =
    typeof body?.message === 'string'
      ? body.message
      : typeof body?.error === 'string'
      ? body.error
      : res.statusText || `Request failed (${res.status})`;
  const issue = body?.issues?.[0];
  if (!issue?.message) return message;
  const path = issue.path?.length ? `${issue.path.join('.')}: ` : '';
  return `${message}: ${path}${issue.message}`;
}

/** A call to `/api/mod/<resource>/<verb>`; a 409 answers `conflictMessage` when given. */
export async function callModApi<T>(
  resource: 'landing-spotlight' | 'landing-spotlight-card',
  verb: string,
  init: RequestInit,
  conflictMessage?: string
): Promise<T> {
  const res = await fetch(`/api/mod/${resource}/${verb}`, init);
  if (res.status === 409 && conflictMessage) throw new Error(conflictMessage);
  if (!res.ok) throw new Error(await errorMessage(res));
  return (await res.json()) as T;
}

const call = <T>(verb: string, init: RequestInit, conflictMessage?: string) =>
  callModApi<T>('landing-spotlight', verb, init, conflictMessage);

const post = <T = unknown>(verb: string, body: unknown, conflictMessage?: string) =>
  call<T>(
    verb,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    conflictMessage
  );

export async function listSpotlights(surface: SpotlightSurface) {
  const { items } = await call<{ items: SpotlightRow[] }>(
    `list?${new URLSearchParams({ surface })}`,
    { method: 'GET' }
  );
  return items;
}

/** What a pasted link features and whether it can be featured; `target: article` reads a Models row's article. */
export const resolveSpotlightLink = (
  surface: SpotlightSurface,
  url: string,
  target: 'entity' | 'article' = 'entity'
) =>
  call<ResolvedSpotlight>(`resolve?${new URLSearchParams({ surface, url, target })}`, {
    method: 'GET',
  });

export async function createSpotlight(surface: SpotlightSurface, content: SpotlightContent) {
  return post('create', {
    surface,
    entityType: ENTITY_TYPE[surface],
    ...contentBody(surface, content),
  });
}

/** An optional id left out is sent as null, which clears it. */
export async function updateSpotlight(
  id: number,
  surface: SpotlightSurface,
  content: SpotlightContent
) {
  return post('update', { id, ...contentBody(surface, content) });
}

export const enableSpotlight = (row: SpotlightRow) =>
  post('enable', { id: row.id, updatedAt: row.updatedAt }, SPOTLIGHT_CONFLICT_MESSAGE);

export const disableSpotlight = (id: number) => post('disable', { id });

export const deleteSpotlight = (id: number) => post('delete', { id });

/** The ids of `rows` with `id` swapped one place, or null past either end. */
export function swapOrder(rows: { id: number }[], id: number, direction: 'up' | 'down') {
  const orderedIds = rows.map((row) => row.id);
  const from = orderedIds.indexOf(id);
  const to = direction === 'up' ? from - 1 : from + 1;
  if (from < 0 || to < 0 || to >= orderedIds.length) return null;
  [orderedIds[from], orderedIds[to]] = [orderedIds[to], orderedIds[from]];
  return orderedIds;
}

/** Sends the surface's whole order with `id` swapped one place; nothing past either end. */
export async function moveSpotlight(
  surface: SpotlightSurface,
  rows: SpotlightRow[],
  id: number,
  direction: 'up' | 'down'
) {
  const orderedIds = swapOrder(rows, id, direction);
  if (orderedIds) return post('reorder', { surface, orderedIds });
}
