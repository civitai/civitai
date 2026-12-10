/**
 * The GitHub repository an app's OWNER linked, so a personal API key can submit the app from that
 * repository's GitHub Actions workflows (the `civitai/app-submit-action` Action) and from nowhere
 * else.
 *
 * WHY A LINK. App Blocks author actions refuse personal API keys (`appBlocksAuthorCredentialRefusal`),
 * because a key can be copied anywhere. The Action submits with one from a repository secret, so
 * the rule makes one exception: a submit whose GitHub Actions OIDC token (verified by
 * `verifyGithubActionsOidcToken`) comes from the repository the owner linked. A key used anywhere
 * else is refused, because only that repository's workflows can get such a token from GitHub.
 *
 * HOW A LINK IS MADE, so it is both VERIFIED and OWNER-CONTROLLED:
 *   1. A refused submit from GitHub Actions (no link yet, or a different repository) records the
 *      repository its verified token names as a PROPOSAL (Redis, 7 days). The ids come from a
 *      token GitHub signed, never from anything a client typed.
 *   2. The app's owner, signed in on the website (a browser session only, never a key or token),
 *      confirms that proposal by its repository id. Only then is the link stored.
 * Neither step alone links anything: a key holder can propose but not confirm, and the owner can
 * confirm only a repository a verified run named.
 *
 * WHAT IS STORED: GitHub's numeric repository id AND owner id (a name can be renamed or reused; a
 * transferred repository keeps its id but gets a new owner id, so both must match), plus the
 * `owner/repo` name for display. Columns `app_blocks.actions_repository_*`, manual-apply and
 * no-type (raw SQL only, here), like `app_block_publish_requests.actions_run_*`: until the
 * migration is applied no link can exist, so a personal key's submit is refused, and the edit page
 * says linking is not available yet.
 *
 * The earlier first-submit pin (`assertActionsRunRepositoryPinned`) still guards session and
 * `civitai login` submits; it is not owner-confirmed, so it never unlocks a personal key.
 */

import { TRPCError } from '@trpc/server';

import {
  issueActionsSubmitGrant,
  sameActionsRepository,
  type ActionsRepositoryIds,
} from '~/server/auth/actions-submit-grant';
import {
  AppBlocksAuthorCredentialRefusal,
  appBlocksAuthorCredentialRefusal,
  type AppBlocksAuthorCredential,
} from '~/server/auth/full-user-credential';
import { dbRead, dbWrite } from '~/server/db/client';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import type { ActionsRunSource } from '~/server/schema/blocks/actions-run-source.schema';
import { noteDegradedRead } from '~/server/services/blocks/degraded-read-log';
import { GithubActionsOidcRefusal } from '~/server/services/blocks/github-actions-oidc-refusal';
import { isMissingColumnError } from '~/server/services/blocks/missing-table-error';

export const ACTIONS_REPOSITORY_LINK_DEGRADED_EVENT = 'app-block-actions-repository-link-degraded';

/** How long a proposal waits for the owner. */
export const ACTIONS_REPOSITORY_PROPOSAL_TTL_SECONDS = 7 * 24 * 60 * 60;

const GITHUB_ID_RE = /^[1-9][0-9]{0,19}$/;
const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** A linked or proposed repository: GitHub's ids plus the `owner/repo` name GitHub signed. */
export type ActionsRepository = ActionsRepositoryIds & { repository: string };

export type ActionsRepositoryLink = ActionsRepository & {
  linkedByUserId: number | null;
  linkedAt: Date | null;
};

/**
 * A refused, verified run's repository, offered to the owner with the run's facts so they can tell
 * their own workflow from someone else's: the owner login, the workflow file, the tag, the run.
 */
export type ActionsRepositoryProposal = ActionsRepository & {
  /** The repository owner's GitHub login when the run happened (`repository`'s first half). */
  ownerLogin: string;
  workflowRef: string;
  /** The full ref the run was for, `refs/tags/<tag>`. */
  ref: string;
  sha: string;
  runId: string;
  /** The Civitai user whose API key made the refused submit (the owner or a collaborator). */
  proposedByUserId: number;
  proposedAt: string;
};

/** At most this many different repositories wait at once; a further one is not recorded. */
export const ACTIONS_REPOSITORY_MAX_PROPOSALS = 5;

