import { NotificationCategory } from '@civitai/notifications';
import { sql } from 'kysely';
import { csamBlockedForSql } from '@civitai/shared/retracted-media-tier';
import { notOwnerWrittenSql } from '@civitai/shared/minor-review-activity';
import { z } from 'zod';
import { dbRead, dbWrite } from './db';
import { refundAppealFee } from './image-moderation-effects';
import { recordModActivity } from './mod-activity';
import { getNotifications } from './notifications';
import { parseForm } from './query';
import { checkedResolutionReason, resolutionReasonFields } from './resolution-reason';

/** Pending appeals whose entity was deleted before review; no entity-driven queue shows them. */

export type RemovedAppealDecision = 'Approved' | 'Rejected' | 'OwnerDeleted';

// Duplicated from the main app's OrphanedAppealOutcome / OrphanedAppealReason
// (src/shared/utils/appeal.ts), whose notification copy reads them; keep in sync.
const OUTCOME = {
  Approved: 'reviewed-approved',
  Rejected: 'reviewed-rejected',
  OwnerDeleted: 'closed-owner-deleted',
} as const satisfies Record<RemovedAppealDecision, string>;
const DELETED_BY_OWNER = 'deleted-by-owner';

const MESSAGE_MAX = 1000;
const reasonFields = z.object(resolutionReasonFields);

/**
 * The verdict, reason, note and message to the user of a removed-appeal ruling form: one rule for the
 * queue and for the ticket, or the message to show instead. Any verdict but Approved is a rejection.
 */
export function parseRemovedAppealRuling(form: FormData):
  | {
      status: 'Approved' | 'Rejected';
      resolvedReason: string;
      internalNotes: string | undefined;
      resolvedMessage: string | undefined;
    }
  | string {
  const status = form.get('status') === 'Approved' ? 'Approved' : 'Rejected';
  const resolvedMessage =
    String(form.get('resolvedMessage') ?? '')
      .trim()
      .slice(0, MESSAGE_MAX) || undefined;
  const input = parseForm(reasonFields, form);
  const reason =
    typeof input === 'string' ? input : checkedResolutionReason('appeal', status, input);
  return typeof reason === 'string' ? reason : { status, resolvedMessage, ...reason };
}

// The owners and images the main app's getAppealExcludedIds (src/server/services/report.service.ts)
// excludes from appeals are left out here, listed or decided; keep the two in step.
export const appealExcluded = sql<boolean>`(
  EXISTS (SELECT 1 FROM "CsamReport" cr WHERE cr."userId" = a."userId")
  OR EXISTS (
    SELECT 1 FROM "UserReport" ur JOIN "Report" r ON r.id = ur."reportId"
    WHERE ur."userId" = a."userId" AND r.reason = 'CSAM'
  )
  OR EXISTS (SELECT 1 FROM "Image" o WHERE o."userId" = a."userId" AND ${sql.raw(
    csamBlockedForSql('o')
  )})
  OR (a."entityType" = 'Image' AND a."entityId"::text IN (
    SELECT CASE jsonb_typeof(e) WHEN 'object' THEN e->>'id' ELSE e#>>'{}' END
    FROM "CsamReport" cr, jsonb_array_elements(cr.images) e
  ))
)`;

const pendingRemoved = () =>
  dbRead
    .selectFrom('Appeal as a')
    .where('a.status', '=', 'Pending')
    .where('a.entityRemovedAt', 'is not', null)
    .where(sql<boolean>`NOT ${appealExcluded}`);

export async function countRemovedAppeals(): Promise<number> {
  const row = await pendingRemoved()
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .executeTakeFirst();
  return Number(row?.count ?? 0);
}

/**
 * `withheld` answers which of the listed songs this moderator may not be shown
 * (`restrictedImageAccess`): those rows carry no song, only `songWithheld`.
 */
