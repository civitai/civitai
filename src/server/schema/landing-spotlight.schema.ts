import * as z from 'zod';
import type { MediaType, ModelType } from '~/shared/utils/prisma/enums';
import { EntityType } from '~/shared/utils/prisma/enums';

export const SPOTLIGHT_TITLE_MAX = 80;
export const SPOTLIGHT_HOOK_MAX = 160;
/** One big tile plus a 3x2 grid. */
export const SPOTLIGHT_LIMIT = 7;

export const spotlightSurfaceSchema = z
  .enum(['Models', 'Music'])
  .describe('Which landing page: `Models` (/models) or `Music` (/music).');

const id = z.coerce.number().int().positive();

const title = z
  .string()
  .trim()
  .min(1)
  .max(SPOTLIGHT_TITLE_MAX)
  .describe('Plain text, shown large.');
const hook = z
  .string()
  .trim()
  .max(SPOTLIGHT_HOOK_MAX)
  .nullish()
  .describe('One line under the title, plain text.');

/** A Models row: an official model, with its own cover. */
const modelContentShape = {
  title,
  hook,
  entityType: z.literal(EntityType.Model).describe('A Models row features a model.'),
  entityId: id.describe(
    'The featured entity: a published model owned by the Civitai official account.'
  ),
  modelVersionId: id.nullish().describe('A published version of that model.'),
  coverImageId: id.describe(
    "The official account's published PG image on this model, or one featured in its civitai.com showcase."
  ),
  articleId: id.nullish().describe('A published article, linked as "Read the launch".'),
  isLaunch: z.boolean().optional().describe('Shows the "New launch" pill.'),
};

/** A Music row: any creator's public song, shown with the song's own cover. */
const songContentShape = {
  title,
  hook,
  entityType: z.literal(EntityType.Image).describe('A Music row features a song (an audio image).'),
  entityId: id.describe(
    'The featured song: a published audio image any signed-out viewer may open, rated PG.'
  ),
};

/** The fields a write may set. `enabled` and `position` are not among them: see enable and reorder. */
export const createSpotlightSchema = z.discriminatedUnion('surface', [
  z.object({ surface: z.literal('Models'), ...modelContentShape }).strict(),
  z.object({ surface: z.literal('Music'), ...songContentShape }).strict(),
]);
export type CreateSpotlightInput = z.infer<typeof createSpotlightSchema>;

/**
 * A row keeps its surface and entity type. The model-only fields (`modelVersionId`, `coverImageId`,
 * `articleId`, `isLaunch`) are refused on a Music row by the service.
 */
export const updateSpotlightSchema = z
  .object({
    id: id.describe('The spotlight row.'),
    title: title.optional(),
    hook,
    entityId: id.optional().describe('The featured model (Models) or song (Music).'),
    modelVersionId: modelContentShape.modelVersionId,
    coverImageId: modelContentShape.coverImageId.optional(),
    articleId: modelContentShape.articleId,
    isLaunch: modelContentShape.isLaunch,
  })
  .strict();
export type UpdateSpotlightInput = z.infer<typeof updateSpotlightSchema>;

export const spotlightIdSchema = z.object({ id: id.describe('The spotlight row.') });

export const enableSpotlightSchema = spotlightIdSchema.extend({
  updatedAt: z.coerce
    .date()
    .describe("The row's updatedAt as the person reviewed it; a row changed since is refused."),
});

export const listSpotlightSchema = z.object({ surface: spotlightSurfaceSchema });

export const reorderSpotlightSchema = z.object({
  surface: spotlightSurfaceSchema,
  orderedIds: z
    .array(id)
    .min(1)
    .max(100)
    .describe(
      'Spotlight ids, in the order they should appear; omitted rows keep their place after them.'
    ),
});

export const resolveSpotlightSchema = z.object({
  surface: spotlightSurfaceSchema,
  url: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .describe(
      'A civitai link on any domain, or its path: `/models/<id>[/<slug>][?modelVersionId=<id>]` (Models), `/images/<id>` (Music, a song), `/articles/<id>[/<slug>]` (with `target: article`).'
    ),
  target: z
    .enum(['entity', 'article'])
    .default('entity')
    .describe("`entity`: the row's model or song. `article`: a Models row's launch article."),
});
export type ResolveSpotlightInput = z.infer<typeof resolveSpotlightSchema>;

