import { metricUpdateQueue } from '~/server/metrics/base.metrics';
import { addToQueue } from '~/server/redis/queues';

type Section = { entityType: string; entityId: number };

export type CountProcessors = Partial<
  Record<string, { queueUpdate(ids: number[]): Promise<unknown> }>
>;

// Each is the entity type and the lowercased name of the metric processor that counts its comments.
export const countedKinds = ['article', 'post', 'model', 'bounty', 'model3d'];
// The queue key, not the metric processors: importing those closes an import cycle.
const countProcessors: CountProcessors = Object.fromEntries(
  countedKinds.map((kind) => [
    kind,
    { queueUpdate: (ids: number[]) => addToQueue(metricUpdateQueue(kind), ids) },
  ])
);

/** Queues each section's comment count for its next metric run, on the kinds that keep one. */
export async function refreshCommentCounts(
  sections: Section[],
  processors: CountProcessors = countProcessors
) {
  const idsByKind = new Map<string, Set<number>>();
  for (const { entityType, entityId } of sections)
    idsByKind.set(entityType, (idsByKind.get(entityType) ?? new Set()).add(entityId));
  for (const [kind, ids] of idsByKind) await processors[kind]?.queueUpdate([...ids]);
}