export async function getRemovedAppeals({
  limit,
  withheld,
  appealId,
}: {
  limit: number;
  /** Only this appeal, under the same exclusions. */
  appealId?: number;
  withheld: (imageIds: number[]) => Promise<Iterable<number>>;
}) {
  const rows = await pendingRemoved()
    .leftJoin('User as u', 'u.id', 'a.userId')
    // A song still on file, which the page plays. Any other row stays text only.
    .leftJoin('Image as song', (join) =>
      join
        .onRef('song.id', '=', 'a.entityId')
        .on('a.entityType', '=', 'Image')
        .on('song.type', '=', 'audio')
    )
    .select([
      'song.id as songId',
      'song.url as songUrl',
      'a.id',
      'a.userId',
      'u.username',
      'a.entityType',
      'a.entityId',
      'a.appealMessage',
      'a.createdAt',
      'a.entityRemovedAt',
      'a.buzzTransactionId',
    ])
    .$if(appealId != null, (qb) => qb.where('a.id', '=', appealId!))
    .orderBy('a.entityRemovedAt', 'asc')
    .orderBy('a.id', 'asc')
    .limit(limit + 1)
    .execute();
  const page = rows.slice(0, limit);
  const songIds = page.flatMap((r) => (r.songId != null ? [r.songId] : []));
  const withheldSongs = new Set(songIds.length ? await withheld(songIds) : []);

  const history = page.length
    ? await dbRead
        .selectFrom('ModActivity')
        .select(['entityType', 'entityId', 'activity', 'userId', 'createdAt'])
        .select(sql<boolean>`NOT ${sql.raw(notOwnerWrittenSql('"ModActivity"'))}`.as('byOwner'))
        .where('entityId', 'in', [...new Set(page.map((r) => r.entityId))])
        .where('entityType', 'in', [...new Set(page.map((r) => r.entityType.toLowerCase()))])
        .orderBy('createdAt', 'asc')
        .execute()
    : [];

  return {
    hasMore: rows.length > limit,
    items: page.map(({ buzzTransactionId, songId, songUrl, ...row }) => ({
      ...row,
      song:
        songId != null && songUrl && !withheldSongs.has(songId)
          ? { id: songId, url: songUrl }
          : null,
      songWithheld: songId != null && withheldSongs.has(songId),
      hasFee: buzzTransactionId != null,
      history: history
        .filter((h) => h.entityId === row.entityId && h.entityType === row.entityType.toLowerCase())
        .map((h) => ({
          activity: h.activity,
          moderatorId: h.byOwner ? null : h.userId,
          byOwner: h.byOwner,
          at: h.createdAt,
        })),
    })),
  };
}

/**
 * Decides one removed-before-review appeal. Null when it is no longer Pending (another moderator
 * decided it) or is not a removed one (its entity's own queue owns it).
 */
export async function resolveRemovedAppeal({
  appealId,
  decision,
  resolvedReason,
  internalNotes,
  resolvedMessage,
  moderatorId,
}: {
  appealId: number;
  decision: RemovedAppealDecision;
  resolvedReason?: string;
  internalNotes?: string;
  resolvedMessage?: string;
  moderatorId: number;
}): Promise<{ refunded: boolean; refundFailed: boolean } | null> {
  const appeal = await dbWrite
    .updateTable('Appeal as a')
    .set({
      status: decision === 'OwnerDeleted' ? 'Void' : decision,
      resolvedBy: moderatorId,
      resolvedAt: new Date(),
      resolvedMessage: resolvedMessage ?? null,
      resolvedReason: decision === 'OwnerDeleted' ? DELETED_BY_OWNER : resolvedReason ?? null,
      internalNotes: internalNotes ?? null,
    })
    .where('a.id', '=', appealId)
    .where('a.status', '=', 'Pending')
    .where('a.entityRemovedAt', 'is not', null)
    .where(sql<boolean>`NOT ${appealExcluded}`)
    .returning(['id', 'userId', 'entityType', 'entityId', 'buzzTransactionId'])
    .executeTakeFirst();
  if (!appeal) return null;

  const owesRefund = decision !== 'Rejected' && appeal.buzzTransactionId != null;
  const refunded =
    owesRefund &&
    (await refundAppealFee({
      id: appeal.id,
      buzzTransactionId: appeal.buzzTransactionId,
      entityType: appeal.entityType,
      entityId: appeal.entityId,
    }));

  const outcome = OUTCOME[decision];
  try {
    await getNotifications().createNotification({
      userId: appeal.userId,
      type: 'entity-appeal-content-removed',
      category: NotificationCategory.Moderation,
      // The worker drops a repeated key; the sweep already sent this appeal's "under-review" notice.
      key: `entity-appeal-content-removed:${appeal.id}:${outcome}`,
      details: {
        entityType: appeal.entityType,
        entityId: appeal.entityId,
        outcome,
        refunded,
        ...(resolvedMessage ? { resolvedMessage } : {}),
      },
    });
  } catch {
    // onFailure already logged; best-effort.
  }

  await recordModActivity({
    userId: moderatorId,
    entityType: appeal.entityType.toLowerCase(),
    entityId: appeal.entityId,
    activity: 'resolveAppeal',
  });
  return { refunded, refundFailed: owesRefund && !refunded };
}
