import { logToAxiom, safeError } from '~/server/logging/client';
import { updateEntityMetricDetached } from '~/server/utils/metric-helpers';

/** A top-level comment entering (+1) or leaving (-1) a section, credited to its author. */
export type CommentMetricChange = {
  entityType: string;
  entityId: number;
  userId: number;
  delta: number;
};

export type CommentMetricEmit = (input: {
  entityType: 'Image';
  entityId: number;
  metricType: 'Comment';
  amount: number;
  userId: number;
}) => Promise<unknown>;

/**
 * Sends the image `Comment` metric deltas for top-level comments that left or entered an image's
 * section, after the write commits. One event per (image, author) carrying the summed delta: the
 * metric pipeline keeps one event per (entity, metric, userId, second), so one event per comment
 * from the same transaction would collapse into one. Credited to the author, as the create's +1 is.
 * Never rejects.
 */
export async function emitCommentMetricDeltas(
  changes: CommentMetricChange[],
  emit: CommentMetricEmit = updateEntityMetricDetached
) {
  const sums = new Map<string, { entityId: number; userId: number; amount: number }>();
  for (const { entityType, entityId, userId, delta } of changes) {
    if (entityType !== 'image') continue;
    const key = `${entityId}:${userId}`;
    const sum = sums.get(key) ?? { entityId, userId, amount: 0 };
    sum.amount += delta;
    sums.set(key, sum);
  }
  await Promise.all(
    [...sums.values()]
      .filter((s) => s.amount !== 0)
      .map((s) =>
        emit({ entityType: 'Image', metricType: 'Comment', ...s }).catch((e) =>
          logToAxiom({
            type: 'error',
            name: 'comment-metric',
            message: 'Committed, but sending the image comment metric failed',
            details: { error: safeError(e) },
            payload: s,
          })
        )
      )
  );
}
