import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as SessionInvalidation from '~/server/auth/session-invalidation';
import type * as FliptClient from '~/server/flipt/client';
import type { SessionUser } from '~/types/session';

const { refreshSession } = vi.hoisted(() => ({ refreshSession: vi.fn(async () => undefined) }));
vi.mock('~/server/auth/session-invalidation', async (importOriginal) => ({
  ...(await importOriginal<typeof SessionInvalidation>()),
  refreshSession,
}));

// The applicant notification, mocked at the emit helper (its own suite covers what it sends), so
// these tests see exactly which decisions notify, whom, and with what outcome.
const { notifyAppAccessDecision } = vi.hoisted(() => ({
  notifyAppAccessDecision: vi.fn(async (_opts: unknown) => undefined),
}));
vi.mock('~/server/services/app-access-request-notify', () => ({ notifyAppAccessDecision }));

// `app-access-auto-approve`, answered per entity id. Matched on the LITERAL key, so a submit that
// read a different flag gets `null` (unreadable) and stays pending. Default: off for everyone.
const flag = vi.hoisted(() => ({
  on: new Set<string>(),
  answer: 'set' as 'set' | 'null' | 'throw',
}));
const { readFliptBoolean } = vi.hoisted(() => ({
  readFliptBoolean: vi.fn(
    async (key: string, entityId?: string, _context?: Record<string, string>) => {
      if (key !== 'app-access-auto-approve') return null;
      if (flag.answer === 'null') return null;
      if (flag.answer === 'throw') throw new Error('flipt unreachable');
      return flag.on.has(entityId ?? '');
    }
  ),
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  readFliptBoolean,
}));

const {
  APP_ACCESS_ALREADY_APPROVED,
  APP_ACCESS_ALREADY_PENDING,
  countPendingAppAccessRequests,
  decideAppAccessRequest,
  getMyAppAccessRequest,
  listAppAccessRequests,
  submitAppAccessRequest,
} = await import('../app-access-request.service');
// The ban leg lives in a leaf module (user.service's import cycle), but writes these same rows.
const { revokeAppAccessForBannedUser } = await import('../ban-access-cleanup.service');

/**
 * `AppAccessRequest` against REAL rows: the hand-applied migration runs on an in-process Postgres,
 * and every statement the service sends runs there as the parameterised text Prisma would send.
 *
 * The one-pending-per-user rule is a PARTIAL unique index the service targets with
 * `ON CONFLICT … WHERE`, and an approved row is the builder grant the auth hub reads. A mock can
 * tell neither a statement that hits that index nor a status transition from one that does not, so
 * only rows can test them — and nothing else in CI executes the migration SQL.
 */

const MIGRATIONS_DIR = join(__dirname, '../../../../packages/civitai-db-schema/prisma/migrations');
const MIGRATIONS = [
  '20261204120000_app_access_request',
  '20271128120000_app_access_request_review_source',
].map((dir) => join(MIGRATIONS_DIR, dir, 'migration.sql'));

// A stand-in for the real `User` table, cut to what the queue and the auto-approval checks read
// (same column names and types as the real table). `createdAt` defaults to a year ago here, unlike
// the real table, so every seeded account is old enough for an auto-approval unless a test makes it
// young on purpose.
const PRELUDE = `CREATE TABLE "User" (
  "id" SERIAL PRIMARY KEY,
  "username" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP - INTERVAL '365 days'),
  "emailVerified" TIMESTAMP(3),
  "bannedAt" TIMESTAMP(3),
  "muted" BOOLEAN NOT NULL DEFAULT false,
  "deletedAt" TIMESTAMP(3),
  "meta" JSONB DEFAULT '{}'
);
CREATE TYPE "StrikeStatus" AS ENUM ('Active', 'Expired', 'Voided');
CREATE TABLE "UserStrike" (
  "id" SERIAL PRIMARY KEY,
  "userId" INTEGER NOT NULL,
  "status" "StrikeStatus" NOT NULL DEFAULT 'Active',
  "points" INTEGER NOT NULL DEFAULT 1,
  "expiresAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "ModActivity" (
  "id" SERIAL PRIMARY KEY,
  "userId" INTEGER,
  "activity" TEXT NOT NULL,
  "entityType" TEXT,
  "entityId" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);`;

const MIRA_IDEA =
  'A pose-reference board that pulls my favourite model images into collections I can share.';
const MIRA_IDEA_AGAIN =
  'A pose-reference board with tagging, so a collection can be filtered by camera angle.';
const TOMASZ_IDEA = 'A prompt diary that shows how my results changed across model versions.';

/**
 * The auth hub's grant predicate, verbatim (`apps/auth/.../session-producer.ts`): EXISTS an
 * approved row. Asserted here against the rows the service writes, so a transition that leaves the
 * wrong status behind is a failing test rather than a silent grant or a silent non-revoke.
 */
