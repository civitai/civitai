import { dbRead } from '~/server/db/client';

/** The latest approved publish request's row, as {@link latestApprovedRequest} reads it. */
export type LatestApprovedRequest = {
  id: string;
  slug: string;
  version: string;
  bundleKey: string;
  commitSha: string;
  submittedAt: Date;
};

/**
 * The app block's latest APPROVED publish request that names a build-repo commit (the sha the
 * platform wrote on approve, never a branch head), or `null`. Newest review first, then newest
 * submit. The one definition of "the latest approved build" (fork start, the fork backfill, a
 * staff platform update's base, the "Work on this app" target). `db` defaults to the replica.
 */
export async function latestApprovedRequest(
  appBlockId: string,
  db: Pick<typeof dbRead, 'appBlockPublishRequest'> = dbRead
): Promise<LatestApprovedRequest | null> {
  const approved = await db.appBlockPublishRequest.findFirst({
    where: { appBlockId, status: 'approved', forgejoCommitSha: { not: null } },
    orderBy: [{ reviewedAt: 'desc' }, { submittedAt: 'desc' }],
    select: {
      id: true,
      slug: true,
      version: true,
      bundleKey: true,
      forgejoCommitSha: true,
      submittedAt: true,
    },
  });
  if (!approved?.forgejoCommitSha) return null;
  return {
    id: approved.id,
    slug: approved.slug,
    version: approved.version,
    bundleKey: approved.bundleKey,
    commitSha: approved.forgejoCommitSha,
    submittedAt: approved.submittedAt,
  };
}

/** {@link latestApprovedRequest}'s commit and version, or `null`. */
export async function latestApprovedBuild(
  appBlockId: string
): Promise<{ commitSha: string; version: string } | null> {
  const approved = await latestApprovedRequest(appBlockId);
  return approved ? { commitSha: approved.commitSha, version: approved.version } : null;
}

/** {@link latestApprovedBuild}'s commit, or `null`. */
export async function latestApprovedCommitSha(appBlockId: string): Promise<string | null> {
  return (await latestApprovedRequest(appBlockId))?.commitSha ?? null;
}
