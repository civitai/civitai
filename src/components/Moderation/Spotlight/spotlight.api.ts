import * as z from 'zod';
import { SPOTLIGHT_HOOK_MAX, SPOTLIGHT_TITLE_MAX } from '~/server/schema/landing-spotlight.schema';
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

export const ENTITY_LABEL: Record<SpotlightSurface, string> = {
  Models: 'Model id',
  Music: 'Song id',
};

export const ENTITY_DESCRIPTION: Partial<Record<SpotlightSurface, string>> = {
  Music: "The number in the song's link: civitai.com/images/<id>",
};

const ENTITY_TYPE: Record<SpotlightSurface, string> = { Models: 'Model', Music: 'Image' };
const MAX_INT4 = 2_147_483_647;

/** An id typed as text: blank is null (which clears it on an edit), else a positive int4. */
const idText = (label: string, { required = false } = {}) =>
  z
    .string()
    .trim()
    .transform((value, ctx) => {
      if (!value) {
        if (!required) return null;
        ctx.addIssue({ code: 'custom', message: `${label} is required.` });
        return z.NEVER;
      }
      const id = /^\d+$/.test(value) ? Number(value) : NaN;
      if (id > 0 && id <= MAX_INT4) return id;
      ctx.addIssue({ code: 'custom', message: `${label} must be a positive whole number.` });
      return z.NEVER;
    });

const sharedFields = (surface: SpotlightSurface) => ({
  title: z
    .string()
    .trim()
    .min(1, 'Title is required.')
    .max(SPOTLIGHT_TITLE_MAX, `Title is at most ${SPOTLIGHT_TITLE_MAX} characters.`),
  hook: z
    .string()
    .trim()
    .max(SPOTLIGHT_HOOK_MAX, `Hook is at most ${SPOTLIGHT_HOOK_MAX} characters.`)
    .transform((value) => value || null),
  entityId: idText(ENTITY_LABEL[surface], { required: true }),
});

/** Each surface's own fields: the API refuses the model-only ones on a Music row, so its schema has none. */
const modelFormSchema = z.object({
  ...sharedFields('Models'),
  modelVersionId: idText('Version id'),
  coverImageId: idText('Cover image id', { required: true }),
  articleId: idText('Article id'),
  isLaunch: z.boolean(),
});
const songFormSchema = z.object(sharedFields('Music'));

export const spotlightFormSchema = (surface: SpotlightSurface) =>
  surface === 'Models' ? modelFormSchema : songFormSchema;

export type SpotlightFormValues = z.input<typeof modelFormSchema>;
/** What either surface's form holds; a Music form has no model fields. */
export type SpotlightFormInput = SpotlightFormValues | z.input<typeof songFormSchema>;

export function spotlightFormValues(row?: SpotlightRow): SpotlightFormValues {
  const text = (value: number | null | undefined) => (value == null ? '' : String(value));
  return {
    title: row?.title ?? '',
    hook: row?.hook ?? '',
    entityId: text(row?.entityId),
    modelVersionId: text(row?.modelVersionId),
    coverImageId: text(row?.coverImageId),
    articleId: text(row?.articleId),
    isLaunch: row?.isLaunch ?? false,
  };
}

/** The write body's content for `surface`; z.object strips keys it does not declare. */
function contentBody(surface: SpotlightSurface, values: SpotlightFormInput) {
  const parsed = spotlightFormSchema(surface).safeParse(values);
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

async function call<T>(verb: string, init: RequestInit, conflictMessage?: string): Promise<T> {
  const res = await fetch(`/api/mod/landing-spotlight/${verb}`, init);
  if (res.status === 409 && conflictMessage) throw new Error(conflictMessage);
  if (!res.ok) throw new Error(await errorMessage(res));
  return (await res.json()) as T;
}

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

export async function createSpotlight(surface: SpotlightSurface, values: SpotlightFormInput) {
  const content = contentBody(surface, values);
  return post('create', { surface, entityType: ENTITY_TYPE[surface], ...content });
}

/** A blank optional id is sent as null, which clears it. */
export async function updateSpotlight(
  id: number,
  surface: SpotlightSurface,
  values: SpotlightFormInput
) {
  return post('update', { id, ...contentBody(surface, values) });
}

export const enableSpotlight = (row: SpotlightRow) =>
  post('enable', { id: row.id, updatedAt: row.updatedAt }, SPOTLIGHT_CONFLICT_MESSAGE);

export const disableSpotlight = (id: number) => post('disable', { id });

export const deleteSpotlight = (id: number) => post('delete', { id });

/** Sends the surface's whole order with `id` swapped one place; nothing past either end. */
export async function moveSpotlight(
  surface: SpotlightSurface,
  rows: SpotlightRow[],
  id: number,
  direction: 'up' | 'down'
) {
  const orderedIds = rows.map((row) => row.id);
  const from = orderedIds.indexOf(id);
  const to = direction === 'up' ? from - 1 : from + 1;
  if (from < 0 || to < 0 || to >= orderedIds.length) return;
  [orderedIds[from], orderedIds[to]] = [orderedIds[to], orderedIds[from]];
  return post('reorder', { surface, orderedIds });
}
