import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock, redisMock } from '~/__tests__/mocks';
import '~/__tests__/mocks/logging.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

/**
 * POST /api/admin/temp/model-title-check-backfill through the real moderator-endpoint wrapper,
 * over PGlite stand-in tables and the profanity service's own reader seam (no module mock of it).
 */

// The auth-session seam: no process-boundary alternative; one baselined own-module mock.
const { mockServerSession } = vi.hoisted(() => ({ mockServerSession: vi.fn() }));
vi.mock('~/server/auth/get-server-auth-session', () => ({
  getServerAuthSession: mockServerSession,
}));
vi.mock('~/server/clickhouse/client', () => ({
  Tracker: class {
    retoolAudit = vi.fn();
  },
}));
vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));
const { default: route } = await import(
  '~/server/api-routes/admin/temp/model-title-check-backfill'
);
const { setProfanityListReaderForTests } = await import('~/server/services/profanity-list.service');

const BLOCKED = 'zqvoxblat';

function call(body: unknown) {
  const req = { method: 'POST', headers: {}, body, query: {} };
  let status = 200;
  let payload: any;
  const res = {
    status(code: number) {
      status = code;
      return res;
    },
    json(b: unknown) {
      payload = b;
      return res;
    },
    setHeader: vi.fn(),
    end() {
      return res;
    },
  };
  return route(req as never, res as never).then(() => ({ status, payload }));
}

const asModerator = () =>
  mockServerSession.mockResolvedValue({
    user: { id: 7, isModerator: true, permissions: [], bannedAt: null },
  });

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "Model" (
      id int PRIMARY KEY, name text, nsfw boolean NOT NULL DEFAULT true,
      status text NOT NULL DEFAULT 'Published', "deletedAt" timestamp(3), meta jsonb
    );
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL, name text, meta jsonb);
  `);
  const raw = pgliteRaw(db);
  for (const client of [dbMock.dbRead, dbMock.dbWrite]) {
    client.$queryRaw.mockImplementation(raw.queryRaw as never);
    client.$executeRaw.mockImplementation(raw.executeRaw as never);
  }
  setProfanityListReaderForTests({
    read: async () => ({ blocked: [BLOCKED], allowed: null, source: 'managed' }),
  });
});
afterAll(() => {
  setProfanityListReaderForTests();
  return db.close();
});
beforeEach(async () => {
  await db.exec(`DELETE FROM "Model"; DELETE FROM "ModelVersion";`);
  vi.clearAllMocks();
  const multi = () => ({
    set: vi.fn().mockReturnThis(),
    incr: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue(['OK', 1]),
  });
  redisMock.sysRedis.multi.mockImplementation(multi);
  redisMock.sysRedis.ttl.mockResolvedValue(60);
  asModerator();
});

const addModel = (id: number, name: string) =>
  db.query(`INSERT INTO "Model" (id, name, meta) VALUES ($1, $2, '{}')`, [id, name]);
const stamped = async (id: number) =>
  (await db.query<{ meta: Record<string, unknown> }>(`SELECT meta FROM "Model" WHERE id=$1`, [id]))
    .rows[0].meta.comTitleChecked;

describe('POST /api/admin/temp/model-title-check-backfill', () => {
  it('refuses a signed-in user who is not a moderator, reading and writing nothing', async () => {
    await addModel(1, 'Plain');
    mockServerSession.mockResolvedValue({
      user: { id: 8, isModerator: false, permissions: [], bannedAt: null },
    });
    const { status } = await call({ target: 'models', dryRun: false });
    expect(status).toBe(403);
    expect(await stamped(1)).toBeUndefined();
    expect(dbMock.dbRead.$queryRaw).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
  });

  it('refuses a signed-out caller', async () => {
    mockServerSession.mockResolvedValue(null);
    expect((await call({ target: 'models' })).status).toBe(401);
  });

  it('defaults to a dry run that counts the clean and flagged titles and writes nothing', async () => {
    await addModel(1, 'Plain');
    await addModel(2, `has ${BLOCKED} in it`);
    const { status, payload } = await call({ target: 'models' });
    expect(status).toBe(200);
    expect(payload).toMatchObject({
      dryRun: true,
      counts: { scanned: 2, clean: 1, hit: 1 },
      wouldStamp: 1,
      nextAfterId: null,
    });
    expect(JSON.stringify(payload)).not.toContain('Plain');
    expect(await stamped(1)).toBeUndefined();
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('a write run stamps the clean title, which proves the dry run above could have written', async () => {
    await addModel(1, 'Plain');
    const { payload } = await call({ target: 'models', dryRun: false });
    expect(payload.written).toEqual({ stamped: 1, skippedChanged: 0 });
    expect(await stamped(1)).toMatchObject({ name: 'Plain' });
  });

  it('advances the cursor a page at a time and ends with null', async () => {
    for (const id of [1, 2, 3]) await addModel(id, `Model ${id}`);
    const first = (await call({ target: 'models', limit: 2 })).payload;
    expect(first.nextAfterId).toBe(2);
    const second = (await call({ target: 'models', limit: 2, afterId: first.nextAfterId })).payload;
    expect(second.counts.scanned).toBe(1);
    expect(second.nextAfterId).toBeNull();
  });
});
