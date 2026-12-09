import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/logging.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

const { mockFilter } = vi.hoisted(() => ({ mockFilter: vi.fn() }));
vi.mock('~/server/services/profanity-list.service', () => ({
  getServerProfanityFilter: mockFilter,
}));

/**
 * The title-check backfill's selection, classification and stamp write against PGlite over stand-in
 * Model and ModelVersion tables. The filter is a stand-in too: any text containing "flagged" is a hit.
 */

const { assertListCanClear, classifyRows, runTitleBackfill, titleBackfillSchema, writeStamps } =
  await import('~/server/api-routes/admin/temp/model-title-check-backfill');

const hits = (text: string) => text.includes('flagged');
const input = (over: Record<string, unknown> = {}) =>
  titleBackfillSchema.parse({ target: 'models', ...over });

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
});
afterAll(() => db.close());
beforeEach(async () => {
  await db.exec(`DELETE FROM "Model"; DELETE FROM "ModelVersion";`);
  dbMock.dbRead.$queryRaw.mockClear();
  dbMock.dbWrite.$queryRaw.mockClear();
});

const addModel = (
  id: number,
  name: string | null,
  { meta = {}, nsfw = true, status = 'Published', deleted = false } = {}
) =>
  db.query(
    `INSERT INTO "Model" (id, name, nsfw, status, "deletedAt", meta) VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, name, nsfw, status, deleted ? new Date() : null, JSON.stringify(meta)]
  );
const addVersion = (id: number, modelId: number, name: string) =>
  db.query(`INSERT INTO "ModelVersion" (id, "modelId", name, meta) VALUES ($1,$2,$3,'{}')`, [
    id,
    modelId,
    name,
  ]);
const metaOf = async (table: 'Model' | 'ModelVersion', id: number) =>
  (
    await db.query<{ meta: Record<string, { name?: string } & Record<string, unknown>> }>(
      `SELECT meta FROM "${table}" WHERE id = $1`,
      [id]
    )
  ).rows[0].meta;

describe('classifyRows', () => {
  it('sorts clean, hit, held, already stamped and blank', () => {
    const rows = [
      { id: 1, name: 'Plain', meta: {} },
      { id: 2, name: 'a flagged one', meta: {} },
      { id: 3, name: 'Held', meta: { comFaceRemoved: { reason: 'detected' } } },
      { id: 4, name: 'Done', meta: { comTitleChecked: { name: 'Done' } } },
      { id: 5, name: '  ', meta: {} },
      { id: 6, name: 'Matched', meta: { profanityMatches: ['x'] } },
      { id: 7, name: 'Retitled', meta: { comTitleChecked: { name: 'Old name' } } },
    ];
    const { counts, stamp, hitIds } = classifyRows(rows, 'models', hits);
    expect(counts).toEqual({ scanned: 7, alreadyStamped: 1, alreadyHeld: 2, hit: 2, clean: 2 });
    expect(stamp.map((row) => row.id)).toEqual([1, 7]);
    expect(hitIds).toEqual([2]);
  });

  it('holds a stored intent detection nobody overturned, lock or not', () => {
    const rows = [
      { id: 1, name: 'Detected', meta: { comFaceIntent: { detected: true } } },
      { id: 2, name: 'Overturned', meta: { comFaceIntent: { detected: true, overturnedAt: 'x' } } },
    ];
    const { counts, stamp } = classifyRows(rows, 'models', hits);
    expect(counts.alreadyHeld).toBe(1);
    expect(stamp.map((row) => row.id)).toEqual([2]);
  });

  it('does not read a version as held for its own meta', () => {
    const rows = [{ id: 1, name: 'v1', meta: { profanityMatches: ['x'] } }];
    expect(classifyRows(rows, 'versions', hits).counts.clean).toBe(1);
  });
});

describe('runTitleBackfill models', () => {
  it('a dry run counts, writes nothing and never touches the write client', async () => {
    await addModel(1, 'Plain');
    await addModel(2, 'a flagged one');
    const result = await runTitleBackfill(input(), { hits });
    expect(result).toMatchObject({
      dryRun: true,
      wouldStamp: 1,
      counts: { scanned: 2, clean: 1, hit: 1 },
      sampleHitIds: [2],
      nextAfterId: null,
    });
    expect(await metaOf('Model', 1)).toEqual({});
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
  });

  it('a write stamps the clean title of a published mature model and nothing else', async () => {
    await addModel(1, 'Plain', { meta: { keep: 1 } });
    await addModel(2, 'a flagged one');
    await addModel(3, 'Held', { meta: { systemNsfwLock: { source: 'com-face-intent' } } });
    await addModel(4, 'Not mature', { nsfw: false });
    await addModel(5, 'Draft', { status: 'Draft' });
    await addModel(6, 'Deleted', { deleted: true });
    const result = await runTitleBackfill(input({ dryRun: false }), { hits });
    expect(result.written).toEqual({ stamped: 1, skippedChanged: 0 });
    expect((await metaOf('Model', 1)).comTitleChecked.name).toBe('Plain');
    expect((await metaOf('Model', 1)).keep).toBe(1);
    for (const id of [2, 3, 4, 5, 6])
      expect(await metaOf('Model', id)).not.toHaveProperty('comTitleChecked');
  });

  it('repairs a meta that is not an object instead of concatenating onto it', async () => {
    await db.query(`INSERT INTO "Model" (id, name, meta) VALUES (1, 'Plain', 'null'::jsonb)`);
    await runTitleBackfill(input({ dryRun: false }), { hits });
    expect((await metaOf('Model', 1)).comTitleChecked.name).toBe('Plain');
  });

  it('a second run stamps nothing new', async () => {
    await addModel(1, 'Plain');
    await runTitleBackfill(input({ dryRun: false }), { hits });
    const again = await runTitleBackfill(input({ dryRun: false }), { hits });
    expect(again.counts).toMatchObject({ alreadyStamped: 1, clean: 0 });
    expect(again.written).toEqual({ stamped: 0, skippedChanged: 0 });
  });

  it('skips a row renamed between the read and the write, so a stamp never covers other text', async () => {
    await addModel(1, 'Renamed since');
    const result = await writeStamps('models', [{ id: 1, name: 'What the check read' }]);
    expect(result).toEqual({ stamped: 0, skippedChanged: 1 });
    expect(await metaOf('Model', 1)).not.toHaveProperty('comTitleChecked');
  });

  it('pages by id range and reports where the next call starts', async () => {
    for (const id of [1, 2, 3]) await addModel(id, `Model ${id}`);
    const first = await runTitleBackfill(input({ limit: 2 }), { hits });
    expect(first.nextAfterId).toBe(2);
    const second = await runTitleBackfill(input({ limit: 2, afterId: 2 }), { hits });
    expect(second.counts.scanned).toBe(1);
    expect(second.nextAfterId).toBeNull();
  });
});

describe('runTitleBackfill versions', () => {
  it('stamps the clean version names of published mature models only', async () => {
    await addModel(1, 'Plain');
    await addModel(2, 'Not mature', { nsfw: false });
    await addVersion(10, 1, 'v1.0');
    await addVersion(11, 1, 'flagged v2');
    await addVersion(12, 2, 'v1.0');
    const result = await runTitleBackfill(input({ target: 'versions', dryRun: false }), { hits });
    expect(result.counts).toMatchObject({ scanned: 2, clean: 1, hit: 1 });
    expect((await metaOf('ModelVersion', 10)).comNameChecked.name).toBe('v1.0');
    expect(await metaOf('ModelVersion', 11)).not.toHaveProperty('comNameChecked');
    expect(await metaOf('ModelVersion', 12)).not.toHaveProperty('comNameChecked');
  });
});

describe('which profanity list may clear a title', () => {
  it.each(['managed'])('accepts the %s list', (source) => {
    expect(() => assertListCanClear(source)).not.toThrow();
  });
  it.each(['shipped', 'fallback', 'stale'])(
    'aborts on the %s list, so nothing is stamped against it',
    (source) => {
      expect(() => assertListCanClear(source)).toThrow(/not the managed list/);
    }
  );
});

describe('runTitleBackfill reading the list itself', () => {
  const listOf = (source: string) => ({
    filter: { evaluateContent: () => ({ shouldMarkNSFW: false, metrics: { matchCount: 0 } }) },
    source,
  });

  it('writes nothing and says why when only the fallback list is loaded', async () => {
    await addModel(1, 'Plain');
    mockFilter.mockResolvedValue(listOf('fallback'));
    await expect(runTitleBackfill(input({ dryRun: false }))).rejects.toThrow(
      /not the managed list/
    );
    expect(await metaOf('Model', 1)).not.toHaveProperty('comTitleChecked');
  });

  it('stamps through the route path when the managed list is loaded', async () => {
    await addModel(1, 'Plain');
    mockFilter.mockResolvedValue(listOf('managed'));
    await runTitleBackfill(input({ dryRun: false }));
    expect((await metaOf('Model', 1)).comTitleChecked.name).toBe('Plain');
  });
});
