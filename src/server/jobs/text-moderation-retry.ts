import { dbRead, dbWrite } from '~/server/db/client';
import { createJob } from '~/server/jobs/job';
import {
  TEXT_MODERATION_PENDING_TIMEOUT_MINUTES,
  TEXT_MODERATION_RETRY_LIMIT,
  TEXT_MODERATION_RETRY_STATUSES,
  TEXT_MODERATION_UNSENT_PENDING_TIMEOUT_MINUTES,
} from '~/server/jobs/text-moderation-retry.constants';
import { logToAxiom } from '~/server/logging/client';
import {
  getModerationAdapter,
  getSupportedModerationEntityTypes,
} from '~/server/services/moderation-adapters';
import { unaskableServiceDealReviewTypes } from '~/server/services/service-deal-review-moderation.adapter';
import {
  TEXT_SCAN_ENTITY_GONE,
  TEXT_SCAN_ENTITY_NOT_PUBLIC,
} from '~/server/services/text-scan/route';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import { EntityModerationStatus } from '~/shared/utils/prisma/enums';
import { decreaseDate } from '~/utils/date-helpers';

const TEXT_MODERATION_RETRY_DELAY_MINUTES = 60; // 1 hour for terminal failures

export { TEXT_MODERATION_PENDING_TIMEOUT_MINUTES, TEXT_MODERATION_RETRY_LIMIT };
const FETCH_LIMIT = 500; // max rows pulled per job tick
const SUBMIT_CONCURRENCY = 5; // parallel orchestrator submissions

/** The types whose adapter is off for every entity; an adapter that throws leaves its type in. */
async function darkEntityTypes() {
  const types = getSupportedModerationEntityTypes();
  const dark = await Promise.all(
    types.map((type) =>
      (getModerationAdapter(type)?.isDarkForAll?.() ?? Promise.resolve(false)).catch(() => false)
    )
  );
  return types.filter((_, i) => dark[i]);
}