/** Raw surfaces: a replica, the primary, a transaction client or a test double. */
export type ActionsRepositoryLinkReadClient = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  $queryRaw: (query: any, ...values: any[]) => Promise<any>;
};
export type ActionsRepositoryLinkWriteClient = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  $executeRaw: (query: any, ...values: any[]) => Promise<any>;
};

function wellFormed<
  T extends { repositoryId?: unknown; repositoryOwnerId?: unknown; repository?: unknown }
>(r: T): r is T & ActionsRepository {
  return (
    typeof r.repositoryId === 'string' &&
    GITHUB_ID_RE.test(r.repositoryId) &&
    typeof r.repositoryOwnerId === 'string' &&
    GITHUB_ID_RE.test(r.repositoryOwnerId) &&
    typeof r.repository === 'string' &&
    REPOSITORY_RE.test(r.repository)
  );
}

// ---------------------------------------------------------------------------
// The link (app_blocks.actions_repository_*, raw SQL only)
// ---------------------------------------------------------------------------

/**
 * The app's linked repository: the link, `null` when it has none, or `'unavailable'` when the
 * columns are missing (the manual-apply migration not applied). Any other error throws.
 */
export async function readActionsRepositoryLink(
  db: ActionsRepositoryLinkReadClient,
  appBlockId: string
): Promise<ActionsRepositoryLink | null | 'unavailable'> {
  let rows: unknown;
  try {
    rows = await db.$queryRaw`SELECT
        "actions_repository_id" AS "repositoryId",
        "actions_repository_owner_id" AS "repositoryOwnerId",
        "actions_repository" AS "repository",
        "actions_repository_linked_by_user_id" AS "linkedByUserId",
        "actions_repository_linked_at" AS "linkedAt"
      FROM "app_blocks"
      WHERE "id" = ${appBlockId}
      LIMIT 1`;
  } catch (err) {
    if (isMissingColumnError(err)) return 'unavailable';
    throw err;
  }
  const row = Array.isArray(rows) ? (rows[0] as Record<string, unknown> | undefined) : undefined;
  if (!row || !wellFormed(row)) return null;
  return {
    repositoryId: row.repositoryId as string,
    repositoryOwnerId: row.repositoryOwnerId as string,
    repository: row.repository as string,
    linkedByUserId: typeof row.linkedByUserId === 'number' ? row.linkedByUserId : null,
    linkedAt: row.linkedAt instanceof Date ? row.linkedAt : null,
  };
}

export const ACTIONS_REPOSITORY_LINK_UNAVAILABLE =
  "Linking a GitHub repository isn't available yet. Try again later.";

/** Store (or replace) the app's link. Throws a TRPCError when the columns are missing. */
export async function writeActionsRepositoryLink(
  db: ActionsRepositoryLinkWriteClient,
  appBlockId: string,
  repository: ActionsRepository,
  linkedByUserId: number
): Promise<void> {
  try {
    await db.$executeRaw`UPDATE "app_blocks" SET
        "actions_repository_id" = ${repository.repositoryId},
        "actions_repository_owner_id" = ${repository.repositoryOwnerId},
        "actions_repository" = ${repository.repository},
        "actions_repository_linked_by_user_id" = ${linkedByUserId},
        "actions_repository_linked_at" = NOW()
      WHERE "id" = ${appBlockId}`;
  } catch (err) {
    if (isMissingColumnError(err)) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: ACTIONS_REPOSITORY_LINK_UNAVAILABLE,
      });
    }
    throw err;
  }
}

/** Remove the app's link. Throws a TRPCError when the columns are missing. */
export async function clearActionsRepositoryLink(
  db: ActionsRepositoryLinkWriteClient,
  appBlockId: string
): Promise<void> {
  try {
    await db.$executeRaw`UPDATE "app_blocks" SET
        "actions_repository_id" = NULL,
        "actions_repository_owner_id" = NULL,
        "actions_repository" = NULL,
        "actions_repository_linked_by_user_id" = NULL,
        "actions_repository_linked_at" = NULL
      WHERE "id" = ${appBlockId}`;
  } catch (err) {
    if (isMissingColumnError(err)) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: ACTIONS_REPOSITORY_LINK_UNAVAILABLE,
      });
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Proposals (Redis): what a refused, verified run offers the owner to link
// ---------------------------------------------------------------------------

const proposalKey = (appBlockId: string) =>
  `${REDIS_KEYS.BLOCKS.ACTIONS_REPOSITORY_PROPOSAL}:${appBlockId}` as const;

