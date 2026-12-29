import { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { pgliteKysely } from '~/__tests__/pglite-kysely';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.db);
  return { kyselyRead: db, kyselyWrite: db };
});

// Read when the lag helpers load.
setEnv({ REPLICATION_LAG_DELAY: 5 });
const { getDbWithoutLag } = await import('~/server/db/db-lag-helpers');
const { setVersionShowcaseOpensOn } = await import('../version-showcase-curation.service');

const VERSION = 100;
const MODEL = 10;
const CREATOR = 1;

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(`CREATE TABLE "ModelVersion" (id int PRIMARY KEY, meta jsonb NOT NULL)`);
  dbMock.dbWrite.modelVersion.findUnique.mockResolvedValue({
    id: VERSION,
    model: { id: MODEL, userId: CREATOR },
  } as never);
});

beforeEach(async () => {
  installFakeCacheRedis();
  await holder.db.exec(`
    DELETE FROM "ModelVersion";
    INSERT INTO "ModelVersion" VALUES (${VERSION}, '{"needsReview": true}'), (101, '{}');
  `);
});

const metas = async () =>
  (await holder.db.query<{ meta: object }>('SELECT meta FROM "ModelVersion" ORDER BY id')).rows.map(
    (row) => row.meta
  );
const set = (userId: number, isModerator = false) =>
  setVersionShowcaseOpensOn({ modelVersionId: VERSION, opensOn: 'audio', userId, isModerator });

it('saves the creator’s choice on that version and keeps the rest of its meta', async () => {
  await set(CREATOR);
  expect(await metas()).toEqual([{ needsReview: true, showcaseOpensOn: 'audio' }, {}]);
});

it('sends the reads right after a save to the primary', async () => {
  expect(await getDbWithoutLag('model', MODEL)).toBe(dbMock.dbRead);
  await set(CREATOR);
  expect(await getDbWithoutLag('model', MODEL)).toBe(dbMock.dbWrite);
  expect(await getDbWithoutLag('modelVersion', VERSION)).toBe(dbMock.dbWrite);
});

it('refuses anyone but the creator or a moderator', async () => {
  await expect(set(2)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(await metas()).toEqual([{ needsReview: true }, {}]);
  await set(2, true);
  expect((await metas())[0]).toHaveProperty('showcaseOpensOn', 'audio');
});
