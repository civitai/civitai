import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

/**
 * Memorializing an account revokes its recipe runner authorizations, against the runner table: the
 * moderator's memorial effects revoke every runner's, and reversing does not bring them back.
 */

let pg: PGlite;
vi.mock('~/server/db/kyselyDb', () => ({
  kyselyWrite: pgliteKysely(() => pg),
  kyselyRead: pgliteKysely(() => pg),
}));
const { proposeMemorial, confirmMemorial, reverseMemorial } = await import(
  '~/server/services/memorial.service'
);
const { memorialEffects } = await import('~/server/services/memorial-moderator');

const USER = 990400002;
const OTHER_USER = 990400003;

beforeAll(async () => {
  pg = await PGlite.create();
  await pg.exec(`CREATE TABLE "User" (
    "id" INTEGER PRIMARY KEY, "username" TEXT, "flags" INTEGER NOT NULL DEFAULT 0,
    "meta" JSONB DEFAULT '{}', "deletedAt" TIMESTAMP(3), "bannedAt" TIMESTAMP(3)
  )`);
  await pg.exec(`CREATE TABLE runner_run_authorizations (
    id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, runner_client_id TEXT NOT NULL,
    revoked_at TIMESTAMPTZ, revoked_reason TEXT
  )`);
});

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  dbMock.dbWrite.$queryRaw.mockImplementation(pgliteRaw(pg).queryRaw as never);
  dbMock.dbRead.$queryRaw.mockImplementation(pgliteRaw(pg).queryRaw as never);
  dbMock.dbWrite.$executeRaw.mockImplementation(pgliteRaw(pg).executeRaw as never);
  await pg.exec('DELETE FROM "User"; DELETE FROM runner_run_authorizations');
  await pg.query('INSERT INTO "User" (id, username) VALUES ($1, $2)', [USER, 'zavy']);
  await pg.query(
    `INSERT INTO runner_run_authorizations (id, user_id, runner_client_id, revoked_at, revoked_reason)
     VALUES ('a1', $1, 'runner-a', NULL, NULL), ('a2', $1, 'runner-b', NULL, NULL),
            ('a3', $1, 'runner-a', '2026-11-01T00:00:00Z', 'disconnected'),
            ('o1', $2, 'runner-a', NULL, NULL)`,
    [USER, OTHER_USER]
  );
});

const authorizations = async () =>
  (
    await pg.query<{ id: string; revoked: boolean; revoked_reason: string | null }>(
      `SELECT id, revoked_at IS NOT NULL AS revoked, revoked_reason
         FROM runner_run_authorizations ORDER BY id`
    )
  ).rows;

/** What the user's own authorizations look like once revoked for `reason`; the other user's is live. */
const revokedFor = (reason: string) => [
  { id: 'a1', revoked: true, revoked_reason: reason },
  { id: 'a2', revoked: true, revoked_reason: reason },
  { id: 'a3', revoked: true, revoked_reason: 'disconnected' },
  { id: 'o1', revoked: false, revoked_reason: null },
];

describe('memorialization and run authorizations', () => {
  const effects = {
    ...memorialEffects,
    invalidateSession: vi.fn(async () => undefined),
    refreshSession: vi.fn(async () => undefined),
    expireUserApiKeys: vi.fn(async () => ({ expired: 0, orchestratorConfirmed: true })),
    bustUserCreator: vi.fn(async () => undefined),
    syncEventStanding: vi.fn(async () => undefined),
  };
  const memorialize = async () => {
    await proposeMemorial({
      userId: USER,
      actorId: 7,
      basis: 'attestation',
      tributes: [{ label: 'Tribute', url: 'https://civitai.red/models/1/tribute' }],
    });
    const { meta } = (
      await pg.query<{ meta: { memorial: { proposedAt: string } } }>(
        'SELECT meta FROM "User" WHERE id = $1',
        [USER]
      )
    ).rows[0];
    return confirmMemorial(
      { userId: USER, actorId: 8, proposedAt: meta.memorial.proposedAt },
      effects
    );
  };

  it("revokes every runner's live authorizations of the account, as memorialized", async () => {
    const result = await memorialize();
    expect(result).toMatchObject({ runnerAuthorizationsRevoked: true });
    expect(await authorizations()).toEqual(revokedFor('memorialized'));
  });

  it('leaves them revoked when the memorialization is reversed', async () => {
    await memorialize();
    await reverseMemorial({ userId: USER }, effects);
    expect(await authorizations()).toEqual(revokedFor('memorialized'));
  });

  it('says so when they could not be revoked', async () => {
    await pg.exec(
      'ALTER TABLE runner_run_authorizations RENAME COLUMN revoked_reason TO reason_old'
    );
    try {
      const result = await memorialize();
      expect(result).toMatchObject({ runnerAuthorizationsRevoked: false, keysRevoked: true });
    } finally {
      await pg.exec(
        'ALTER TABLE runner_run_authorizations RENAME COLUMN reason_old TO revoked_reason'
      );
    }
  });
});