function parseProposal(raw: unknown): ActionsRepositoryProposal | null {
  if (typeof raw !== 'string') return null;
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    if (!wellFormed(p)) return null;
    const strings = ['ownerLogin', 'workflowRef', 'ref', 'sha', 'runId', 'proposedAt'] as const;
    if (!strings.every((k) => typeof p[k] === 'string')) return null;
    if (typeof p.proposedByUserId !== 'number' || !/^[0-9]{1,20}$/.test(p.runId as string)) {
      return null;
    }
    return {
      repositoryId: p.repositoryId,
      repositoryOwnerId: p.repositoryOwnerId,
      repository: p.repository,
      ownerLogin: p.ownerLogin as string,
      workflowRef: p.workflowRef as string,
      ref: p.ref as string,
      sha: p.sha as string,
      runId: p.runId as string,
      proposedByUserId: p.proposedByUserId,
      proposedAt: p.proposedAt as string,
    };
  } catch {
    return null;
  }
}

function unexpired(p: ActionsRepositoryProposal, nowMs: number): boolean {
  const at = Date.parse(p.proposedAt);
  return Number.isFinite(at) && nowMs - at < ACTIONS_REPOSITORY_PROPOSAL_TTL_SECONDS * 1000;
}

/**
 * The unexpired proposals, oldest first, one per repository. Empty when there are none, or Redis
 * did not answer.
 */
export async function readActionsRepositoryProposals(
  appBlockId: string,
  nowMs: number = Date.now()
): Promise<ActionsRepositoryProposal[]> {
  let raw: Record<string, unknown>;
  try {
    raw = ((await redis.hGetAll(proposalKey(appBlockId))) ?? {}) as Record<string, unknown>;
  } catch (err) {
    noteDegradedRead(ACTIONS_REPOSITORY_LINK_DEGRADED_EVENT, err);
    return [];
  }
  return Object.entries(raw)
    .map(([field, value]) => {
      const p = parseProposal(value);
      return p && p.repositoryId === field && unexpired(p, nowMs) ? p : null;
    })
    .filter((p): p is ActionsRepositoryProposal => p !== null)
    .sort((a, b) => a.proposedAt.localeCompare(b.proposedAt));
}

/**
 * Record a refused, verified run's repository for the owner to confirm. Best-effort: never throws.
 *
 * One entry per repository: a later run from the SAME repository refreshes its entry, and a run from
 * a DIFFERENT repository is added beside it, never in its place, so a newer proposal cannot hide an
 * older one. At most `ACTIONS_REPOSITORY_MAX_PROPOSALS` repositories wait at once.
 */
export async function recordActionsRepositoryProposal(
  appBlockId: string,
  run: ActionsRunSource,
  proposedByUserId: number,
  nowMs: number = Date.now()
): Promise<void> {
  if (!wellFormed(run)) return;
  const proposal: ActionsRepositoryProposal = {
    repositoryId: run.repositoryId,
    repositoryOwnerId: run.repositoryOwnerId,
    repository: run.repository,
    ownerLogin: run.repository.split('/')[0],
    workflowRef: run.workflowRef,
    ref: run.ref,
    sha: run.sha,
    runId: run.runId,
    proposedByUserId,
    proposedAt: new Date(nowMs).toISOString(),
  };
  try {
    const waiting = await readActionsRepositoryProposals(appBlockId, nowMs);
    const known = waiting.some((p) => p.repositoryId === proposal.repositoryId);
    if (!known && waiting.length >= ACTIONS_REPOSITORY_MAX_PROPOSALS) return;
    const key = proposalKey(appBlockId);
    await redis.hSet(key, proposal.repositoryId, JSON.stringify(proposal));
    await redis.expire(key, ACTIONS_REPOSITORY_PROPOSAL_TTL_SECONDS);
  } catch (err) {
    noteDegradedRead(ACTIONS_REPOSITORY_LINK_DEGRADED_EVENT, err);
  }
}

/** Drop one repository's proposal, or all of them. Best-effort. */
export async function clearActionsRepositoryProposals(
  appBlockId: string,
  repositoryId?: string
): Promise<void> {
  try {
    if (repositoryId) await redis.hDel(proposalKey(appBlockId), repositoryId);
    else await redis.del(proposalKey(appBlockId));
  } catch (err) {
    noteDegradedRead(ACTIONS_REPOSITORY_LINK_DEGRADED_EVENT, err);
  }
}

