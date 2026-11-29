import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  assertPushersSinceApprovalAccepted,
  PUSH_GAP_REFUSAL,
  recordAppBlockPush,
  UNACCEPTED_PUSHER_REFUSAL,
} from '~/server/services/blocks/app-block-push-ledger.service';
import { APP_DEVELOPER_TERMS_VERSION } from '~/shared/constants/app-developer-terms.constants';

/**
 * The review-request gate over the real migration: a push the webhook refused leaves its commit on
 * main, and the next request filed for the app must be refused while anyone who pushed since the
 * approved commit has not accepted the App Developer Terms, or while a push since then was never
 * recorded (fail closed, the Moderation Lead's ruling). Ids and shas are invented.
 */
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const MIGRATION = join(
  process.cwd(),
  'packages/civitai-db-schema/prisma/migrations/20271212120000_app_block_pushes/migration.sql'
);
const SLUG = 'ledger-app';
const OWNER = 990000401;
const COLLAB = 990000402;
const sha = (c: string) => c.repeat(40);
const [APPROVED, X, Y, NEXT_APPROVED, Z, W] = ['a', 'b', 'c', 'd', 'e', 'f'].map(sha);

let harness: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  harness = await startPglitePrisma(`
    CREATE TABLE app_developer_terms_acceptances (
      user_id int, version text, accepted_at timestamptz DEFAULT now(), PRIMARY KEY (user_id, version));
    CREATE TABLE app_blocks (id text PRIMARY KEY, current_version_sha text);
  `);
});
afterAll(async () => harness?.stop());

beforeEach(async () => {
  await harness.pg.exec(`
    DROP TABLE IF EXISTS app_block_pushes;
    DELETE FROM app_developer_terms_acceptances;
    DELETE FROM app_blocks;
  `);
  await harness.pg.exec(readFileSync(MIGRATION, 'utf8'));
  await accept(OWNER);
});

const accept = (userId: number) =>
  harness.pg.query(
    `INSERT INTO app_developer_terms_acceptances (user_id, version) VALUES ($1, $2)`,
    [userId, APP_DEVELOPER_TERMS_VERSION]
  );

const push = (beforeSha: string | null, afterSha: string, pusherUserId: number | null) =>
  recordAppBlockPush({ slug: SLUG, beforeSha, afterSha, pusherUserId }, harness.prisma);

const readParents = vi.fn(async (): Promise<string[]> => []);
const APP_BLOCK = 'apb_ledger';
const check = async (head: string, approvedSha: string | null = APPROVED) => {
  await harness.pg.query(
    `INSERT INTO app_blocks VALUES ($1, $2)
     ON CONFLICT (id) DO UPDATE SET current_version_sha = EXCLUDED.current_version_sha`,
    [APP_BLOCK, approvedSha]
  );
  return assertPushersSinceApprovalAccepted(
    { slug: SLUG, sha: head, appBlockId: APP_BLOCK, readParents },
    harness.prisma
  );
};

