import * as z from 'zod';
import { baseQuerySchema } from '~/server/schema/base.schema';
import { baseModelKeys } from '@civitai/shared/basemodel2';
import { MediaType } from '~/shared/utils/prisma/enums';

export const SEMANTIC_QUERY_MAX_LENGTH = 500;
export const SEMANTIC_SEARCH_PAGE_SIZE = 50;
export const SEMANTIC_STEER_MAX_LENGTH = 200;
export const MAX_SEARCH_MODEL_VERSIONS = 20;

/** Surfaces whose searches the search metrics label apart (`source`), for their own p95 and hit rate. */
export const SEMANTIC_SEARCH_SOURCES = ['similar-tab'] as const;
export type SemanticSearchSource = (typeof SEMANTIC_SEARCH_SOURCES)[number];

/**
 * The query as typed: the service's spelling correction is skipped ("Search instead for"). The text
 * is still audited as any query is.
 */
export const semanticSpellcheckField = z.literal(false).optional();

/** The images feed's filters, as both the feed search and the upload search take them. */
const feedFilterFields = {
  // Room for whatever the images feed can select: its filters carry into the search unchanged.
  tagIds: z.number().int().array().max(100).optional(),
  // By name, as the image search URLs and pickers carry them; resolved to ids on the server.
  tagNames: z.string().trim().min(1).array().max(20).optional(),
  excludedTagIds: z.number().int().array().max(50).optional(),
  baseModels: z.string().array().max(baseModelKeys.length).optional(),
  // Images made with any of these model versions (behind `imageSearchResources`).
  modelVersionIds: z.number().int().positive().array().max(MAX_SEARCH_MODEL_VERSIONS).optional(),
  types: z.enum(MediaType).array().optional(),
  usernames: z.string().trim().min(1).array().max(20).optional(),
  // The images feed's `?userId=`, as it filters by id.
  userIds: z.number().int().positive().array().max(20).optional(),
  // Bounds on `sortAt`, the publish time for a published image.
  postedAfter: z.coerce.date().optional(),
  postedBefore: z.coerce.date().optional(),
  // The feed's "Made On-site": generated here, as the feed judges it from the image's meta.
  fromPlatform: z.boolean().optional(),
  withMeta: z.boolean().optional(),
};

export type SemanticImageSearchInput = z.infer<typeof semanticImageSearchSchema>;
export const semanticImageSearchSchema = baseQuerySchema
  .extend({
    query: z.string().trim().max(SEMANTIC_QUERY_MAX_LENGTH).optional(),
    spellcheck: semanticSpellcheckField,
    // "More like this": the image whose vector is the query.
    imageId: z.number().int().positive().optional(),
    // "More like this" without the viewer's own images (results only, never the source image).
    excludeOwn: z.boolean().optional(),
    // "More like this" only: the closest matches carrying this tag first (behind `moreLikeThisSteer`).
    preferTagIds: z.number().int().positive().array().max(1).optional(),
    // "More like this" only: typed text the results move toward / away from (behind `moreLikeThisText`).
    steerText: z.string().trim().min(1).max(SEMANTIC_STEER_MAX_LENGTH).optional(),
    steerNotText: z.string().trim().min(1).max(SEMANTIC_STEER_MAX_LENGTH).optional(),
    ...feedFilterFields,
    includeProfilePictures: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).default(SEMANTIC_SEARCH_PAGE_SIZE),
    // Offset into the ranked candidate list.
    cursor: z.number().int().min(0).optional(),
    // newest: the best matches by similarity, newest first (text queries only; "more like this"
    // stays in similarity order). Absent or relevance: similarity order.
    sort: z.enum(['relevance', 'newest']).optional(),
    // The surface that asked, as a label on the search metrics only; it changes no result.
    source: z.enum(SEMANTIC_SEARCH_SOURCES).optional(),
  })
  .refine((x) => !!x.query || !!x.imageId, { message: 'Enter a query' })
  .refine((x) => !(x.steerText || x.steerNotText) || (!!x.imageId && !x.query), {
    message: 'Steering text applies to More like this only',
  });

/** A moderator case's public reference (apps/moderator `PUBLIC_REF_PATTERN`). */
const CASE_REF_PATTERN = /^TD-\d{2}-[0-9A-HJKMNP-TV-Z]{6}$/;
/**
 * Where a search upload came from, recorded with it: a site item, a case, or `none` (the uploader's
 * own image, which the search bar sends).
 */
export const searchUploadSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.enum(['image', 'post', 'modelVersion']),
    id: z.number().int().positive(),
  }),
  z.object({ kind: z.literal('case'), id: z.string().regex(CASE_REF_PATTERN) }),
  // The uploader's own image: the upload is recorded against the uploader.
  z.object({ kind: z.literal('none') }),
]);
export type SearchUploadSource = z.infer<typeof searchUploadSourceSchema>;
export const prepareImageSearchUploadSchema = z.object({
  uploadUrl: z.string().max(2048),
  source: searchUploadSourceSchema,
});
export const imageSearchUploadStatusSchema = z.object({ uploadId: z.string().uuid() });
export type ImageSearchUploadSearchInput = z.infer<typeof imageSearchUploadSearchSchema>;
export const imageSearchUploadSearchSchema = baseQuerySchema.extend({
  ...feedFilterFields,
  uploadId: z.string().uuid(),
  uploadUrl: z.string().max(2048),
  includeProfilePictures: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).default(SEMANTIC_SEARCH_PAGE_SIZE),
  cursor: z.number().int().min(0).optional(),
});

export type SemanticSearchFeedbackInput = z.infer<typeof semanticSearchFeedbackSchema>;
export const semanticSearchFeedbackSchema = z.object({
  rating: z.enum(['up', 'down']),
  comment: z.string().trim().max(2000).optional(),
  query: z.string().trim().max(SEMANTIC_QUERY_MAX_LENGTH).optional(),
  imageId: z.number().int().positive().optional(),
  filters: z.string().max(1000).optional(),
  resultCount: z.number().int().min(0).optional(),
  latencyMs: z.number().int().min(0).optional(),
});

/** How many similar images the image page's Similar tab shows. */
export const IMAGE_SIMILAR_LIMIT = 8;
// The image page's Similar tab: the image and the viewer's level; the limit is fixed.
export const getSimilarImagesSchema = baseQuerySchema.extend({
  imageId: z.number().int().positive(),
});
