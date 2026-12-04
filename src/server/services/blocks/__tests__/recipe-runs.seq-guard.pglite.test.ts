import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import {
  memorySeqStore,
  pgSeqStore,
  SeqGuard,
  type SeqStore,
} from '~/server/services/blocks/recipe-runs.origin-sig';

/** `SeqGuard` over the Postgres store, on the table its migration creates, and over the memory store. */

const MIGRATION = join(
  __dirname,
  '../../../../../packages/civitai-db-schema/prisma/migrations/20280105120000_recipe_run_seq/migration.sql'
);
const holder = { pg: null as unknown as PGlite };
const db = pgliteKysely(() => holder.pg);

beforeAll(async () => {
  holder.pg = await PGlite.create();
  await holder.pg.exec(readFileSync(MIGRATION, 'utf8'));
});
afterAll(async () => {
  await holder.pg.close();
});
beforeEach(async () => {
  await holder.pg.exec('TRUNCATE "RecipeRunSeq"');
});

describe.each<[string, () => SeqStore]>([
  ['Postgres', () => pgSeqStore(db)],
  ['memory', () => memorySeqStore()],
])('SeqGuard over the %s store', (_name, makeStore) => {
  it('compares seqs as integers, so 9 is below 10 whatever their width', async () => {
    const g = new SeqGuard(makeStore());
    expect(await g.accept('u', '10', 'r2')).toBe(true);
    expect(await g.accept('u', '9', 'r1')).toBe(false);
    expect(await g.accept('u', '010', 'r2')).toBe(true);
    expect(await g.accept('u', '11', 'r3')).toBe(true);
    expect(await g.accept('u', '10', 'r2')).toBe(false);
  });

  it('accepts an equal seq only for the same rev', async () => {
    const g = new SeqGuard(makeStore());
    expect(await g.accept('u', '5', 'r1')).toBe(true);
    expect(await g.accept('u', '5', 'r1')).toBe(true);
    expect(await g.accept('u', '5', 'r2')).toBe(false);
  });

  it('refuses a seq that is not a decimal integer, without asking the store', async () => {
    const g = new SeqGuard({
      accept: async () => {
        throw new Error('asked');
      },
    });
    expect(await g.accept('u', '-1', 'r')).toBe(false);
  });

  it('keeps each URN apart', async () => {
    const g = new SeqGuard(makeStore());
    expect(await g.accept('a', '5', 'r')).toBe(true);
    expect(await g.accept('b', '1', 'r')).toBe(true);
  });
});

describe('SeqGuard over the Postgres store, across restarts and pods', () => {
  it('a fresh guard over the same table still refuses the replayed lower seq', async () => {
    expect(await new SeqGuard(pgSeqStore(db)).accept('u', '7', 'r7')).toBe(true);
    // A restart, or another pod: nothing carried over in process memory.
    const after = new SeqGuard(pgSeqStore(db));
    expect(await after.accept('u', '6', 'r6')).toBe(false);
    expect(await after.accept('u', '7', 'r-other')).toBe(false);
    expect(await after.accept('u', '7', 'r7')).toBe(true);
  });

  it('advances only forward when two guards race on one URN', async () => {
    const [x, y] = [new SeqGuard(pgSeqStore(db)), new SeqGuard(pgSeqStore(db))];
    await Promise.all([
      x.accept('u', '3', 'r3'),
      y.accept('u', '9', 'r9'),
      x.accept('u', '4', 'r4'),
    ]);
    const row = await holder.pg.query<{ seq: string; rev: string }>(
      'SELECT seq::text, rev FROM "RecipeRunSeq" WHERE urn = $1',
      ['u']
    );
    expect(row.rows).toEqual([{ seq: '9', rev: 'r9' }]);
  });

  it('writes nothing when an equal seq is read again', async () => {
    const g = new SeqGuard(pgSeqStore(db));
    await g.accept('u', '5', 'r5');
    await holder.pg.exec(`UPDATE "RecipeRunSeq" SET "updatedAt" = '2020-01-01'`);
    expect(await g.accept('u', '5', 'r5')).toBe(true);
    const row = await holder.pg.query<{ at: string }>(
      'SELECT "updatedAt"::text AS at FROM "RecipeRunSeq"'
    );
    expect(row.rows[0].at.startsWith('2020-01-01')).toBe(true);
  });
});