describe('a push since the approved commit from someone who has not accepted the terms', () => {
  it('refuses the request an accepted push files on top of it', async () => {
    await push(null, APPROVED, null); // the approve commit
    await push(APPROVED, X, COLLAB); // refused by the webhook; X stays on main
    await push(X, Y, OWNER);
    await expect(check(Y)).rejects.toThrow(UNACCEPTED_PUSHER_REFUSAL);
  });

  it('files when every pusher since the approved commit has accepted (control)', async () => {
    await accept(COLLAB);
    await push(null, APPROVED, null);
    await push(APPROVED, X, COLLAB);
    await push(X, Y, OWNER);
    await expect(check(Y)).resolves.toBeUndefined();
  });

  it('unblocks once the collaborator accepts', async () => {
    await push(null, APPROVED, null);
    await push(APPROVED, X, COLLAB);
    await push(X, Y, OWNER);
    await expect(check(Y)).rejects.toThrow(UNACCEPTED_PUSHER_REFUSAL);
    await accept(COLLAB);
    await expect(check(Y)).resolves.toBeUndefined();
  });

  it('an approval after the push moves the boundary past it', async () => {
    await push(null, APPROVED, null);
    await push(APPROVED, X, COLLAB);
    await push(X, Y, OWNER);
    await expect(check(Y, APPROVED)).rejects.toThrow(UNACCEPTED_PUSHER_REFUSAL);
    // A moderator approves; its commit replaces the tree. Its webhook and approveRequest both record it.
    await push(Y, NEXT_APPROVED, null);
    await push(null, NEXT_APPROVED, null);
    await push(NEXT_APPROVED, Z, OWNER);
    await expect(check(Z, NEXT_APPROVED)).resolves.toBeUndefined();
  });

  // A push's before-sha is where main was, not what it brings: reset to the approved commit, main
  // can be fast-forwarded to a child of the refused commit by a push that starts at the approval.
  it('main reset to the approved commit and fast-forwarded past the refused commit is caught', async () => {
    await push(null, APPROVED, null);
    await push(APPROVED, X, COLLAB); // refused; X stays on main
    await push(X, APPROVED, OWNER); // main moved back to the approved commit
    await push(APPROVED, Y, OWNER); // Y is a child of X
    await expect(check(Y)).rejects.toThrow(UNACCEPTED_PUSHER_REFUSAL);
  });

  it('a webhook redelivery is one row', async () => {
    await push(APPROVED, X, COLLAB);
    await push(APPROVED, X, COLLAB);
    await push(null, Z, null);
    await push(null, Z, null);
    const { rows } = await harness.pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app_block_pushes`
    );
    expect(rows[0].n).toBe(2);
  });
});

describe('a push since the approved commit that was never recorded (fail closed)', () => {
  it('refuses when a push between the approved commit and this one is missing (a lost delivery)', async () => {
    await push(null, APPROVED, null);
    await push(APPROVED, X, OWNER);
    // X -> W was never recorded: the webhook was lost, or the pipeline was off.
    await push(W, Y, OWNER);
    await expect(check(Y)).rejects.toThrow(PUSH_GAP_REFUSAL);
  });

  it('refuses an unrecorded push hidden by a reset to the approved commit', async () => {
    await push(null, APPROVED, null);
    // APPROVED -> X was never recorded; X stays on main.
    await push(X, APPROVED, OWNER); // main moved back: starts from a commit nothing recorded
    await push(APPROVED, Y, OWNER); // Y is a child of X; the walk alone stops at the approval
    await expect(check(Y)).rejects.toThrow(PUSH_GAP_REFUSAL);
  });

  it('files the same history with every push on record (control)', async () => {
    await push(null, APPROVED, null);
    await push(APPROVED, X, OWNER);
    await push(X, W, OWNER);
    await push(W, Y, OWNER);
    await expect(check(Y)).resolves.toBeUndefined();
  });

  it('refuses when the ledger has no row from the approved commit on', async () => {
    // Pre-ledger: the approval and a push after it are not on record; this push builds on X.
    await push(X, Y, OWNER);
    await expect(check(Y)).rejects.toThrow(PUSH_GAP_REFUSAL);
  });

  it('files the first push made on top of a pre-ledger approval', async () => {
    await push(APPROVED, Y, OWNER);
    await expect(check(Y)).resolves.toBeUndefined();
  });

  it('files a manifest save made on the approved commit before its webhook arrives', async () => {
    readParents.mockResolvedValueOnce([APPROVED]);
    await expect(check(Y)).resolves.toBeUndefined();
    readParents.mockResolvedValueOnce([X]);
    await expect(check(Y)).rejects.toThrow(PUSH_GAP_REFUSAL);
  });

  it('refuses an app with no approved commit, or no app_blocks row', async () => {
    await push(null, Y, OWNER);
    await expect(check(Y, null)).rejects.toThrow(PUSH_GAP_REFUSAL);
    await expect(
      assertPushersSinceApprovalAccepted(
        { slug: SLUG, sha: Y, appBlockId: 'apb_none', readParents },
        harness.prisma
      )
    ).rejects.toThrow(PUSH_GAP_REFUSAL);
  });
});

describe('before the hand-applied migration', () => {
  it('a write logs and returns, and the check is skipped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await harness.pg.exec(`DROP TABLE app_block_pushes`);
    await expect(push(APPROVED, X, COLLAB)).resolves.toBeUndefined();
    await harness.recover();
    await harness.pg.query(`INSERT INTO app_blocks VALUES ($1, $2)`, [APP_BLOCK, APPROVED]);
    await expect(
      assertPushersSinceApprovalAccepted(
        { slug: SLUG, sha: Y, appBlockId: APP_BLOCK, readParents },
        harness.prisma
      )
    ).resolves.toBeUndefined();
    await harness.recover();
    expect(warn.mock.calls.map(([line]) => String(line))).toEqual([
      expect.stringContaining('push not recorded, table missing'),
      expect.stringContaining('pusher check skipped, table missing'),
    ]);
    warn.mockRestore();
  });
});
