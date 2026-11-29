import { Prisma, type PrismaClient } from '@prisma/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import {
  APP_DEVELOPER_TERMS_VERSION,
  AppDeveloperTermsNotAcceptedError,
} from '~/shared/constants/app-developer-terms.constants';

/**
 * `app_block_pushes`: who moved `civitai-apps/<slug>:main`, one row per push the git-push webhook
 * verified (and one per approve commit, written by `approveRequest`). A push the webhook refuses
 * still leaves its commit on `main`, so a later push or manifest save would file a review request
 * whose tree includes it under the owner's acceptance. {@link assertPushersSinceApprovalAccepted}
 * closes that: every pusher since the approved commit must have accepted the App Developer Terms.
 *
 * Postgres, not ClickHouse: the rows are read synchronously as a gate input, on the primary.
 *
 * The migration is applied by hand. Until it runs, a write logs and returns, and the check is
 * skipped, so nothing changes before the table exists.
 */

const TABLE_MISSING = '42P01';

function isTableMissing(err: unknown): boolean {
  return (
    (err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2010' &&
      (err.meta as { code?: string } | undefined)?.code === TABLE_MISSING) ||
    (err instanceof Error && /app_block_pushes" does not exist/.test(err.message))
  );
}

type RawClient = Pick<PrismaClient, '$executeRaw' | '$queryRaw'>;
/** The primary; a test passes its own client. */
const primary = async (): Promise<RawClient> => (await import('~/server/db/client')).dbWrite;

function warn(message: string, err: unknown): void {
  logToAxiom({ name: 'app-block-pushes', type: 'warning', message, error: safeError(err) });
}

/**
 * Record one push to `main`. Idempotent on a redelivery: the unique index on
 * (slug, before, after, pusher) drops the repeat. `pusherUserId` is null for a login that is not
 * `dev-<id>`: the platform account.
 * A missing table is logged and skipped; any other failure throws.
 */
export async function recordAppBlockPush(
  row: { slug: string; beforeSha: string | null; afterSha: string; pusherUserId: number | null },
  db?: RawClient
): Promise<void> {
  try {
    await (db ?? (await primary())).$executeRaw`
      INSERT INTO app_block_pushes (slug, before_sha, after_sha, pusher_user_id)
      VALUES (${row.slug}, ${row.beforeSha}, ${row.afterSha}, ${row.pusherUserId})
      ON CONFLICT DO NOTHING`;
  } catch (err) {
    if (isTableMissing(err)) return warn('push not recorded, table missing', err);
    throw err;
  }
}

export const PUSH_GAP_REFUSAL =
  "A push to this app's main since its last approved version was not recorded, so its commits " +
  "can't be filed for review. A moderator approving its pending version unblocks it; otherwise " +
  'submit a bundle.';

export const UNACCEPTED_PUSHER_REFUSAL =
  "A commit on main since the app's last approved version was pushed by a collaborator who " +
  "hasn't accepted the App Developer Terms. It unblocks when they accept, or when a moderator " +
  'approves a version.';

type Problem = { problem: 'nostart' | 'gap' | 'unaccepted'; approvedSha: string | null };

/**
 * Refuse to file a review request for `sha` unless every push since the approved commit
 * (`AppBlock.currentVersionSha`, read on the primary) is on record and came from someone who has
 * accepted the App Developer Terms. Platform pushes (null pusher) are the approve and
 * manifest-editor commits, which their callers gate.
 *
 * Coverage: walking back from `sha` through recorded pushes (each push's before-sha is the after-sha
 * of the one before it) must reach the approved commit. A break means a push went unrecorded (a
 * lost webhook delivery, one made while the pipeline was off, or one from before the ledger
 * existed), and the request is refused (fail closed). So is any push in the window (below) that
 * starts from a commit no earlier push in it produced: one off the walk can hide an unrecorded
 * push behind a reset to the approved commit. A manifest save is filed before its own webhook
 * arrives, so the walk starts from its parent instead.
 *
 * Window: every push recorded from the approved commit on (the first row whose before- or after-sha
 * is the approved commit), on the walk or off it. Not just the walk: a push's before-sha is where
 * main was, not what it brings, so main reset to the approved commit and then fast-forwarded can
 * carry a refused commit that the walk never passes. It errs toward refusing. Rows are ordered by
 * id, which never ties.
 */
export async function assertPushersSinceApprovalAccepted(
  args: {
    slug: string;
    sha: string;
    appBlockId: string;
    readParents: (sha: string) => Promise<string[]>;
  },
  db?: RawClient
): Promise<void> {
  const client = db ?? (await primary());
  let found: Problem | undefined;
  try {
    found = await findProblem(client, args.slug, args.appBlockId, args.sha);
    if (found?.problem === 'nostart' && found.approvedSha) {
      const parents = await args.readParents(args.sha).catch((err) => {
        warn(`parents of ${args.slug}@${args.sha} unreadable`, err);
        return [];
      });
      if (parents.length === 1 && parents[0] === found.approvedSha) return;
      if (parents.length === 1)
        found = await findProblem(client, args.slug, args.appBlockId, parents[0]);
    }
  } catch (err) {
    if (isTableMissing(err)) return warn('pusher check skipped, table missing', err);
    throw err;
  }
  if (!found) return;
  throw new AppDeveloperTermsNotAcceptedError(
    found.problem === 'unaccepted' ? UNACCEPTED_PUSHER_REFUSAL : PUSH_GAP_REFUSAL
  );
}

/** Returns only a problem: none means a pass. */
async function findProblem(
  db: RawClient,
  slug: string,
  appBlockId: string,
  head: string
): Promise<Problem | undefined> {
  // primary: the approval this gate is anchored on may have been stamped a moment ago.
  const problems: Problem[] = await db.$queryRaw`
    WITH RECURSIVE approved AS (
      SELECT current_version_sha AS sha FROM app_blocks WHERE id = ${appBlockId}
    ), chain AS (
      (SELECT p.id, p.before_sha, p.after_sha, 1 AS depth FROM app_block_pushes p
        WHERE p.slug = ${slug} AND p.after_sha = ${head} ORDER BY p.id DESC LIMIT 1)
      UNION ALL
      SELECT n.id, n.before_sha, n.after_sha, c.depth + 1
      FROM chain c
      CROSS JOIN approved a
      JOIN LATERAL (
        SELECT p.id, p.before_sha, p.after_sha FROM app_block_pushes p
        WHERE p.slug = ${slug} AND p.after_sha = c.before_sha AND p.id < c.id
        ORDER BY p.id DESC LIMIT 1
      ) n ON true
      WHERE c.after_sha IS DISTINCT FROM a.sha AND c.before_sha IS DISTINCT FROM a.sha
        AND c.depth < 1000
    ), anchor AS (
      SELECT (SELECT sha FROM approved) AS sha,
        EXISTS (SELECT 1 FROM chain) AS started,
        EXISTS (SELECT 1 FROM chain c, approved a
          WHERE c.after_sha = a.sha OR c.before_sha = a.sha) AS covered,
        (SELECT min(p.id) FROM app_block_pushes p, approved a
          WHERE p.slug = ${slug} AND (p.after_sha = a.sha OR p.before_sha = a.sha)) AS id
    )
    SELECT 'nostart' AS problem, sha AS "approvedSha" FROM anchor WHERE NOT started
    UNION ALL
    SELECT 'gap', sha FROM anchor WHERE started AND NOT covered
    UNION ALL
    (SELECT 'gap', anchor.sha FROM anchor
      JOIN app_block_pushes p ON p.slug = ${slug} AND p.id >= anchor.id
      -- The approve commit's own webhook row starts from the head before the approval.
      WHERE p.before_sha IS NOT NULL AND p.before_sha <> anchor.sha
        AND NOT (p.after_sha = anchor.sha AND p.pusher_user_id IS NULL)
        AND NOT EXISTS (
          SELECT 1 FROM app_block_pushes q
          WHERE q.slug = ${slug} AND q.after_sha = p.before_sha AND q.id >= anchor.id AND q.id < p.id)
      LIMIT 1)
    UNION ALL
    (SELECT 'unaccepted', anchor.sha FROM anchor
      JOIN app_block_pushes p ON p.slug = ${slug} AND p.id >= anchor.id
      WHERE p.pusher_user_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM app_developer_terms_acceptances t
        WHERE t.user_id = p.pusher_user_id AND t.version = ${APP_DEVELOPER_TERMS_VERSION})
      LIMIT 1)`;
  return problems[0];
}