/**
 * Inside the ownership-transfer transaction: remove the link, so a repository the previous owner
 * linked never submits for the new one. Checks the column first, so a database without the
 * manual-apply migration skips it instead of failing (and aborting) the transaction.
 */
export async function clearActionsRepositoryLinkInTransaction(
  tx: ActionsRepositoryLinkReadClient & ActionsRepositoryLinkWriteClient,
  appBlockId: string
): Promise<void> {
  const columns = (await tx.$queryRaw`SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'app_blocks'
        AND column_name = 'actions_repository_id'
      LIMIT 1`) as unknown[] | null | undefined;
  if (!Array.isArray(columns) || columns.length === 0) return;
  await tx.$executeRaw`UPDATE "app_blocks" SET
      "actions_repository_id" = NULL,
      "actions_repository_owner_id" = NULL,
      "actions_repository" = NULL,
      "actions_repository_linked_by_user_id" = NULL,
      "actions_repository_linked_at" = NULL
    WHERE "id" = ${appBlockId}`;
}

// ---------------------------------------------------------------------------
// The submit decision
// ---------------------------------------------------------------------------

/**
 * Decide a personal API key's submit from GitHub Actions, by `appBlocksAuthorCredentialRefusal`
 * (the one credential rule) with an `actionsSubmitGrant`: the VERIFIED run's repository against
 * the app's linked one. Returns when allowed; otherwise records the run's repository as a proposal
 * for the owner (only for an app that exists) and throws `AppBlocksAuthorCredentialRefusal` (403).
 *
 * `appBlockId` is null for a slug with no app yet: nothing can be linked to it, so it is refused.
 * Throws `GithubActionsOidcRefusal` 503 when the link cannot be read (never an allow).
 */
export async function authorizeActionsRunSubmit(args: {
  db: ActionsRepositoryLinkReadClient;
  credential: AppBlocksAuthorCredential;
  appBlockId: string | null;
  /** The app's current owner (`OauthClient.userId`): a link someone else made does not count. */
  appOwnerUserId: number | null;
  /** The Civitai user whose key made the submit, recorded on a proposal. */
  submittedByUserId: number;
  /** The run of a token `verifyGithubActionsOidcToken` returned. */
  run: ActionsRunSource;
}): Promise<void> {
  const { db, credential, appBlockId, appOwnerUserId, submittedByUserId, run } = args;
  let link: ActionsRepositoryLink | null = null;
  if (appBlockId) {
    try {
      link = currentOwnersLink(await readActionsRepositoryLink(db, appBlockId), appOwnerUserId);
    } catch (err) {
      noteDegradedRead(ACTIONS_REPOSITORY_LINK_DEGRADED_EVENT, err);
      throw new GithubActionsOidcRefusal(
        'unavailable',
        "could not read this app's linked repository; re-run the workflow",
        503
      );
    }
  }
  const actionsSubmitGrant = issueActionsSubmitGrant(run, link);
  const refusal = appBlocksAuthorCredentialRefusal({ ...credential, actionsSubmitGrant });
  if (refusal === null) return;
  if (appBlockId) await recordActionsRepositoryProposal(appBlockId, run, submittedByUserId);
  throw new AppBlocksAuthorCredentialRefusal(refusal);
}

/**
 * The link as it counts now: only one the app's CURRENT owner made. An ownership transfer clears
 * the link; this also ignores one a transfer left behind (or the columns being absent).
 */
function currentOwnersLink(
  read: ActionsRepositoryLink | null | 'unavailable',
  appOwnerUserId: number | null
): ActionsRepositoryLink | null {
  if (!read || read === 'unavailable') return null;
  return appOwnerUserId !== null && read.linkedByUserId === appOwnerUserId ? read : null;
}

// ---------------------------------------------------------------------------
// The owner's side (blocks router, browser session only)
// ---------------------------------------------------------------------------

/** A waiting proposal as the edit page shows it. */
export type ActionsRepositoryProposalView = ActionsRepositoryProposal & {
  /** Whether the app's owner made the refused submit with their own key (else a collaborator's). */
  proposedByOwner: boolean;
  /**
   * Whether the repository's GitHub owner is the GitHub account the owner signed in to Civitai
   * with: null when they have none linked. An organization's repository never matches.
   */
  ownedByYourGitHubAccount: boolean | null;
};

