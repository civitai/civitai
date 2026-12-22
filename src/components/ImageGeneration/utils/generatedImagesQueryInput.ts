import type { GenerationFilterSchema } from '~/providers/FiltersProvider';
import { GenerationReactType, GenerationSort } from '~/server/common/enums';
import type { GeneratedImagesQuerySchema } from '~/server/schema/orchestrator/workflows.schema';
import { WORKFLOW_TAGS } from '~/shared/constants/generation.constants';

/** The generator Queue's own input: Queue, Feed, their lightbox and the queue counter share it. */
export const GENERATOR_QUEUE_INPUT = {
  excludeAppWorkflows: true,
} satisfies GeneratedImagesQuerySchema;

/** The stored generation filters of a viewer who never changed them. */
export const DEFAULT_GENERATION_FILTERS: GenerationFilterSchema = { sort: GenerationSort.Newest };

export type GeneratedImagesQueryOptions = { includeTags?: boolean; ignoreFilters?: boolean };

/** The workflow tags a marker filter keeps. */
export function markerTagsFor(marker: GenerationFilterSchema['marker']): string[] {
  switch (marker) {
    case GenerationReactType.Favorited:
      return [WORKFLOW_TAGS.FAVORITE];
    case GenerationReactType.Liked:
      return [WORKFLOW_TAGS.FEEDBACK.LIKED];
    case GenerationReactType.Disliked:
      return [WORKFLOW_TAGS.FEEDBACK.DISLIKED];
    default:
      return [];
  }
}

/** The tags `queryGeneratedImages` filters on, for these filters and the caller's own tags. */
export function queryTagsFor(
  filters: GenerationFilterSchema,
  markerTags: string[],
  input?: GeneratedImagesQuerySchema,
  options?: GeneratedImagesQueryOptions
): string[] {
  const tags = [
    WORKFLOW_TAGS.GENERATION,
    ...(options?.includeTags === false ? [] : [...markerTags, ...(filters.tags ?? [])]),
    ...(input?.tags ?? []),
  ];
  if (filters.baseModel) tags.push(filters.baseModel);
  if (filters.processType) tags.push(filters.processType);
  return tags;
}

/** The `queryGeneratedImages` input for `input` under `filters`, given its tags. */
export function queryInputFor(
  filters: GenerationFilterSchema,
  tags: string[],
  input?: GeneratedImagesQuerySchema
) {
  return {
    ...input,
    ascending: filters.sort === GenerationSort.Oldest,
    tags,
    fromDate: filters.fromDate,
    // The queue's date filter wins; otherwise the caller's own bound (the picker's, which ignores
    // the queue's filters).
    toDate: filters.toDate ?? input?.toDate,
    excludeFailed: filters.excludeFailed,
  } satisfies GeneratedImagesQuerySchema;
}

/**
 * The generator Queue's first-page input for a viewer with the default filters. The server builds
 * the early request from it (`generatorQueueEarlyScript`), and the client adopts that request only
 * when its own input, built by `useGeneratedImagesQueryInput`, has the same key.
 */
export function defaultGeneratorQueueInput() {
  const filters = DEFAULT_GENERATION_FILTERS;
  const tags = queryTagsFor(filters, markerTagsFor(filters.marker), GENERATOR_QUEUE_INPUT);
  return queryInputFor(filters, tags, GENERATOR_QUEUE_INPUT);
}
