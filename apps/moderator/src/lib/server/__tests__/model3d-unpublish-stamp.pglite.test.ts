import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';

/** A moderator's 3D model unpublish leaves the stamp the owner cannot republish over. */

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));

vi.mock('../db', () => ({
  get dbRead() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
  get dbWrite() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
}));
vi.mock('../cache', () => ({ bustCachedObject: vi.fn(async () => undefined) }));

const { unpublishModel3d } = await import('../model3d.service');

const OWNER = 7;
const MOD = 1;
let db: PGlite;

beforeEach(async () => {
  db = await freshPglite();
  await db.exec(`
    CREATE TABLE "Model3D" (
      id INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL, status TEXT NOT NULL,
      meta JSONB NOT NULL DEFAULT '{}', "deletedAt" TIMESTAMP(3)
    );
    INSERT INTO "Model3D" (id, "userId", status, meta) VALUES
      (1, ${OWNER}, 'Published', '{"keep": "me"}'),
      (2, ${OWNER}, 'Published', '[1]');
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(db) });
});

afterEach(async () => {
  dbHandle.current = null;
  await db.close();
});

const row = async (id: number) =>
  (
    await db.query<{ status: string; meta: unknown }>(
      `SELECT status, meta FROM "Model3D" WHERE id = ${id}`
    )
  ).rows[0];

describe('unpublishModel3d', () => {
  it('🔴 a moderator’s unpublish stamps meta and keeps the rest', async () => {
    await unpublishModel3d({ id: 1, userId: MOD });

    expect(await row(1)).toMatchObject({
      status: 'Unpublished',
      meta: { keep: 'me', unpublishedBy: MOD, unpublishedReason: 'other' },
    });
  });

  it('stamps a row whose meta is not an object', async () => {
    await unpublishModel3d({ id: 2, userId: MOD });

    expect(await row(2)).toMatchObject({ status: 'Unpublished', meta: { unpublishedBy: MOD } });
  });

  it('the owner’s own unpublish leaves no stamp', async () => {
    await unpublishModel3d({ id: 1, userId: OWNER });

    expect(await row(1)).toEqual({ status: 'Unpublished', meta: { keep: 'me' } });
  });
});
