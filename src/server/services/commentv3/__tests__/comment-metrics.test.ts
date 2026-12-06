import { describe, expect, it } from 'vitest';
import { emitCommentMetricDeltas } from '~/server/services/commentv3/comment-metrics';

type Sent = { entityId: number; userId: number; amount: number };

/**
 * The metric pipeline's count per image: it keeps one event per (entity, metric, userId, second),
 * and every event below is sent in the same second, so a second event on the same key replaces the
 * first.
 */
async function pipelineTotals(changes: Parameters<typeof emitCommentMetricDeltas>[0]) {
  const kept = new Map<string, Sent>();
  await emitCommentMetricDeltas(changes, async ({ entityId, userId, amount }) => {
    kept.set(`${entityId}:${userId}`, { entityId, userId, amount });
  });
  const totals: Record<number, number> = {};
  for (const { entityId, amount } of kept.values())
    totals[entityId] = (totals[entityId] ?? 0) + amount;
  return totals;
}

describe('emitCommentMetricDeltas', () => {
  it('counts two top-level comments by one author removed in one transaction as 2', async () => {
    expect(
      await pipelineTotals([
        { entityType: 'image', entityId: 5, userId: 7, delta: -1 },
        { entityType: 'image', entityId: 5, userId: 7, delta: -1 },
        { entityType: 'image', entityId: 5, userId: 8, delta: -1 },
      ])
    ).toEqual({ 5: -3 });
  });

  it('moves the count from the source image to the target, and ignores other sections', async () => {
    expect(
      await pipelineTotals([
        { entityType: 'image', entityId: 1, userId: 7, delta: -1 },
        { entityType: 'image', entityId: 2, userId: 7, delta: 1 },
        { entityType: 'post', entityId: 3, userId: 7, delta: -1 },
      ])
    ).toEqual({ 1: -1, 2: 1 });
  });
});
