import { sql } from 'kysely';

/**
 * The audit rows for one request to a tool that sends images out: one per requested image, refused
 * ones included and already settled. A tool's table needs a `refused` status to use it. Every row counts toward the tool's
 * limits, so a refused id costs the same as a sent one.
 */
export function auditRows<T extends object>(
  requested: { imageId: number; refused: boolean }[],
  columns: T
) {
  return requested.map(({ imageId, refused }) => ({
    ...columns,
    image_id: imageId,
    ...(refused && { status: 'refused' as const, completed_at: sql<Date>`now()` }),
  }));
}
