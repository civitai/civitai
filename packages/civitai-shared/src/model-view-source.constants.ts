/**
 * Where a model page view came from. Sent as `details.source` on the `ModelView` event and counted
 * per day in ClickHouse `modelViewSources`. Stored by name: add values, never rename one.
 * apps/beacon-go/internal/beacon/schema.go holds the same list.
 */
export const MODEL_VIEW_SOURCES = [
  'external',
  'models',
  'search',
  'home',
  'media',
  'other-model',
  'profile',
  'collections',
  'articles',
  'generator',
  'notifications',
  'other',
] as const;

export type ModelViewSource = (typeof MODEL_VIEW_SOURCES)[number];

export function isModelViewSource(value: unknown): value is ModelViewSource {
  return (MODEL_VIEW_SOURCES as readonly unknown[]).includes(value);
}