export const retryFailedTextModeration = createJob(
  'retry-failed-text-moderation',
  '*/15 * * * *',
  async () => {
    const now = new Date();
    const retryBefore = decreaseDate(now, TEXT_MODERATION_RETRY_DELAY_MINUTES, 'minutes');
    const pendingTimeoutBefore = decreaseDate(
      now,
      TEXT_MODERATION_PENDING_TIMEOUT_MINUTES,
      'minutes'
    );
    const unsentPendingBefore = decreaseDate(
      now,
      TEXT_MODERATION_UNSENT_PENDING_TIMEOUT_MINUTES,
      'minutes'
    );

    // Review text is left out while its scan cannot ask every label: a refused submit spends a
    // retry, and the row would drop out for good. Left out of the query, not dropped after it, or
    // those untouched oldest rows would fill every batch ahead of other types.
    const unaskable = await unaskableServiceDealReviewTypes();
    if (unaskable.length)
      logToAxiom({
        name: 'retry-failed-text-moderation',
        type: 'warning',
        message: 'review text scan cannot ask every required label; rows left for a later run',
        payload: { entityTypes: unaskable },
      });

    // Dark types too, for the same reason; the per-entity check below still drops the rest.
    const leftOut = [...unaskable, ...(await darkEntityTypes())];

    const rows = await dbRead.entityModeration.findMany({
      where: {
        ...(leftOut.length ? { entityType: { notIn: leftOut } } : {}),
        retryCount: { lt: TEXT_MODERATION_RETRY_LIMIT },
        OR: [
          {
            status: { in: TEXT_MODERATION_RETRY_STATUSES },
            updatedAt: { lte: retryBefore },
          },
          {
            // Pending rows whose callback never arrived (stuck in flight)
            status: EntityModerationStatus.Pending,
            workflowId: { not: null },
            updatedAt: { lte: pendingTimeoutBefore },
          },
          {
            status: EntityModerationStatus.Pending,
            workflowId: null,
            updatedAt: { lte: unsentPendingBefore },
          },
        ],
      },
      select: { id: true, entityType: true, entityId: true, status: true },
      orderBy: { updatedAt: 'asc' },
      take: FETCH_LIMIT,
    });

    if (!rows.length)
      return { processed: 0, retried: 0, missing: 0, notPublic: 0, errors: 0, skipped: 0 };

    // Group by entityType so we can bulk-fetch content per type
    const byType = new Map<
      string,
      { id: number; entityId: number; status: EntityModerationStatus }[]
    >();
    for (const row of rows) {
      const list = byType.get(row.entityType) ?? [];
      list.push({ id: row.id, entityId: row.entityId, status: row.status });
      byType.set(row.entityType, list);
    }

    // Drop rows whose adapter is currently dark, BEFORE anything is spent on them. A
    // declined submit looks exactly like a failed one, so leaving them in would burn
    // their retry budget against a feature that never ran and then exclude them from
    // the selection permanently — including after the flag comes back on.
    let skipped = 0;
    for (const [entityType, items] of byType) {
      const isEnabled = getModerationAdapter(entityType)?.isEnabled;
      if (!isEnabled) continue;

      const active: typeof items = [];
      for (const item of items) {
        if (await isEnabled({ entityId: item.entityId })) active.push(item);
        else skipped++;
      }

      if (active.length) byType.set(entityType, active);
      else byType.delete(entityType);
    }

    // Pre-increment retryCount on Pending-timeout rows. Terminal-failure rows
    // (Failed/Expired/Canceled) had their retryCount bumped by
    // `recordEntityModerationFailure` when the callback arrived, so they
    // already count against the cap. Pending-timeout rows never received a
    // callback, so without this bump they would retry indefinitely.
    const pendingIds = [...byType.values()]
      .flat()
      .filter((r) => r.status === EntityModerationStatus.Pending)
      .map((r) => r.id);
    if (pendingIds.length) {
      await dbWrite.entityModeration.updateMany({
        where: { id: { in: pendingIds } },
        data: { retryCount: { increment: 1 } },
      });
    }

    let retried = 0;
    let missing = 0;
    let notPublic = 0;
    let errors = 0;
    const missingRowIds: number[] = [];
    const notPublicRowIds: number[] = [];

    for (const [entityType, items] of byType) {
      const adapter = getModerationAdapter(entityType);
      if (!adapter) {
        // Unknown entityType — likely a row left over after an entity was
        // removed from the adapter registry. Log loudly and skip.
        errors += items.length;
        logToAxiom({
          name: 'retry-failed-text-moderation',
          type: 'error',
          message: `no moderation adapter registered for entityType: ${entityType}`,
          entityType,
          count: items.length,
        });
        continue;
      }

      let contentMap: Map<number, string>;
      try {
        contentMap = await adapter.resolveContent(items.map((x) => x.entityId));
      } catch (error) {
        errors += items.length;
        logToAxiom({
          name: 'retry-failed-text-moderation',
          type: 'error',
          message: `Bulk content resolve failed: ${(error as Error).message}`,
          entityType,
          count: items.length,
        });
        continue;
      }

      const submissions = items.map((item) => async () => {
        const content = contentMap.get(item.entityId);
        if (content == null) {
          // Resolver omitted this entity: it is gone, or (for wildcards) the
          // category is now empty. The EntityModeration row points at nothing.
          missingRowIds.push(item.id);
          missing++;
          return;
        }

        try {
          const workflow = await adapter.submit({ entityId: item.entityId, content });
          if (workflow === TEXT_SCAN_ENTITY_GONE) {
            missingRowIds.push(item.id);
            missing++;
          } else if (workflow === TEXT_SCAN_ENTITY_NOT_PUBLIC) {
            notPublicRowIds.push(item.id);
            notPublic++;
          } else if (workflow?.id) retried++;
          else errors++;
        } catch (error) {
          errors++;
          logToAxiom({
            name: 'retry-failed-text-moderation',
            type: 'error',
            message: (error as Error).message,
            entityType,
            entityId: item.entityId,
          });
        }
      });

      await limitConcurrency(submissions, SUBMIT_CONCURRENCY);
    }

    if (missingRowIds.length) {
      await dbWrite.entityModeration.deleteMany({ where: { id: { in: missingRowIds } } });
    }
    // Kept, not deleted: a rating floor reads the stored verdict whatever the row's status. Failed,
    // not Pending, so the publish rescan is not deduped as already in flight; it re-arms the row.
    if (notPublicRowIds.length) {
      await dbWrite.entityModeration.updateMany({
        where: { id: { in: notPublicRowIds } },
        data: { retryCount: TEXT_MODERATION_RETRY_LIMIT, status: EntityModerationStatus.Failed },
      });
    }

    return { processed: rows.length, retried, missing, notPublic, errors, skipped };
  }
);
