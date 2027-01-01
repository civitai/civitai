import { sql } from '@civitai/db/kysely';
import {
  appealInQueueHref,
  appealQueuePath,
  classifyAppeal,
  type AppealKind,
  type AppealLinkNotice,
} from '$lib/tickets/appeals';
import { songOrOwnCoverText } from './audio-review-count';
import { dbRead } from './db';
import { holdsCsamReview } from './held-media';
import { appealExcluded } from './removed-appeals.service';
import { restrictedImageAccess } from './retracted-media';

export type LinkedAppeal = {
  id: number;
  kind: AppealKind;
  /** The queue that decides it, which is also the page whose grant it is read under. */
  path: string;
  /** This appeal opened in that queue. */
  href: string;
  entityId: number;
  status: string;
  resolvedAt: Date | null;
};

/** The appeal and its queue. Null when there is no such appeal, or no queue shows it. */
export async function readLinkedAppeal(appealId: number): Promise<LinkedAppeal | null> {
  const row = await dbRead
    .selectFrom('Appeal')
    .select(['id', 'entityType', 'entityId', 'status', 'resolvedAt', 'entityRemovedAt', 'category'])
    .where('id', '=', appealId)
    .executeTakeFirst();
  if (!row) return null;

  let kind = classifyAppeal(row);
  if (kind === 'image') {
    const song = await dbRead
      .selectFrom('Image as i')
      .select('i.id')
      .where('i.id', '=', row.entityId)
      .where(sql<boolean>`${sql.raw(songOrOwnCoverText('i'))}`)
      .executeTakeFirst();
    kind = classifyAppeal(row, !!song);
  }
  const path = kind && appealQueuePath(kind, row.category);
  const href = kind && appealInQueueHref(kind, row.category, row.id);
  if (!kind || !path || !href) return null;
  return {
    id: row.id,
    kind,
    path,
    href,
    entityId: row.entityId,
    status: row.status,
    resolvedAt: row.resolvedAt,
  };
}

/** Whether the queue would keep this appeal, or its image, from the viewer. */
async function hiddenFrom(appeal: LinkedAppeal, user: App.Locals['user'] | undefined) {
  if (appeal.kind === 'removed') {
    const shown = await dbRead
      .selectFrom('Appeal as a')
      .select('a.id')
      .where('a.id', '=', appeal.id)
      .where(sql<boolean>`NOT ${appealExcluded}`)
      .executeTakeFirst();
    return !shown;
  }
  if (appeal.kind === 'image' || appeal.kind === 'song') {
    const { kept } = await restrictedImageAccess([appeal.entityId], {
      csamReview: holdsCsamReview(user),
    });
    return kept.has(appeal.entityId);
  }
  return false;
}

/**
 * The appeal a `?appeal=` link names, opened in the queue at `path` through `open`, the queue's own
 * read narrowed to that appeal. `row` is null with a `notice` when it cannot be opened: decided, or
 * unavailable, which never says why (another queue's, excluded, withheld, or no such appeal).
 */
export async function openLinkedAppeal<T>(
  appealId: number,
  path: string,
  user: App.Locals['user'] | undefined,
  open: (appeal: LinkedAppeal) => Promise<T | null | undefined>
): Promise<{ row: T; notice: null } | { row: null; notice: AppealLinkNotice }> {
  const unavailable = { row: null, notice: { id: appealId, state: 'unavailable' as const } };
  const appeal = await readLinkedAppeal(appealId);
  if (!appeal || appeal.path !== path) return unavailable;
  if (appeal.status !== 'Pending') {
    if (await hiddenFrom(appeal, user)) return unavailable;
    const { status, resolvedAt: at } = appeal;
    return { row: null, notice: { id: appealId, state: 'decided', status, at } };
  }
  const row = await open(appeal);
  return row ? { row, notice: null } : unavailable;
}
