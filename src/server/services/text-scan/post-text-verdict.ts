import type { Prisma } from '@prisma/client';
import { removeTags } from '~/utils/string-helpers';

type PostText = { title: string | null; detail: string | null };

/**
 * Whether an edit leaves the old verdict covering text it never read: the title or the detail's
 * text changed, trimmed as the scan composes them. An edit that empties both is left alone, so the
 * rescan's too-short path can clear the old verdict, which it only does to a Succeeded row.
 */
export function postScannedTextChanged(before: PostText, after: PostText) {
  const scanned = (p: PostText) => [
    (p.title ?? '').trim(),
    (p.detail ? removeTags(p.detail) : '').trim(),
  ];
  const [a, b] = [scanned(before), scanned(after)];
  if (!b[0] && !b[1]) return false;
  return a[0] !== b[0] || a[1] !== b[1];
}

/**
 * Marks the post's verdict Pending in the edit's own transaction, so the old verdict never vouches
 * for the new text, even when the background rescan never runs (the retry cron picks the row up
 * after its Pending timeout). Clearing the workflow makes a late callback for the old text stale.
 */
export async function markPostTextVerdictStale(tx: Prisma.TransactionClient, postId: number) {
  await tx.$executeRaw`
    UPDATE "EntityModeration" SET status = 'Pending', "workflowId" = NULL, "updatedAt" = now()
    WHERE "entityType" = 'Post' AND "entityId" = ${postId} AND status = 'Succeeded'`;
}