export type SpotlightLink =
  | { kind: 'model'; id: number; modelVersionId: number | null }
  | { kind: 'song'; id: number }
  | { kind: 'article'; id: number };

const MAX_INT4 = 2_147_483_647;
const LINK_PATH = /^\/(models|images|articles)\/(\d+)(?:\/[^/]*)?\/?$/;
const LINK_KIND = { models: 'model', images: 'song', articles: 'article' } as const;
const toId = (text: string | null) => {
  const id = text && /^\d+$/.test(text) ? Number(text) : NaN;
  return id > 0 && id <= MAX_INT4 ? id : null;
};

/** A civitai link (any domain color, or a bare path) to what a spotlight row can feature, or null. */
export function parseSpotlightUrl(input: string): SpotlightLink | null {
  const text = input.trim();
  const absolute = /^https?:\/\//i.test(text)
    ? text
    : text.startsWith('/')
    ? null
    : `https://${text}`;
  let url: URL;
  try {
    url = new URL(absolute ?? text, 'https://civitai.com');
  } catch {
    return null;
  }
  if (absolute && !/(^|\.)civitai\.[a-z]+$/i.test(url.hostname) && url.hostname !== 'localhost')
    return null;
  const match = LINK_PATH.exec(url.pathname);
  const id = toId(match?.[2] ?? null);
  if (!match || !id) return null;
  const kind = LINK_KIND[match[1] as keyof typeof LINK_KIND];
  if (kind !== 'model') return { kind, id };
  return { kind, id, modelVersionId: toId(url.searchParams.get('modelVersionId')) };
}

/** The link a row's ids stand for, as `parseSpotlightUrl` reads it back. */
export function spotlightUrl(
  link: { kind: 'model'; id: number; modelVersionId?: number | null } | SpotlightLink
) {
  const path = { model: 'models', song: 'images', article: 'articles' }[link.kind];
  const version =
    link.kind === 'model' && link.modelVersionId ? `?modelVersionId=${link.modelVersionId}` : '';
  return `https://civitai.com/${path}/${link.id}${version}`;
}

export type SpotlightImage = {
  id: number;
  url: string;
  type: MediaType;
  width: number | null;
  height: number | null;
  hash: string | null;
};

type ResolvedEntity = {
  entityId: number;
  name: string;
  status: string;
  owner: { id: number; username: string | null };
  /** False with `reasons` when a write would refuse it or the hero would skip it. */
  eligible: boolean;
  reasons: string[];
};

/** What `/api/mod/landing-spotlight/resolve` returns. */
export type ResolvedSpotlight =
  | (ResolvedEntity & {
      kind: 'model';
      entityType: 'Model';
      modelVersionId: number | null;
      type: ModelType;
      /** The images the write accepts as this model's cover, without the ones withheld from the caller. */
      coverCandidates: SpotlightImage[];
    })
  | (ResolvedEntity & {
      kind: 'song';
      entityType: 'Image';
      type: 'Song' | 'Image' | 'Video';
      songCover: SpotlightImage | null;
    })
  | { kind: 'article'; id: number; title: string; eligible: boolean; reasons: string[] };

/** One Music hero tile as `image.getSpotlightSongs` returns it; the client reads the song through the image feed. */
export type SongSpotlightItem = {
  id: number;
  title: string;
  hook: string | null;
  songId: number;
};

/** One hero tile as `model.getLanding` returns it. */
export type LandingSpotlightItem = {
  id: number;
  title: string;
  hook: string | null;
  isLaunch: boolean;
  model: { id: number; name: string; type: ModelType };
  /** The row's version, else the model's first published version in its version order: what "Open in generator" opens. */
  modelVersionId: number | null;
  article: { id: number; title: string } | null;
  cover: {
    id: number;
    url: string;
    type: MediaType;
    nsfwLevel: number;
    width: number | null;
    height: number | null;
    hash: string | null;
  };
};
