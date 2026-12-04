import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';

/**
 * Entries on the ScanMinorReviewTagLocked row cannot be removed from the ScanMinorReviewTag list,
 * and with no Locked row nothing can be. Every edit and refused removal is logged.
 */

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle, logToAxiom } = vi.hoisted(() => ({
  dbHandle: { current: null as unknown },
  logToAxiom: vi.fn(),
}));
vi.mock('../db', () => ({
  get dbRead() {
    return dbHandle.current;
  },
  get dbWrite() {
    return dbHandle.current;
  },
}));
vi.mock('../redis', () => ({ getRedis: vi.fn() }));
vi.mock('../cache', () => ({ bustKeyBestEffort: vi.fn(async () => true) }));
vi.mock('../axiom', () => ({ logToAxiom }));
vi.mock('../mod-activity', () => ({ recordModActivity: vi.fn() }));

const { BlocklistProtectedEntryError, removeBlocklistItems, upsertBlocklist } = await import(
  '../blocklist.service'
);

const LIST_ROW = 1;
const LIST = ['zorb kept', 'zorb other', 'zorb loose'];

let pg: PGlite;
beforeAll(async () => {
  pg = await freshPglite();
  await pg.exec(`
    CREATE TABLE "Blocklist" (
      "id" SERIAL PRIMARY KEY,
      "type" TEXT NOT NULL,
      "data" TEXT[] NOT NULL,
      "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP NOT NULL DEFAULT now()
    );
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(pg) });
});
afterAll(async () => {
  dbHandle.current = null;
  await pg.close();
});

async function seed(locked: string[] | null) {
  await pg.exec(`TRUNCATE "Blocklist" RESTART IDENTITY;`);
  await pg.query(`INSERT INTO "Blocklist" ("type", "data") VALUES ('ScanMinorReviewTag', $1)`, [
    LIST,
  ]);
  if (locked)
    await pg.query(
      `INSERT INTO "Blocklist" ("type", "data") VALUES ('ScanMinorReviewTagLocked', $1)`,
      [locked]
    );
}

async function listData() {
  const { rows } = await pg.query<{ data: string[] }>(
    `SELECT "data" FROM "Blocklist" WHERE "id" = $1`,
    [LIST_ROW]
  );
  return rows[0].data;
}

const remove = (items: string[]) =>
  removeBlocklistItems({ id: LIST_ROW, type: 'ScanMinorReviewTag', items, userId: 42 });

const listChangeLogs = () =>
  logToAxiom.mock.calls
    .map(([entry]) => entry as { name: string; payload: Record<string, unknown> })
    .filter((entry) => entry.name === 'scan-minor-review-list-change');

beforeEach(() => logToAxiom.mockReset());

describe('removing from the scan minor review list', () => {
  it('removes an unprotected entry and logs the edit', async () => {
    await seed(['zorb kept']);
    await expect(remove(['zorb loose'])).resolves.toMatchObject({ count: 1 });
    expect(await listData()).toEqual(['zorb kept', 'zorb other']);
    expect(listChangeLogs()).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          userId: 42,
          rowId: LIST_ROW,
          activity: 'remove',
          entries: ['zorb loose'],
          countDelta: -1,
          time: expect.any(String),
        }),
      }),
    ]);
  });

  it('refuses a request naming a protected entry, removes nothing, and logs the refusal', async () => {
    await seed(['zorb kept']);
    const attempt = remove(['zorb loose', 'zorb kept']);
    await expect(attempt).rejects.toBeInstanceOf(BlocklistProtectedEntryError);
    await expect(attempt).rejects.toMatchObject({ entries: ['zorb kept'] });
    expect(await listData()).toEqual(LIST);
    expect(listChangeLogs()).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          userId: 42,
          rowId: LIST_ROW,
          activity: 'remove',
          refused: 'protected',
          entries: ['zorb loose', 'zorb kept'],
        }),
      }),
    ]);
  });

  it('matches a protected entry whatever spelling either side uses', async () => {
    await seed(['Zorb_Kept']);
    await expect(remove(['ZORB KEPT'])).rejects.toBeInstanceOf(BlocklistProtectedEntryError);
    expect(await listData()).toEqual(LIST);
  });

  it('refuses every removal when the protected row is missing', async () => {
    await seed(null);
    const attempt = remove(['zorb loose']);
    await expect(attempt).rejects.toBeInstanceOf(BlocklistProtectedEntryError);
    await expect(attempt).rejects.toMatchObject({ entries: null });
    expect(await listData()).toEqual(LIST);
  });

  it('refuses every removal when the protected row is empty', async () => {
    await seed([]);
    await expect(remove(['zorb loose'])).rejects.toMatchObject({ entries: null });
    expect(await listData()).toEqual(LIST);
  });

  it('protects entries on every protected row, ignoring stray spaces', async () => {
    await seed(['zorb other']);
    await pg.query(
      `INSERT INTO "Blocklist" ("type", "data") VALUES ('ScanMinorReviewTagLocked', $1)`,
      [[' zorb kept ']]
    );
    await expect(remove(['zorb kept'])).rejects.toMatchObject({ entries: ['zorb kept'] });
    expect(await listData()).toEqual(LIST);
  });

  it('leaves other lists alone', async () => {
    await seed(null);
    await pg.query(`INSERT INTO "Blocklist" ("type", "data") VALUES ('EmailDomain', $1)`, [
      ['zorb.example'],
    ]);
    await expect(
      removeBlocklistItems({ id: 2, type: 'EmailDomain', items: ['zorb.example'], userId: 42 })
    ).resolves.toMatchObject({ count: 1 });
    expect(listChangeLogs()).toEqual([]);
  });
});

describe('adding to the scan minor review list', () => {
  it('logs the edit', async () => {
    await seed(['zorb kept']);
    await expect(
      upsertBlocklist({
        id: LIST_ROW,
        type: 'ScanMinorReviewTag',
        blocklist: ['zorb new'],
        userId: 42,
      })
    ).resolves.toMatchObject({ count: 1 });
    expect(listChangeLogs()).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          userId: 42,
          rowId: LIST_ROW,
          activity: 'add',
          entries: ['zorb new'],
          countDelta: 1,
          time: expect.any(String),
        }),
      }),
    ]);
  });
});