const isApproved = async (userId: number) =>
  (
    await pg.query<{ approved: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM "AppAccessRequest" WHERE "userId" = $1 AND "status" = 'approved') AS "approved"`,
      [userId]
    )
  ).rows[0].approved;

let pg: PGlite;
let mira: number;
let tomasz: number;
let moderator: number;

// `$queryRaw` is called both with a `Prisma.sql` object and as a tagged template (the strike
// points read); both reach Postgres as the same parameterised text.
const run = async (q: Prisma.Sql | TemplateStringsArray, ...values: unknown[]) => {
  const sql = 'text' in q ? q : Prisma.sql(q, ...values);
  return (await pg.query<Record<string, unknown>>(sql.text, sql.values)).rows;
};

// Every seeded account passes the auto-approval checks (verified email, not banned, not muted); a
// test that needs one to fail breaks that one account itself.
const seedUser = async (username: string) =>
  (
    await pg.query<{ id: number }>(
      'INSERT INTO "User" ("username", "emailVerified") VALUES ($1, CURRENT_TIMESTAMP) RETURNING "id"',
      [username]
    )
  ).rows[0].id;

const rowsFor = async (userId: number) =>
  (
    await pg.query<{ id: number; status: string; whatToBuild: string }>(
      'SELECT "id", "status", "whatToBuild" FROM "AppAccessRequest" WHERE "userId" = $1 ORDER BY "id"',
      [userId]
    )
  ).rows;

const auditRows = async () =>
  (
    await pg.query<{ userId: number; activity: string; entityType: string; entityId: number }>(
      'SELECT "userId", "activity", "entityType", "entityId" FROM "ModActivity" ORDER BY "id"'
    )
  ).rows;

const strike = (userId: number, opts: { status?: string; expiresIn?: string } = {}) =>
  pg.query(
    `INSERT INTO "UserStrike" ("userId", "status", "expiresAt")
     VALUES ($1, $2::"StrikeStatus", CURRENT_TIMESTAMP + $3::interval)`,
    [userId, opts.status ?? 'Active', opts.expiresIn ?? '30 days']
  );

const asUser = (id: number) => ({ id, isModerator: false } as SessionUser);
const submit = (userId: number, whatToBuild: string) =>
  submitAppAccessRequest({ user: asUser(userId), input: { whatToBuild } });
const decide = (id: number, decision: 'approved' | 'declined') =>
  decideAppAccessRequest({ moderatorId: moderator, input: { id, decision } });

// One cluster per file: initdb is most of a cluster's cost, so the tables are emptied between tests
// instead.
beforeAll(async () => {
  pg = await PGlite.create();
  await pg.exec(PRELUDE);
  for (const file of MIGRATIONS) await pg.exec(readFileSync(file, 'utf8'));
});

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.exec(
    'TRUNCATE "AppAccessRequest", "User", "UserStrike", "ModActivity" RESTART IDENTITY'
  );
  // Three users whose ids differ, so a statement keyed on the wrong one cannot pass by accident.
  moderator = await seedUser('queue_reviewer');
  mira = await seedUser('mira_builds');
  tomasz = await seedUser('tomasz_k');
  dbMock.dbWrite.$queryRaw.mockReset();
  dbMock.dbWrite.$queryRaw.mockImplementation(run as never);
  refreshSession.mockClear();
  notifyAppAccessDecision.mockReset();
  notifyAppAccessDecision.mockImplementation(async () => undefined);
  flag.on = new Set();
  flag.answer = 'set';
  readFliptBoolean.mockClear();
});

describe('submitAppAccessRequest', () => {
  it('creates one pending request with the text', async () => {
    const row = await submit(mira, MIRA_IDEA);
    expect(row).toMatchObject({ status: 'pending', whatToBuild: MIRA_IDEA, reviewedAt: null });
    expect(await rowsFor(mira)).toEqual([
      { id: row.id, status: 'pending', whatToBuild: MIRA_IDEA },
    ]);
    expect(await isApproved(mira)).toBe(false);
  });

  it('🔴 one pending request per person: a second submit is a CONFLICT and changes nothing', async () => {
    const first = await submit(mira, MIRA_IDEA);
    await expect(submit(mira, MIRA_IDEA_AGAIN)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: APP_ACCESS_ALREADY_PENDING,
    });
    expect(await rowsFor(mira)).toEqual([
      { id: first.id, status: 'pending', whatToBuild: MIRA_IDEA },
    ]);
  });

  it('keeps each person’s pending request separate', async () => {
    await submit(mira, MIRA_IDEA);
    await submit(tomasz, TOMASZ_IDEA);
    expect(await rowsFor(mira)).toHaveLength(1);
    expect(await rowsFor(tomasz)).toEqual([
      expect.objectContaining({ status: 'pending', whatToBuild: TOMASZ_IDEA }),
    ]);
  });

  it('after a decline, a new request is a NEW row and the declined one is kept', async () => {
    const first = await submit(mira, MIRA_IDEA);
    await decide(first.id, 'declined');
    const again = await submit(mira, MIRA_IDEA_AGAIN);
    expect(again.id).not.toBe(first.id);
    expect((await rowsFor(mira)).map((r) => r.status)).toEqual(['declined', 'pending']);
  });

  it('refuses a request from someone already approved, and writes nothing', async () => {
    const first = await submit(mira, MIRA_IDEA);
    await decide(first.id, 'approved');
    await expect(submit(mira, MIRA_IDEA_AGAIN)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: APP_ACCESS_ALREADY_APPROVED,
    });
    expect((await rowsFor(mira)).map((r) => r.status)).toEqual(['approved']);
  });
});

describe('submitAppAccessRequest — app-access-auto-approve', () => {
  const reviewOf = async (id: number) =>
    (
      await pg.query<{ status: string; reviewedAt: Date | null; reviewedById: number | null }>(
        'SELECT "status", "reviewedAt", "reviewedById" FROM "AppAccessRequest" WHERE "id" = $1',
        [id]
      )
    ).rows[0];

  it('🔴 flag ON + eligible: the request is written APPROVED (the grant), with no reviewer, and the session is refreshed', async () => {
    flag.on.add(String(mira));
    const row = await submit(mira, MIRA_IDEA);

    expect(row).toMatchObject({ status: 'approved', whatToBuild: MIRA_IDEA });
    expect(row.reviewedAt).toBeInstanceOf(Date);
    expect(await rowsFor(mira)).toEqual([
      { id: row.id, status: 'approved', whatToBuild: MIRA_IDEA },
    ]);
    expect((await reviewOf(row.id)).reviewedById).toBeNull();
    // The hub's grant predicate, and what the page reads back.
    expect(await isApproved(mira)).toBe(true);
    expect(await getMyAppAccessRequest({ userId: mira })).toMatchObject({
      id: row.id,
      status: 'approved',
    });
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(refreshSession).toHaveBeenCalledWith(mira, { caller: 'profile' });
    // The page shows the result; no "approved" notification on top of it.
    expect(notifyAppAccessDecision).not.toHaveBeenCalled();
  });

  it('🔴 the flag is evaluated PER REQUESTER: entity = their id, context = their flipt context', async () => {
    flag.on.add(String(mira));
    await submit(mira, MIRA_IDEA);
    await submit(tomasz, TOMASZ_IDEA);
    expect(readFliptBoolean).toHaveBeenCalledWith(
      'app-access-auto-approve',
      String(mira),
      expect.objectContaining({ userId: String(mira), isModerator: 'false' })
    );
    expect(readFliptBoolean).toHaveBeenCalledWith(
      'app-access-auto-approve',
      String(tomasz),
      expect.objectContaining({ userId: String(tomasz) })
    );
    expect(await isApproved(mira)).toBe(true);
    expect((await rowsFor(tomasz)).map((r) => r.status)).toEqual(['pending']);
    expect(await isApproved(tomasz)).toBe(false);
  });

  // The operator's "basic account checks": approve instantly only if the account is not banned or
  // muted and does not still owe the site's email check (plus not deleted, which the operator
  // agreed to keep); anyone failing a check still lands pending for a moderator.
  it.each([
    ['banned', `UPDATE "User" SET "bannedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`],
    ['muted', `UPDATE "User" SET "muted" = true WHERE "id" = $1`],
    [
      'a new signup that has not proven its email yet',
      `UPDATE "User" SET "emailVerified" = NULL, "meta" = '{"emailVerificationRequired": true}' WHERE "id" = $1`,
    ],
    ['deleted', `UPDATE "User" SET "deletedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`],
  ])(
    '🔴 flag ON but the account is %s: the request lands PENDING for a moderator',
    async (_label, breakAccount) => {
      flag.on.add(String(mira));
      flag.on.add(String(tomasz));
      await pg.query(breakAccount, [mira]);

      const row = await submit(mira, MIRA_IDEA);
      expect(row).toMatchObject({ status: 'pending', reviewedAt: null });
      expect((await rowsFor(mira)).map((r) => r.status)).toEqual(['pending']);
      expect(await isApproved(mira)).toBe(false);
      expect(refreshSession).not.toHaveBeenCalled();

      // Positive control: the same flag state approves an account that passes the checks.
      await expect(submit(tomasz, TOMASZ_IDEA)).resolves.toMatchObject({ status: 'approved' });
    }
  );

  // The email check is the site's shared gate (`requiresEmailVerification`), not
  // "emailVerified IS NOT NULL": an older account was never asked to verify, so an empty
  // `emailVerified` on it means nothing. Only the onboarding stamp, still unproven, holds a
  // request for a moderator.
  it.each([
    ['meta is empty', `UPDATE "User" SET "emailVerified" = NULL, "meta" = '{}' WHERE "id" = $1`],
    ['meta is NULL', `UPDATE "User" SET "emailVerified" = NULL, "meta" = NULL WHERE "id" = $1`],
    [
      'the marker is false',
      `UPDATE "User" SET "emailVerified" = NULL, "meta" = '{"emailVerificationRequired": false}' WHERE "id" = $1`,
    ],
  ])(
    '🔴 flag ON, an OLDER account with no verified email (%s): approved, like the rest of the site lets it',
    async (_label, oldAccount) => {
      flag.on.add(String(mira));
      await pg.query(oldAccount, [mira]);

      const row = await submit(mira, MIRA_IDEA);
      expect(row).toMatchObject({ status: 'approved', whatToBuild: MIRA_IDEA });
      expect(await isApproved(mira)).toBe(true);
      expect(refreshSession).toHaveBeenCalledWith(mira, { caller: 'profile' });
    }
  );

  it('🔴 flag ON, a new signup that HAS proven its email (marker set, emailVerified set): approved', async () => {
    flag.on.add(String(mira));
    await pg.query(
      `UPDATE "User" SET "meta" = '{"emailVerificationRequired": true}' WHERE "id" = $1`,
      [mira]
    );

    const row = await submit(mira, MIRA_IDEA);
    expect(row).toMatchObject({ status: 'approved', whatToBuild: MIRA_IDEA });
    expect(await isApproved(mira)).toBe(true);
  });

  it('🔴 the email check reads the PRIMARY at submit time: a verification since the session was built counts', async () => {
    flag.on.add(String(mira));
    await pg.query(
      `UPDATE "User" SET "emailVerified" = NULL, "meta" = '{"emailVerificationRequired": true}' WHERE "id" = $1`,
      [mira]
    );
    await expect(submit(mira, MIRA_IDEA)).resolves.toMatchObject({ status: 'pending' });
    // Cleared by deleting the row, not declining it: a declined request now sends the next submit
    // to the queue, which would hide whether the email read came from the primary.
    await pg.query(`DELETE FROM "AppAccessRequest" WHERE "userId" = $1`, [mira]);

    // The same session (nothing about it changed) once the address is proven.
    await pg.query(`UPDATE "User" SET "emailVerified" = CURRENT_TIMESTAMP WHERE "id" = $1`, [mira]);
    await expect(submit(mira, MIRA_IDEA_AGAIN)).resolves.toMatchObject({ status: 'approved' });
  });

  it('🔴 flag OFF: an eligible account still lands pending, exactly as before', async () => {
    flag.on.add(String(tomasz));
    const row = await submit(mira, MIRA_IDEA);
    expect(row).toMatchObject({ status: 'pending', reviewedAt: null });
    expect(await isApproved(mira)).toBe(false);
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it.each([
    ['unreadable (null)', 'null'],
    ['throwing', 'throw'],
  ] as const)('🔴 flag %s: the request lands pending', async (_label, answer) => {
    flag.on.add(String(mira));
    flag.answer = answer;
    const row = await submit(mira, MIRA_IDEA);
    expect(row).toMatchObject({ status: 'pending' });
    expect(await isApproved(mira)).toBe(false);
    expect(readFliptBoolean).toHaveBeenCalledTimes(1);
  });

  it('🔴 an existing PENDING request is NOT approved by a submit: the same "waiting for review" CONFLICT, nothing written', async () => {
    const pending = await submit(mira, MIRA_IDEA);
    expect(pending.status).toBe('pending');

    flag.on.add(String(mira));
    await expect(submit(mira, MIRA_IDEA_AGAIN)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: APP_ACCESS_ALREADY_PENDING,
    });
    expect(await rowsFor(mira)).toEqual([
      { id: pending.id, status: 'pending', whatToBuild: MIRA_IDEA },
    ]);
    expect(await reviewOf(pending.id)).toMatchObject({ reviewedAt: null, reviewedById: null });
    expect(await isApproved(mira)).toBe(false);
    expect(refreshSession).not.toHaveBeenCalled();
    expect(await countPendingAppAccessRequests()).toBe(1);

    // Positive control: the flag and the checks were live — the same flag state approves an
    // eligible person who has no pending request.
    flag.on.add(String(tomasz));
    await expect(submit(tomasz, TOMASZ_IDEA)).resolves.toMatchObject({ status: 'approved' });
  });

  // Moderation Lead decision: a revoke or a decline stays a moderator's call. Re-granting on the
  // next submit would undo a revoke in one click, so a person with any declined request goes to
  // the queue.
  it('🔴 after a REVOKE, a new submit with the flag on goes to the queue, PENDING', async () => {
    flag.on.add(String(mira));
    const first = await submit(mira, MIRA_IDEA);
    await decide(first.id, 'declined');
    expect(await isApproved(mira)).toBe(false);
    refreshSession.mockClear();

    const again = await submit(mira, MIRA_IDEA_AGAIN);
    expect(again).toMatchObject({ status: 'pending', reviewedAt: null });
    expect(await rowsFor(mira)).toEqual([
      { id: first.id, status: 'declined', whatToBuild: MIRA_IDEA },
      { id: again.id, status: 'pending', whatToBuild: MIRA_IDEA_AGAIN },
    ]);
    expect(await isApproved(mira)).toBe(false);
    expect(refreshSession).not.toHaveBeenCalled();
    // Only that person: someone with no decline is still approved.
    flag.on.add(String(tomasz));
    await expect(submit(tomasz, TOMASZ_IDEA)).resolves.toMatchObject({ status: 'approved' });
  });

  it('🔴 a decline that commits BETWEEN the eligibility read and the approved insert is not undone: PENDING', async () => {
    const first = await submit(mira, MIRA_IDEA);
    flag.on.add(String(mira));
    // The moderator's decline lands after the submit's eligibility read (no declined row yet) and
    // before its approved INSERT: run the real `decide` just ahead of that one statement.
    let injected = false;
    dbMock.dbWrite.$queryRaw.mockImplementation((async (q: Prisma.Sql, ...values: unknown[]) => {
      if (!injected && 'text' in q && q.text.includes(`'approved', CURRENT_TIMESTAMP`)) {
        injected = true;
        await decide(first.id, 'declined');
      }
      return run(q, ...values);
    }) as never);
    refreshSession.mockClear();

    const again = await submit(mira, MIRA_IDEA_AGAIN);
    expect(injected).toBe(true);
    expect(again).toMatchObject({ status: 'pending', reviewedAt: null });
    expect(await rowsFor(mira)).toEqual([
      { id: first.id, status: 'declined', whatToBuild: MIRA_IDEA },
      { id: again.id, status: 'pending', whatToBuild: MIRA_IDEA_AGAIN },
    ]);
    expect(await isApproved(mira)).toBe(false);
    // The approved insert and its audit row commit together, so a lost race leaves neither.
    expect(await auditRows()).toEqual([]);
    // The only session bust is the decline's own; the submit granted nothing.
    expect(refreshSession).toHaveBeenCalledTimes(1);
  });

  it('🔴 a request a moderator DECLINED (never approved): the next submit with the flag on is PENDING', async () => {
    const first = await submit(mira, MIRA_IDEA);
    await decide(first.id, 'declined');
    flag.on.add(String(mira));
    const again = await submit(mira, MIRA_IDEA_AGAIN);
    expect(again).toMatchObject({ status: 'pending', reviewedAt: null });
    expect(await isApproved(mira)).toBe(false);
  });

  it('🔴 an account with an ACTIVE strike stays PENDING, with no audit row and no session refresh', async () => {
    await strike(mira);
    flag.on.add(String(mira));
    const row = await submit(mira, MIRA_IDEA);
    expect(row).toMatchObject({ status: 'pending', reviewedAt: null });
    expect(await isApproved(mira)).toBe(false);
    expect(await auditRows()).toEqual([]);
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it('an EXPIRED or VOIDED strike does not block an auto-approval', async () => {
    await strike(mira, { expiresIn: '-1 day' });
    await strike(mira, { status: 'Voided' });
    flag.on.add(String(mira));
    expect(await submit(mira, MIRA_IDEA)).toMatchObject({ status: 'approved' });
  });

  // The rule is APP_ACCESS_AUTO_APPROVE_MIN_ACCOUNT_AGE_DAYS (7) in
  // `~/shared/constants/app-access-request.constants`; the ages below bracket it. Policy decided in
  // civitai#10463.
  describe('account age: at least APP_ACCESS_AUTO_APPROVE_MIN_ACCOUNT_AGE_DAYS (7) days', () => {
    const createdAgo = (userId: number, interval: string) =>
      pg.query(`UPDATE "User" SET "createdAt" = CURRENT_TIMESTAMP - $2::interval WHERE "id" = $1`, [
        userId,
        interval,
      ]);

    it.each(['0 seconds', '1 day', '6 days 23 hours'])(
      '🔴 an account created %s ago stays PENDING, with no audit row and no session refresh',
      async (age) => {
        await createdAgo(mira, age);
        flag.on.add(String(mira));
        const row = await submit(mira, MIRA_IDEA);
        expect(row).toMatchObject({ status: 'pending', reviewedAt: null });
        expect(await isApproved(mira)).toBe(false);
        expect(await auditRows()).toEqual([]);
        expect(refreshSession).not.toHaveBeenCalled();
      }
    );

    it('🔴 the young account is QUEUED, not refused: a moderator can still approve it', async () => {
      await createdAgo(mira, '1 day');
      flag.on.add(String(mira));
      const row = await submit(mira, MIRA_IDEA);
      await decide(row.id, 'approved');
      expect(await isApproved(mira)).toBe(true);
    });

    it('an account created 7 days and 1 hour ago is approved', async () => {
      await createdAgo(mira, '7 days 1 hour');
      flag.on.add(String(mira));
      expect(await submit(mira, MIRA_IDEA)).toMatchObject({ status: 'approved' });
    });
  });

  it('🔴 an auto-approval writes exactly ONE audit row: system actor, the request, autoApproveAppAccess', async () => {
    flag.on.add(String(mira));
    const row = await submit(mira, MIRA_IDEA);
    expect(await auditRows()).toEqual([
      {
        userId: -1,
        activity: 'autoApproveAppAccess',
        entityType: 'appAccessRequest',
        entityId: row.id,
      },
    ]);
    // A moderator's approval is not an automatic one, and a refused submit audits nothing.
    const t = await submit(tomasz, TOMASZ_IDEA);
    await decide(t.id, 'approved');
    await expect(submit(mira, MIRA_IDEA_AGAIN)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await auditRows()).toHaveLength(1);
  });

  it('🔴 already approved (by a moderator or automatically): a submit is the same CONFLICT and writes nothing', async () => {
    const t = await submit(tomasz, TOMASZ_IDEA);
    await decide(t.id, 'approved');
    flag.on.add(String(mira));
    flag.on.add(String(tomasz));
    await submit(mira, MIRA_IDEA);
    refreshSession.mockClear();

    for (const userId of [mira, tomasz]) {
      await expect(submit(userId, MIRA_IDEA_AGAIN)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: APP_ACCESS_ALREADY_APPROVED,
      });
      expect((await rowsFor(userId)).map((r) => r.status)).toEqual(['approved']);
    }
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it('🔴 a moderator can REVOKE an auto-approved request, and the revoke is attributed to them', async () => {
    flag.on.add(String(mira));
    const row = await submit(mira, MIRA_IDEA);
    refreshSession.mockClear();

    await expect(decide(row.id, 'declined')).resolves.toMatchObject({
      id: row.id,
      status: 'declined',
    });
    expect(await isApproved(mira)).toBe(false);
    expect((await reviewOf(row.id)).reviewedById).toBe(moderator);
    expect(refreshSession).toHaveBeenCalledWith(mira, { caller: 'moderation' });
    expect(notifyAppAccessDecision).toHaveBeenCalledWith({
      userId: mira,
      requestId: row.id,
      decision: 'declined',
      revoked: true,
    });
  });

  it('the queue shows an auto-approval as approved with a review time and NO reviewer', async () => {
    flag.on.add(String(mira));
    const auto = await submit(mira, MIRA_IDEA);
    const t = await submit(tomasz, TOMASZ_IDEA);
    await decide(t.id, 'approved');

    const { items } = await listAppAccessRequests({ status: 'approved', limit: 50 });
    expect(items.map((i) => [i.id, i.reviewedById, i.reviewedByUsername, i.reviewSource])).toEqual([
      [t.id, moderator, 'queue_reviewer', 'moderator'],
      [auto.id, null, null, 'system'],
    ]);
    expect(items.every((i) => i.reviewedAt instanceof Date)).toBe(true);
  });

  it('🔴 a moderator approval whose moderator account is DELETED keeps reviewSource moderator', async () => {
    const t = await submit(tomasz, TOMASZ_IDEA);
    await decide(t.id, 'approved');
    await pg.query('DELETE FROM "User" WHERE "id" = $1', [moderator]);

    const { items } = await listAppAccessRequests({ status: 'approved', limit: 50 });
    expect(items.map((i) => [i.id, i.reviewedById, i.reviewSource])).toEqual([
      [t.id, null, 'moderator'],
    ]);
  });

  it('an EMPTY answer is stored as an empty string, pending or approved', async () => {
    await expect(submit(tomasz, '')).resolves.toMatchObject({ status: 'pending', whatToBuild: '' });
    flag.on.add(String(mira));
    await expect(submit(mira, '')).resolves.toMatchObject({ status: 'approved', whatToBuild: '' });
  });
});

describe('revokeAppAccessForBannedUser', () => {
  const reviewOf = async (userId: number) =>
    (
      await pg.query<{
        status: string;
        reviewedById: number | null;
        reviewSource: string | null;
        reviewedAt: Date | null;
      }>(
        'SELECT "status", "reviewedById", "reviewSource", "reviewedAt" FROM "AppAccessRequest" WHERE "userId" = $1 ORDER BY "id"',
        [userId]
      )
    ).rows;

  it('🔴 declines an APPROVED grant (auto or moderator), attributed to the banning moderator', async () => {
    flag.on.add(String(mira));
    await submit(mira, MIRA_IDEA); // auto-approved
    expect(await isApproved(mira)).toBe(true);

    expect(await revokeAppAccessForBannedUser({ userId: mira, actorId: moderator })).toBe(1);
    expect(await isApproved(mira)).toBe(false);
    expect(await reviewOf(mira)).toEqual([
      expect.objectContaining({
        status: 'declined',
        reviewedById: moderator,
        reviewSource: 'moderator',
        reviewedAt: expect.any(Date),
      }),
    ]);
  });

  it('🔴 declines a PENDING request too, and an unban cannot be followed by an auto-approval', async () => {
    await submit(mira, MIRA_IDEA);
    expect(await revokeAppAccessForBannedUser({ userId: mira, actorId: moderator })).toBe(1);
    expect((await rowsFor(mira)).map((r) => r.status)).toEqual(['declined']);
    // After the ban is lifted, a new submit with the flag on waits for a moderator.
    flag.on.add(String(mira));
    expect(await submit(mira, MIRA_IDEA_AGAIN)).toMatchObject({ status: 'pending' });
    expect(await isApproved(mira)).toBe(false);
  });

  it('a ban by the system account is recorded as system, with no reviewer', async () => {
    const r = await submit(mira, MIRA_IDEA);
    await decide(r.id, 'approved');
    await revokeAppAccessForBannedUser({ userId: mira, actorId: -1 });
    expect(await reviewOf(mira)).toEqual([
      expect.objectContaining({ status: 'declined', reviewedById: null, reviewSource: 'system' }),
    ]);
  });

  it('touches only the banned user, is idempotent, and notifies nobody', async () => {
    const m = await submit(mira, MIRA_IDEA);
    await decide(m.id, 'approved');
    const t = await submit(tomasz, TOMASZ_IDEA);
    await decide(t.id, 'approved');
    notifyAppAccessDecision.mockClear();

    expect(await revokeAppAccessForBannedUser({ userId: mira, actorId: moderator })).toBe(1);
    expect(await revokeAppAccessForBannedUser({ userId: mira, actorId: moderator })).toBe(0);
    expect(await isApproved(mira)).toBe(false);
    expect(await isApproved(tomasz)).toBe(true);
    expect(notifyAppAccessDecision).not.toHaveBeenCalled();
  });
});

describe('the migration’s own guards', () => {
  it('🔴 the reviewSource backfill labels rows decided before the column, and a re-run changes nothing', async () => {
    const legacy = async (sql: string) => (await pg.query<{ id: number }>(sql)).rows[0].id;
    // Written as the code before the column did: an auto-approval sets reviewedAt in the INSERT.
    const auto = await legacy(
      `INSERT INTO "AppAccessRequest" ("userId", "whatToBuild", "status", "reviewedAt")
       VALUES (${mira}, '', 'approved', CURRENT_TIMESTAMP) RETURNING "id"`
    );
    const byModerator = await legacy(
      `INSERT INTO "AppAccessRequest" ("userId", "whatToBuild", "status", "reviewedAt", "reviewedById", "createdAt")
       VALUES (${tomasz}, '', 'approved', CURRENT_TIMESTAMP, ${moderator}, CURRENT_TIMESTAMP - interval '1 hour') RETURNING "id"`
    );
    // A moderator's approval whose account was deleted since: no reviewer, decided later.
    const deletedModerator = await legacy(
      `INSERT INTO "AppAccessRequest" ("userId", "whatToBuild", "status", "reviewedAt", "createdAt")
       VALUES (${moderator}, '', 'approved', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP - interval '1 hour') RETURNING "id"`
    );
    const sources = async () =>
      (
        await pg.query<{ id: number; reviewSource: string | null }>(
          'SELECT "id", "reviewSource" FROM "AppAccessRequest" ORDER BY "id"'
        )
      ).rows;

    for (let run = 0; run < 2; run++) {
      await pg.exec(readFileSync(MIGRATIONS[1], 'utf8'));
      expect(await sources()).toEqual([
        { id: auto, reviewSource: 'system' },
        { id: byModerator, reviewSource: 'moderator' },
        { id: deletedModerator, reviewSource: null },
      ]);
    }
  });

  it('🔴 the database refuses a second pending row for one user, whatever the service does', async () => {
    await submit(mira, MIRA_IDEA);
    await expect(
      pg.query(`INSERT INTO "AppAccessRequest" ("userId", "whatToBuild") VALUES ($1, 'second')`, [
        mira,
      ])
    ).rejects.toThrow(/AppAccessRequest_userId_pending_key/);
  });

  it('refuses a status outside the three', async () => {
    // `reviewedAt` set, so the review check passes and only the status check can refuse it.
    await expect(
      pg.query(
        `INSERT INTO "AppAccessRequest" ("userId", "whatToBuild", "status", "reviewedAt")
         VALUES ($1, 'x', 'granted', CURRENT_TIMESTAMP)`,
        [mira]
      )
    ).rejects.toThrow(/AppAccessRequest_status_check/);
  });

  it('refuses a decided row with no review time, and a pending row with one', async () => {
    await expect(
      pg.query(
        `INSERT INTO "AppAccessRequest" ("userId", "whatToBuild", "status") VALUES ($1, 'x', 'approved')`,
        [mira]
      )
    ).rejects.toThrow(/AppAccessRequest_review_check/);
    await expect(
      pg.query(
        `INSERT INTO "AppAccessRequest" ("userId", "whatToBuild", "reviewedAt") VALUES ($1, 'x', CURRENT_TIMESTAMP)`,
        [mira]
      )
    ).rejects.toThrow(/AppAccessRequest_review_check/);
  });
});

describe('getMyAppAccessRequest', () => {
  it('is null for someone who never asked', async () => {
    await submit(tomasz, TOMASZ_IDEA);
    expect(await getMyAppAccessRequest({ userId: mira })).toBeNull();
  });

  it('returns the latest request, decided ones included', async () => {
    const first = await submit(mira, MIRA_IDEA);
    await decide(first.id, 'declined');
    expect(await getMyAppAccessRequest({ userId: mira })).toMatchObject({
      id: first.id,
      status: 'declined',
    });
    const second = await submit(mira, MIRA_IDEA_AGAIN);
    expect(await getMyAppAccessRequest({ userId: mira })).toMatchObject({
      id: second.id,
      status: 'pending',
      whatToBuild: MIRA_IDEA_AGAIN,
    });
  });
});

describe('listAppAccessRequests', () => {
  it('filters by status, newest first, with the requester’s and reviewer’s usernames', async () => {
    const a = await submit(mira, MIRA_IDEA);
    const b = await submit(tomasz, TOMASZ_IDEA);
    await decide(a.id, 'approved');

    const pending = await listAppAccessRequests({ status: 'pending', limit: 50 });
    expect(pending.items.map((i) => [i.id, i.username])).toEqual([[b.id, 'tomasz_k']]);

    const approved = await listAppAccessRequests({ status: 'approved', limit: 50 });
    expect(approved.items).toEqual([
      expect.objectContaining({
        id: a.id,
        userId: mira,
        username: 'mira_builds',
        reviewedById: moderator,
        reviewedByUsername: 'queue_reviewer',
      }),
    ]);

    const all = await listAppAccessRequests({ limit: 50 });
    expect(all.items.map((i) => i.id)).toEqual([b.id, a.id]);
  });

  it('pages by id with a cursor, and stops', async () => {
    const a = await submit(mira, MIRA_IDEA);
    const b = await submit(tomasz, TOMASZ_IDEA);
    const page1 = await listAppAccessRequests({ limit: 1 });
    expect(page1.items.map((i) => i.id)).toEqual([b.id]);
    expect(page1.nextCursor).toBe(b.id);
    const page2 = await listAppAccessRequests({ limit: 1, cursor: page1.nextCursor! });
    expect(page2.items.map((i) => i.id)).toEqual([a.id]);
    expect(page2.nextCursor).toBeNull();
  });
});

describe('countPendingAppAccessRequests', () => {
  it('is 0 with no requests', async () => {
    expect(await countPendingAppAccessRequests()).toBe(0);
  });

  it('counts only PENDING rows, across people, as a plain number', async () => {
    const a = await submit(mira, MIRA_IDEA);
    await submit(tomasz, TOMASZ_IDEA);
    expect(await countPendingAppAccessRequests()).toBe(2);

    await decide(a.id, 'declined');
    expect(await countPendingAppAccessRequests()).toBe(1);

    // A declined row stays; the new request is the one that counts.
    await submit(mira, MIRA_IDEA_AGAIN);
    const third = await seedUser('third_builder');
    const c = await submit(third, TOMASZ_IDEA);
    await decide(c.id, 'approved');
    expect(await countPendingAppAccessRequests()).toBe(2);
  });
});

describe('decideAppAccessRequest — approving GRANTS, declining an approved row REVOKES', () => {
  it('🔴 approve: the hub predicate turns true for THAT user only, and their session is refreshed', async () => {
    const req = await submit(mira, MIRA_IDEA);
    await submit(tomasz, TOMASZ_IDEA);
    const decided = await decide(req.id, 'approved');

    expect(decided).toMatchObject({ id: req.id, status: 'approved' });
    expect(decided.reviewedAt).toBeInstanceOf(Date);
    expect(await isApproved(mira)).toBe(true);
    expect(await isApproved(tomasz)).toBe(false);
    // The REQUESTER's session — not the moderator's.
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(refreshSession).toHaveBeenCalledWith(mira, { caller: 'moderation' });

    const [row] = (
      await pg.query<{ reviewedById: number }>(
        'SELECT "reviewedById" FROM "AppAccessRequest" WHERE "id" = $1',
        [req.id]
      )
    ).rows;
    expect(row.reviewedById).toBe(moderator);
  });

  it('🔴 decline of a pending request grants nothing, and still refreshes the requester', async () => {
    const req = await submit(mira, MIRA_IDEA);
    await decide(req.id, 'declined');
    expect(await isApproved(mira)).toBe(false);
    expect(refreshSession).toHaveBeenCalledWith(mira, { caller: 'moderation' });
  });

  it('🔴 revoke: declining an APPROVED request turns the predicate false and refreshes the session', async () => {
    const req = await submit(mira, MIRA_IDEA);
    await decide(req.id, 'approved');
    refreshSession.mockClear();

    const revoked = await decide(req.id, 'declined');
    expect(revoked).toMatchObject({ id: req.id, status: 'declined' });
    expect(await isApproved(mira)).toBe(false);
    expect(refreshSession).toHaveBeenCalledWith(mira, { caller: 'moderation' });
    // A revoked person can ask again.
    await expect(submit(mira, MIRA_IDEA_AGAIN)).resolves.toMatchObject({ status: 'pending' });
  });

  /**
   * Two approved rows for one person is reachable: `submit`'s "already approved?" read and its
   * INSERT are two statements, so a submit that reads before a moderator approves the pending row
   * and inserts after it leaves a second pending row, which a moderator can then approve too. The
   * grant is "EXISTS an approved row", so revoking only the row the moderator clicked would leave
   * the other one granting access.
   */
  const raceIntoTwoApprovedRows = async () => {
    const first = await submit(mira, MIRA_IDEA);
    await decide(first.id, 'approved');
    // The losing half of the race: the INSERT that ran after the approve (the service's read
    // would refuse it now, which is the point — it did not when it ran).
    const [{ id: secondId }] = (
      await pg.query<{ id: number }>(
        `INSERT INTO "AppAccessRequest" ("userId", "whatToBuild") VALUES ($1, $2) RETURNING "id"`,
        [mira, MIRA_IDEA_AGAIN]
      )
    ).rows;
    await decide(secondId, 'approved');
    expect((await rowsFor(mira)).map((r) => r.status)).toEqual(['approved', 'approved']);
    return { firstId: first.id, secondId };
  };

  it('🔴 revoke removes access even when the person holds TWO approved rows', async () => {
    const t = await submit(tomasz, TOMASZ_IDEA);
    await decide(t.id, 'approved');
    const { firstId, secondId } = await raceIntoTwoApprovedRows();
    refreshSession.mockClear();

    const revoked = await decide(firstId, 'declined');
    expect(revoked).toMatchObject({ id: firstId, status: 'declined' });
    expect(await isApproved(mira)).toBe(false);
    expect(await rowsFor(mira)).toEqual([
      { id: firstId, status: 'declined', whatToBuild: MIRA_IDEA },
      { id: secondId, status: 'declined', whatToBuild: MIRA_IDEA_AGAIN },
    ]);
    // Another person's grant is untouched, and only the requester's session is refreshed, once.
    expect(await isApproved(tomasz)).toBe(true);
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(refreshSession).toHaveBeenCalledWith(mira, { caller: 'moderation' });
  });

  it('🔴 declining a PENDING request does not revoke the same person’s approved one', async () => {
    const first = await submit(mira, MIRA_IDEA);
    await decide(first.id, 'approved');
    const [{ id: strayId }] = (
      await pg.query<{ id: number }>(
        `INSERT INTO "AppAccessRequest" ("userId", "whatToBuild") VALUES ($1, $2) RETURNING "id"`,
        [mira, MIRA_IDEA_AGAIN]
      )
    ).rows;

    await expect(decide(strayId, 'declined')).resolves.toMatchObject({
      id: strayId,
      status: 'declined',
    });
    expect((await rowsFor(mira)).map((r) => r.status)).toEqual(['approved', 'declined']);
    expect(await isApproved(mira)).toBe(true);
  });

  it('🔴 a declined request is not re-decided: approving it is a CONFLICT and grants nothing', async () => {
    const req = await submit(mira, MIRA_IDEA);
    await decide(req.id, 'declined');
    refreshSession.mockClear();
    await expect(decide(req.id, 'approved')).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'This request was already declined.',
    });
    expect((await rowsFor(mira)).map((r) => r.status)).toEqual(['declined']);
    expect(await isApproved(mira)).toBe(false);
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it('a second approve of the same request is a CONFLICT', async () => {
    const req = await submit(mira, MIRA_IDEA);
    await decide(req.id, 'approved');
    await expect(decide(req.id, 'approved')).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'This request was already approved.',
    });
  });

  it('a failed session refresh does not undo or fail the decision', async () => {
    const req = await submit(mira, MIRA_IDEA);
    refreshSession.mockRejectedValueOnce(new Error('sysredis down'));
    await expect(decide(req.id, 'approved')).resolves.toMatchObject({ status: 'approved' });
    expect(await isApproved(mira)).toBe(true);
  });

  it('is NOT_FOUND for an id that does not exist', async () => {
    await expect(decide(9_999, 'approved')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(refreshSession).not.toHaveBeenCalled();
  });
});

describe('decideAppAccessRequest — the applicant is told the outcome', () => {
  it('🔴 approve notifies the REQUESTER once, as approved', async () => {
    const req = await submit(mira, MIRA_IDEA);
    await submit(tomasz, TOMASZ_IDEA);
    await decide(req.id, 'approved');
    expect(notifyAppAccessDecision).toHaveBeenCalledTimes(1);
    expect(notifyAppAccessDecision).toHaveBeenCalledWith({
      userId: mira,
      requestId: req.id,
      decision: 'approved',
      revoked: false,
    });
  });

  it('🔴 declining a pending request notifies once, as declined and not a revoke', async () => {
    const req = await submit(mira, MIRA_IDEA);
    await decide(req.id, 'declined');
    expect(notifyAppAccessDecision).toHaveBeenCalledTimes(1);
    expect(notifyAppAccessDecision).toHaveBeenCalledWith({
      userId: mira,
      requestId: req.id,
      decision: 'declined',
      revoked: false,
    });
  });

  it('🔴 a revoke notifies ONCE as a revoke, even when the sweep declines two approved rows', async () => {
    const first = await submit(mira, MIRA_IDEA);
    await decide(first.id, 'approved');
    const [{ id: secondId }] = (
      await pg.query<{ id: number }>(
        `INSERT INTO "AppAccessRequest" ("userId", "whatToBuild") VALUES ($1, $2) RETURNING "id"`,
        [mira, MIRA_IDEA_AGAIN]
      )
    ).rows;
    await decide(secondId, 'approved');
    notifyAppAccessDecision.mockClear();

    await decide(first.id, 'declined');
    expect((await rowsFor(mira)).map((r) => r.status)).toEqual(['declined', 'declined']);
    expect(notifyAppAccessDecision).toHaveBeenCalledTimes(1);
    expect(notifyAppAccessDecision).toHaveBeenCalledWith({
      userId: mira,
      requestId: first.id,
      decision: 'declined',
      revoked: true,
    });
  });

  it('🔴 declining a stray PENDING row while an approved one stands sends no "not approved" notice', async () => {
    const first = await submit(mira, MIRA_IDEA);
    await decide(first.id, 'approved');
    const [{ id: strayId }] = (
      await pg.query<{ id: number }>(
        `INSERT INTO "AppAccessRequest" ("userId", "whatToBuild") VALUES ($1, $2) RETURNING "id"`,
        [mira, MIRA_IDEA_AGAIN]
      )
    ).rows;
    notifyAppAccessDecision.mockClear();

    await expect(decide(strayId, 'declined')).resolves.toMatchObject({ status: 'declined' });
    expect(await isApproved(mira)).toBe(true);
    expect(notifyAppAccessDecision).not.toHaveBeenCalled();

    // Positive control: with no standing grant, the same decline does notify.
    const t = await submit(tomasz, TOMASZ_IDEA);
    await decide(t.id, 'declined');
    expect(notifyAppAccessDecision).toHaveBeenCalledTimes(1);
    expect(notifyAppAccessDecision).toHaveBeenCalledWith(
      expect.objectContaining({ userId: tomasz, decision: 'declined', revoked: false })
    );
  });

  it('a refused decide notifies nobody: second approve, re-deciding a declined row, unknown id', async () => {
    const a = await submit(mira, MIRA_IDEA);
    await decide(a.id, 'approved');
    const b = await submit(tomasz, TOMASZ_IDEA);
    await decide(b.id, 'declined');
    // Positive control: the two real transitions above did notify, so the spy is wired.
    expect(notifyAppAccessDecision).toHaveBeenCalledTimes(2);
    notifyAppAccessDecision.mockClear();

    await expect(decide(a.id, 'approved')).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(decide(b.id, 'approved')).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(decide(b.id, 'declined')).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(decide(9_999, 'declined')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(notifyAppAccessDecision).not.toHaveBeenCalled();
  });

  it('🔴 a REJECTED notification does not fail or undo the decision', async () => {
    const req = await submit(mira, MIRA_IDEA);
    notifyAppAccessDecision.mockRejectedValueOnce(new Error('notifications down'));
    await expect(decide(req.id, 'approved')).resolves.toMatchObject({
      id: req.id,
      status: 'approved',
    });
    expect(notifyAppAccessDecision).toHaveBeenCalledTimes(1);
    expect(await isApproved(mira)).toBe(true);
    expect(refreshSession).toHaveBeenCalledWith(mira, { caller: 'moderation' });
  });

  it('🔴 a notification that throws SYNCHRONOUSLY does not fail the decision either', async () => {
    const req = await submit(mira, MIRA_IDEA);
    notifyAppAccessDecision.mockImplementationOnce(() => {
      throw new Error('bad import');
    });
    await expect(decide(req.id, 'declined')).resolves.toMatchObject({
      id: req.id,
      status: 'declined',
    });
    expect((await rowsFor(mira)).map((r) => r.status)).toEqual(['declined']);
  });
});