/** What the app's edit page shows. */
export type ActionsRepositoryLinkState = {
  /** False until the manual-apply migration is applied: nothing can be linked yet. */
  available: boolean;
  linked: ActionsRepository | null;
  /** Repositories other than the linked one whose runs were refused, oldest first. */
  proposals: ActionsRepositoryProposalView[];
  /** More than one repository has tried to submit this app. */
  multipleRepositories: boolean;
  /** The app is linked, and a run from another repository tried to submit it. */
  usedFromUnlinkedRepository: boolean;
};

/**
 * Refuse anyone but the app's OWNER (no collaborator, no moderator): the link decides which
 * repository may submit the app with a personal key, so only the owner sets it.
 */
async function assertActionsRepositoryLinkOwner(appBlockId: string, userId: number) {
  const block = await dbRead.appBlock.findUnique({
    where: { id: appBlockId },
    select: { id: true, app: { select: { userId: true } } },
  });
  if (!block) throw new TRPCError({ code: 'NOT_FOUND', message: 'App not found' });
  if (block.app?.userId !== userId) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the app owner can link a repository' });
  }
}

/** The GitHub user id of the account `userId` signs in with, or null. */
async function linkedGithubAccountId(userId: number): Promise<string | null> {
  const account = await dbRead.account.findFirst({
    where: { userId, provider: 'github' },
    select: { providerAccountId: true },
  });
  return account?.providerAccountId ?? null;
}

export async function getActionsRepositoryLinkState(
  appBlockId: string,
  userId: number
): Promise<ActionsRepositoryLinkState> {
  await assertActionsRepositoryLinkOwner(appBlockId, userId);
  const read = await readActionsRepositoryLink(dbRead, appBlockId);
  const current = currentOwnersLink(read, userId);
  const linked = current
    ? {
        repositoryId: current.repositoryId,
        repositoryOwnerId: current.repositoryOwnerId,
        repository: current.repository,
      }
    : null;
  const all = await readActionsRepositoryProposals(appBlockId);
  const githubId = all.length > 0 ? await linkedGithubAccountId(userId) : null;
  // A proposal for the repository already linked is nothing to confirm.
  const proposals = all
    .filter((p) => !(linked && sameActionsRepository(linked, p)))
    .map((p) => ({
      ...p,
      proposedByOwner: p.proposedByUserId === userId,
      ownedByYourGitHubAccount: githubId === null ? null : githubId === p.repositoryOwnerId,
    }));
  return {
    available: read !== 'unavailable',
    linked,
    proposals,
    multipleRepositories: new Set(all.map((p) => p.repositoryId)).size > 1,
    usedFromUnlinkedRepository: linked !== null && proposals.length > 0,
  };
}

export const ACTIONS_REPOSITORY_PROPOSAL_GONE =
  'That repository is no longer waiting to be linked. Re-run the GitHub Actions workflow, then try again.';

/** Link the repository one of the waiting proposals names (by its id, the one the owner chose). */
export async function confirmActionsRepositoryLink(
  appBlockId: string,
  userId: number,
  repositoryId: string
): Promise<ActionsRepository> {
  await assertActionsRepositoryLinkOwner(appBlockId, userId);
  const proposal = (await readActionsRepositoryProposals(appBlockId)).find(
    (p) => p.repositoryId === repositoryId
  );
  if (!proposal) {
    throw new TRPCError({ code: 'CONFLICT', message: ACTIONS_REPOSITORY_PROPOSAL_GONE });
  }
  const repository: ActionsRepository = {
    repositoryId: proposal.repositoryId,
    repositoryOwnerId: proposal.repositoryOwnerId,
    repository: proposal.repository,
  };
  await writeActionsRepositoryLink(dbWrite, appBlockId, repository, userId);
  // Only the linked one: any other repository's proposal stays, so the owner keeps seeing it.
  await clearActionsRepositoryProposals(appBlockId, repositoryId);
  return repository;
}

/** Remove the link and every proposal: a personal key can no longer submit the app from Actions. */
export async function unlinkActionsRepository(appBlockId: string, userId: number): Promise<void> {
  await assertActionsRepositoryLinkOwner(appBlockId, userId);
  await clearActionsRepositoryLink(dbWrite, appBlockId);
  await clearActionsRepositoryProposals(appBlockId);
}
