import { dbWrite } from '~/server/db/client';
import { ModelStatus } from '~/shared/utils/prisma/enums';
import type { ModelMeta } from '~/server/schema/model.schema';
import { trackModActivity } from '~/server/services/moderator.service';

type Client = Parameters<typeof trackModActivity>[2];

/**
 * Records a model unpublish that was a moderation action: one carrying a reason (only a moderator or
 * the system can give one), or a moderator taking down someone else's model without one. An owner's
 * own unpublish is not recorded, nor is one that kept a moderator's status in place (`preservedModStatus`):
 * that changes nothing, so it is not a new moderation action. Returns whether a row was written.
 */
export async function recordModelUnpublish(
  {
    modelId,
    ownerId,
    actorId,
    isModerator,
    reason,
    preservedModStatus,
  }: {
    modelId: number;
    ownerId: number;
    actorId: number;
    isModerator?: boolean;
    reason?: string | null;
    preservedModStatus?: boolean;
  },
  client: Client = dbWrite
) {
  if (preservedModStatus) return false;
  if (!reason && !(isModerator && actorId !== ownerId)) return false;
  await trackModActivity(
    actorId,
    {
      entityType: 'model',
      entityId: modelId,
      activity: 'unpublish',
      ...(reason ? { details: { reason } } : {}),
    },
    client
  );
  return true;
}

/**
 * Records a moderator putting an unpublished model back live. `priorMeta` is the model's meta before
 * the publish cleared its unpublish record; that record is kept in the row's details because the
 * publish erases the only other copy. `status` is the model's status after the publish: a future publish
 * date leaves it Scheduled, not live yet, so not a republish. Returns whether a row was written.
 */
export async function recordModelRepublish(
  {
    modelId,
    actorId,
    isModerator,
    republishing,
    status,
    priorMeta,
  }: {
    modelId: number;
    actorId: number;
    isModerator?: boolean;
    republishing: boolean;
    status: ModelStatus;
    priorMeta: ModelMeta | null;
  },
  client: Client = dbWrite
) {
  if (!isModerator || !republishing || status !== ModelStatus.Published) return false;
  const details: Record<string, string> = {};
  if (priorMeta?.unpublishedReason) details.priorReason = String(priorMeta.unpublishedReason);
  if (priorMeta?.unpublishedAt) details.priorUnpublishedAt = String(priorMeta.unpublishedAt);
  if (priorMeta?.unpublishedBy != null)
    details.priorUnpublishedBy = String(priorMeta.unpublishedBy);
  await trackModActivity(
    actorId,
    {
      entityType: 'model',
      entityId: modelId,
      activity: 'republish',
      ...(Object.keys(details).length ? { details } : {}),
    },
    client
  );
  return true;
}
