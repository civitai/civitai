import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import type * as ModelService from '~/server/services/model.service';
import type * as ModelPoiMinor from '~/server/services/text-scan/actions/model-poi-minor';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

// What a minor hash rollback writes to the model row, against real Postgres.

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({
  db: null as unknown as PGlite,
  realStamp: null as unknown as (...args: never[]) => Promise<number>,
}));
const {
  mockSetModelMinor,
  mockRestoreOwnerFlagOverride,
  mockReassertPoi,
  mockStampAppeal,
  mockSettle,
  SCANNED_HASH,
} = vi.hoisted(() => ({
  mockSetModelMinor: vi.fn(),
  mockRestoreOwnerFlagOverride: vi.fn(),
  mockReassertPoi: vi.fn(),
  mockStampAppeal: vi.fn(),
  mockSettle: vi.fn(),
  SCANNED_HASH: 'scanned-text',
}));

vi.mock('~/server/services/model.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelService>()),
  setModelMinor: mockSetModelMinor,
  restoreOwnerFlagOverride: mockRestoreOwnerFlagOverride,
}));
// A no-op, so a test sees the restore write alone, not the reassert that would repair it.
vi.mock('~/server/services/text-scan/actions/model-poi-minor', async (importOriginal) => {
  const actual = await importOriginal<typeof ModelPoiMinor>();
  holder.realStamp = actual.stampModelTextScanAppeal as never;
  return {
    ...actual,
    reassertModelPoiRestrictions: mockReassertPoi,
    stampModelTextScanAppeal: mockStampAppeal,
  };
});
// The text-scan side of a ruling: the flag stands on the scanned text, and the ruling records.
vi.mock('~/server/services/text-scan/flag-snapshot', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readTextScanFlags: () => ({ minor: { textHash: SCANNED_HASH } }),
  hasOpenTextScanFlag: () => true,
}));
vi.mock('~/server/services/text-scan/actions/redetection', () => ({
  withResolutionLock: (_: number, __: string, fn: () => unknown) => fn(),
  hasOpenModelAppeal: async () => false,
}));
vi.mock('~/server/services/text-scan/actions/appeal-text-hash', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  settleFlagAppealsAfterModeratorLift: mockSettle,
}));
vi.mock('~/server/services/creator-gallery-hidden-users.service', () => ({
  bustModelGallerySettings: vi.fn(),
  getCreatorGalleryHiddenUserIds: vi.fn(),
}));
vi.mock('~/server/services/image.service', () => ({ queueImageSearchIndexUpdate: vi.fn() }));
vi.mock('~/server/services/image-models-reindex.service', () => ({
  queueDocumentsForImageMinorChanges: vi.fn(async () => undefined),
}));

// Inlined as literals: the statements bind JSON keys untyped (`meta ? $1`), which the real driver
// sends as text but PGlite refuses to infer.
function literal(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `ARRAY[${value.map(literal).join(', ')}]`;
  return `'${String(value).replace(/'/g, "''")}'`;
}

function run(strings: TemplateStringsArray, values: unknown[]) {
  const flat = Prisma.sql(strings, ...(values as never[]));
  const text = flat.text.replace(/\$(\d+)/g, (_, i: string) => literal(flat.values[Number(i) - 1]));
  return holder.db.query(text);
}

const query = (async (strings: TemplateStringsArray, ...values: unknown[]) =>
  (await run(strings, values)).rows) as never;
dbMock.dbWrite.$executeRaw.mockImplementation(
  (async (strings: TemplateStringsArray, ...values: unknown[]) =>
    (await run(strings, values)).affectedRows ?? 0) as never
);
dbMock.dbRead.$queryRaw.mockImplementation(query);
dbMock.dbWrite.$queryRaw.mockImplementation(query);

const {
  rollbackMinorHashAutoFlags,
  revertMinorHashAutoFlag,
  confirmMinorHashAutoFlag,
  findMinorHashMatches,
} = await import('~/server/services/minor-hash.service');
const { ruleModelTextScanFlag } = await import('~/server/services/text-scan/actions/flag-ruling');
const { queueDocumentsForImageMinorChanges } = await import(
  '~/server/services/image-models-reindex.service'
);
dbMock.dbWrite.model.findUnique.mockImplementation(
  (async ({ where }: { where: { id: number } }) =>
    (await holder.db.query(`SELECT * FROM "Model" WHERE id = $1`, [where.id])).rows[0] ??
    null) as never
);

const MODEL_ID = 1;
const MODERATOR_ID = 7;
const MATURE_LEVEL = 31;
const MINOR_LOCKS = ['minor', 'nsfw', 'sfwOnly'];
const UPLOADER_ID = 3;
const FILE_HASH = 'ABC123';

type Seed = {
  poi?: boolean;
  availability?: string;
  snapshot: Record<string, unknown>;
  meta?: Record<string, unknown>;
};

// A model as an automated flag leaves it: minor, SFW-only at the SFW level, with the minor locks.
async function seed({ poi = false, availability = 'Public', snapshot, meta }: Seed) {
  await holder.db.query(
    `INSERT INTO "Model" (id, minor, nsfw, "sfwOnly", poi, availability, "gallerySettings",
       "lockedProperties", meta)
     VALUES ($1, true, false, true, $2, $3, $4::jsonb, '{minor,nsfw,sfwOnly}', $5::jsonb)`,
    [
      MODEL_ID,
      poi,
      availability,
      JSON.stringify({ level: sfwBrowsingLevelsFlag }),
      JSON.stringify({
        minorFlagSnapshot: { source: 'auto', at: '2020-01-01T00:00:00Z', ...snapshot },
        ...meta,
      }),
    ]
  );
}

const row = async () =>
  (
    await holder.db.query<Record<string, unknown>>(`SELECT * FROM "Model" WHERE id = $1`, [
      MODEL_ID,
    ])
  ).rows[0];
const sorted = (locks: unknown) => [...(locks as string[])].sort();

const rollback = () => rollbackMinorHashAutoFlags({ dryRun: false, limit: 10 });

// A mature, unlocked model before the flag.
const mature = {
  prevNsfw: true,
  prevSfwOnly: false,
  prevGalleryLevel: MATURE_LEVEL,
  prevLockedProperties: [],
};
// What an earlier minor flag leaves: SFW-only, not mature.
const sfwOnlyBefore = {
  prevNsfw: false,
  prevSfwOnly: true,
  prevGalleryLevel: sfwBrowsingLevelsFlag,
  prevLockedProperties: [],
};

beforeEach(async () => {
  vi.clearAllMocks();
  loggingMock.logToAxiom.mockResolvedValue(undefined);
  mockReassertPoi.mockResolvedValue(false);
  mockRestoreOwnerFlagOverride.mockResolvedValue(undefined);
  mockStampAppeal.mockResolvedValue(true);
  mockSettle.mockResolvedValue(undefined);
  // The unset a rollback asks for: minor and its locks go, the rating stays as the flag left it.
  mockSetModelMinor.mockImplementation(async ({ id }: { id: number }) => {
    await holder.db.query(
      `UPDATE "Model" SET minor = false,
         "lockedProperties" = array_remove(array_remove(array_remove("lockedProperties",
           'minor'), 'nsfw'), 'sfwOnly')
       WHERE id = $1`,
      [id]
    );
  });
  holder.db = new PGlite();
  await holder.db.exec(`
    CREATE TABLE "Model" (
      id INTEGER PRIMARY KEY, "userId" INTEGER, minor BOOLEAN NOT NULL DEFAULT false,
      nsfw BOOLEAN NOT NULL DEFAULT false, "sfwOnly" BOOLEAN NOT NULL DEFAULT false,
      poi BOOLEAN NOT NULL DEFAULT false, availability TEXT NOT NULL DEFAULT 'Public',
      "gallerySettings" JSONB, "lockedProperties" TEXT[] NOT NULL DEFAULT '{}', meta JSONB,
      status TEXT NOT NULL DEFAULT 'Published', "deletedAt" TIMESTAMP(3)
    );
    CREATE TABLE "Image" (id INTEGER PRIMARY KEY, minor BOOLEAN NOT NULL DEFAULT false);
    CREATE TABLE "ModelVersion" (id INTEGER PRIMARY KEY, "modelId" INTEGER NOT NULL);
    CREATE TABLE "ModelFile" (id INTEGER PRIMARY KEY, "modelVersionId" INTEGER NOT NULL,
      type TEXT NOT NULL);
    CREATE TABLE "ModelFileHash" ("fileId" INTEGER NOT NULL, type TEXT NOT NULL, hash TEXT NOT NULL);
    CREATE TABLE "ModActivity" (
      id SERIAL PRIMARY KEY, "userId" INTEGER, activity TEXT NOT NULL, "entityType" TEXT,
      "entityId" INTEGER, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now()
    );
  `);
});

afterEach(async () => {
  await holder.db.close();
});

describe('a rollback on a model that was minor before the flag', () => {
  const keptMinor = async () => {
    const report = await rollback();

    const after = await row();
    expect(after).toMatchObject({
      minor: true,
      nsfw: false,
      sfwOnly: true,
      gallerySettings: { level: sfwBrowsingLevelsFlag },
    });
    const meta = after.meta as Record<string, unknown>;
    expect(meta.minorFlagSnapshot).toBeUndefined();
    expect(meta.minorHashCleared).toBeDefined();
    expect(mockSetModelMinor).not.toHaveBeenCalled();
    expect(mockRestoreOwnerFlagOverride).not.toHaveBeenCalled();
    expect(report).toMatchObject({
      rolledBack: 0,
      keptMinor: 1,
      failed: 0,
      sample: [{ modelId: MODEL_ID, outcome: 'keptMinor' }],
    });
    return after;
  };

  it('keeps minor when the snapshot recorded it, and puts back only the locks from before', async () => {
    await seed({
      snapshot: { ...sfwOnlyBefore, prevMinor: true, prevLockedProperties: ['tags'] },
      meta: { systemNsfwLock: { at: '2020-01-01T00:00:00Z' } },
    });
    await holder.db.query(`INSERT INTO "Image" (id, minor) VALUES (5, true)`);

    const after = await keptMinor();

    expect(after.lockedProperties).toEqual(['tags']);
    expect(after.meta).not.toHaveProperty('systemNsfwLock');
    expect((await holder.db.query(`SELECT minor FROM "Image" WHERE id = 5`)).rows).toEqual([
      { minor: true },
    ]);
    expect((await holder.db.query(`SELECT activity, "entityId" FROM "ModActivity"`)).rows).toEqual([
      { activity: 'rollbackMinorAutoHash', entityId: MODEL_ID },
    ]);
  });

  it("keeps an older snapshot's minor, the owner's override and the old locks when the override declares minor", async () => {
    const ownerFlagOverride = {
      at: '2019-01-01T00:00:00Z',
      flags: ['minor'],
      prevNsfw: true,
      prevSfwOnly: false,
      prevLockedProperties: ['nsfw'],
    };
    await seed({
      snapshot: { ...mature, prevLockedProperties: ['tags'] },
      meta: { ownerFlagOverride },
    });

    const after = await keptMinor();

    expect((after.meta as Record<string, unknown>).ownerFlagOverride).toEqual(ownerFlagOverride);
    expect(after.lockedProperties).toEqual(['tags']);
  });

  // Only a moderator can clear a minor flag kept on an earlier minor lock.
  it("keeps an older snapshot's minor and the minor locks when it recorded a minor lock", async () => {
    await seed({ snapshot: { ...mature, prevLockedProperties: ['minor', 'tags'] } });

    const after = await keptMinor();

    expect(sorted(after.lockedProperties)).toEqual(sorted([...MINOR_LOCKS, 'tags']));
  });

  it("keeps an older SFW-only snapshot's minor with only the locks from before", async () => {
    await seed({ snapshot: { ...sfwOnlyBefore, prevLockedProperties: ['tags'] } });

    const after = await keptMinor();

    expect(after.lockedProperties).toEqual(['tags']);
  });

  // A seed flags the same uploader's other models automatically; a keep nobody confirmed must not.
  it.each([
    ['does not seed', 'an SFW-only model', { ...sfwOnlyBefore, prevLockedProperties: [] }, []],
    [
      'still seeds',
      'a minor lock',
      { ...mature, prevLockedProperties: ['minor'] },
      [{ modelId: MODEL_ID, userId: UPLOADER_ID }],
    ],
  ])(
    '%s automated repeat-upload flags when it kept minor on %s',
    async (_, __, snapshot, matches) => {
      await seed({ snapshot });
      await holder.db.exec(`
        UPDATE "Model" SET "userId" = ${UPLOADER_ID};
        INSERT INTO "ModelVersion" (id, "modelId") VALUES (1, ${MODEL_ID});
        INSERT INTO "ModelFile" (id, "modelVersionId", type) VALUES (1, 1, 'Model');
        INSERT INTO "ModelFileHash" ("fileId", type, hash) VALUES (1, 'SHA256', '${FILE_HASH}');
      `);

      await keptMinor();

      expect(await findMinorHashMatches(FILE_HASH.toLowerCase())).toEqual(matches);
    }
  );

  it('logs the model when only the SFW-only state kept minor', async () => {
    await seed({ snapshot: sfwOnlyBefore });

    await keptMinor();

    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'minor-hash-rollback', modelId: MODEL_ID }),
      'webhooks'
    );
  });

  it('keeps the real-person locks in the same write, and reasserts the restrictions', async () => {
    await seed({ poi: true, snapshot: { ...sfwOnlyBefore, prevMinor: true } });

    const after = await keptMinor();

    expect(sorted(after.lockedProperties)).toEqual(['nsfw', 'poi', 'sfwOnly']);
    expect(mockReassertPoi).toHaveBeenCalledWith(MODEL_ID);
  });

  it('counts it in a dry run without writing', async () => {
    await seed({ snapshot: { ...mature, prevMinor: true } });

    const report = await rollbackMinorHashAutoFlags({ dryRun: true, limit: 10 });

    expect(report).toMatchObject({ rolledBack: 0, keptMinor: 1 });
    expect((await row()).meta).toHaveProperty('minorFlagSnapshot');
  });
});

describe('a rollback on a model that was not minor before the flag', () => {
  const unset = async () => {
    const report = await rollback();
    expect(report).toMatchObject({ rolledBack: 1, keptMinor: 0, failed: 0 });
    expect(mockSetModelMinor).toHaveBeenCalledTimes(1);
    return row();
  };

  it('unsets minor and puts back the mature rating it recorded', async () => {
    await seed({ snapshot: { ...mature, prevMinor: false } });

    expect(await unset()).toMatchObject({
      minor: false,
      nsfw: true,
      sfwOnly: false,
      gallerySettings: { level: MATURE_LEVEL },
    });
  });

  it.each([
    ['a mature model', mature],
    // Mature and SFW-only is not the state a minor flag leaves.
    ['a mature, SFW-only model', { ...mature, prevSfwOnly: true }],
  ])('unsets minor on an older snapshot that recorded %s', async (_, snapshot) => {
    await seed({ snapshot });

    expect(await unset()).toMatchObject({ minor: false, nsfw: true });
  });

  it('🔴 requeues the documents showing the images it marks minor again', async () => {
    await holder.db.query(`INSERT INTO "Image" (id) VALUES (5)`);
    await seed({ snapshot: { ...mature, prevMinor: false, prevMinorImageIds: [5] } });

    await unset();
    expect(queueDocumentsForImageMinorChanges).toHaveBeenCalledWith({ minorImageIds: [5] });
  });

  it('requeues nothing when the snapshot recorded no minor images (control)', async () => {
    await seed({ snapshot: { ...mature, prevMinor: false } });

    await unset();
    expect(queueDocumentsForImageMinorChanges).not.toHaveBeenCalled();
  });

  // An SFW-only pre-state that the snapshot says was not minor is just an SFW-only model.
  it('unsets minor when the snapshot recorded an SFW-only model that was not minor', async () => {
    await seed({ snapshot: { ...sfwOnlyBefore, prevMinor: false } });

    expect(await unset()).toMatchObject({ minor: false, sfwOnly: true });
  });

  it.each([
    ['a real-person model', { poi: true }, ['nsfw', 'poi', 'sfwOnly', 'tags']],
    ['a private model', { availability: 'Private' }, ['tags']],
  ])('leaves %s SFW-only at the level the flag set', async (_, model, locks) => {
    await seed({
      ...model,
      snapshot: { ...mature, prevMinor: false, prevLockedProperties: ['tags'] },
    });

    const after = await unset();

    expect(after).toMatchObject({
      minor: false,
      nsfw: false,
      sfwOnly: true,
      gallerySettings: { level: sfwBrowsingLevelsFlag },
    });
    expect(sorted(after.lockedProperties)).toEqual(locks);
  });
});

describe('a moderator revert of a minor flag', () => {
  const revert = () => revertMinorHashAutoFlag({ modelId: MODEL_ID, userId: MODERATOR_ID });

  it.each(['auto', 'text-scan'])('undoes a %s flag', async (source) => {
    await seed({ snapshot: { ...mature, prevMinor: false, source } });

    expect(await revert()).toMatchObject({ rolledBack: 1 });
    expect(await row()).toMatchObject({ minor: false });
  });

  it("refuses a moderator's own flag", async () => {
    await seed({ snapshot: { ...mature, prevMinor: false, source: 'manual' } });

    await expect(revert()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await row()).toMatchObject({ minor: true });
  });

  it.each([
    ['refuses', 'after', '+ 1 hour', true],
    ['still undoes', 'before', '- 1 hour', false],
    // The snapshot clock is strict: a set at the same instant as the flag is not a later decision.
    ['still undoes', 'at the same instant as', '+ 0 hours', false],
  ])('%s an automated flag a moderator set minor on %s it', async (_, __, offset, refused) => {
    await seed({ snapshot: { ...mature, prevMinor: false, at: '2020-01-01T00:00:00Z' } });
    await holder.db.query(
      `INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId", "createdAt")
       VALUES ($1, 'setMinor', 'model', $2, '2020-01-01T00:00:00Z'::timestamp ${
         offset[0]
       } interval '${offset.slice(2)}')`,
      [MODERATOR_ID, MODEL_ID]
    );

    if (refused) await expect(revert()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    else await revert();

    expect(await row()).toMatchObject({ minor: refused });
  });

  const confirm = () => confirmMinorHashAutoFlag({ modelId: MODEL_ID, userId: MODERATOR_ID });
  const setMinorRows = async () =>
    (await holder.db.query(`SELECT 1 FROM "ModActivity" WHERE activity = 'setMinor'`)).rows.length;

  it.each([
    ['refuses', false],
    ['keeps minor for a lift', true],
  ])(
    '🔴 %s when a moderator confirms between the refusal check and the write',
    async (_, keepWhenRefused) => {
      await seed({ snapshot: { ...mature, prevMinor: false } });
      // The refusal check reads through dbWrite.$queryRaw; the confirm lands right after it.
      dbMock.dbWrite.$queryRaw.mockImplementationOnce((async (
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        const rows = (await run(strings, values)).rows;
        await confirm();
        return rows;
      }) as never);

      const reverting = revertMinorHashAutoFlag({
        modelId: MODEL_ID,
        userId: MODERATOR_ID,
        keepWhenRefused,
      });
      if (keepWhenRefused) expect(await reverting).toMatchObject({ rolledBack: 0, keptMinor: 1 });
      else await expect(reverting).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      expect(await row()).toMatchObject({ minor: true });
      expect(mockSetModelMinor).not.toHaveBeenCalled();
    }
  );

  it('🔴 refuses a confirm that lands while a revert is writing, and the revert completes', async () => {
    await seed({ snapshot: { ...mature, prevMinor: false } });
    let confirmed: Promise<unknown> | undefined;
    const unset = mockSetModelMinor.getMockImplementation()!;
    mockSetModelMinor.mockImplementationOnce(async (args: { id: number }) => {
      confirmed = confirm().then(
        () => 'confirmed',
        (e: { code?: string }) => e.code
      );
      await confirmed;
      return unset(args);
    });

    expect(
      await revertMinorHashAutoFlag({ modelId: MODEL_ID, userId: MODERATOR_ID })
    ).toMatchObject({ rolledBack: 1 });
    expect(await confirmed).toBe('BAD_REQUEST');
    expect(await setMinorRows()).toBe(0);
    expect(await row()).toMatchObject({ minor: false });
  });

  it("🔴 refuses once a keep's ruling is stamped, before its confirm lands", async () => {
    await seed({
      snapshot: { ...mature, prevMinor: false },
      meta: { textScanFlags: { minor: { appealUpheld: { at: '2020-01-02T00:00:00Z' } } } },
    });

    await expect(
      revertMinorHashAutoFlag({ modelId: MODEL_ID, userId: MODERATOR_ID })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await row()).toMatchObject({ minor: true });
  });

  it('🔴 refuses a keep that lands while a revert is writing, leaving no kept ruling', async () => {
    await seed({
      snapshot: { ...mature, prevMinor: false },
      meta: { textScanFlags: { minor: { textHash: SCANNED_HASH } } },
    });
    // The real stamp and its UPDATE, run against the row.
    mockStampAppeal.mockImplementationOnce(holder.realStamp);
    dbMock.dbWrite.$transaction.mockImplementationOnce(((fn: (tx: unknown) => unknown) =>
      fn(dbMock.dbWrite)) as never);
    let kept: Promise<unknown> | undefined;
    const unset = mockSetModelMinor.getMockImplementation()!;
    mockSetModelMinor.mockImplementationOnce(async (args: { id: number }) => {
      kept = ruleModelTextScanFlag({
        modelId: MODEL_ID,
        label: 'minor',
        keep: true,
        textHash: SCANNED_HASH,
        userId: MODERATOR_ID,
      }).then(
        () => 'kept',
        (e: { code?: string }) => e.code
      );
      await kept;
      return unset(args);
    });

    expect(
      await revertMinorHashAutoFlag({ modelId: MODEL_ID, userId: MODERATOR_ID })
    ).toMatchObject({ rolledBack: 1 });
    expect(await kept).toBe('BAD_REQUEST');
    // The kept ruling never landed: the stamp's WHERE refused it.
    expect(await mockStampAppeal.mock.results[0].value).toBe(0);
    expect((await row()).meta).not.toHaveProperty('textScanFlags.minor.appealUpheld');
    expect(await setMinorRows()).toBe(0);
  });

  it.each([
    ['clearing minor', { ...mature, prevMinor: false }],
    ["dropping the flag's locks on a model minor before it", { ...sfwOnlyBefore, prevMinor: true }],
  ])('🔴 stops before %s when its claim lapsed and a confirm landed', async (_, snapshot) => {
    await seed({ snapshot });
    // Between the claim and the rollback's first write: the claim lapses and a confirm promotes.
    const read = dbMock.dbRead.$queryRaw.getMockImplementation()!;
    dbMock.dbRead.$queryRaw.mockImplementationOnce((async (...args: never[]) => {
      await holder.db.query(
        `UPDATE "Model" SET meta = jsonb_set(meta, '{minorFlagSnapshot,revertClaim,at}',
           to_jsonb(now() - interval '1 hour')) WHERE id = $1`,
        [MODEL_ID]
      );
      await confirm();
      return (read as (...a: never[]) => unknown)(...args);
    }) as never);

    expect(
      await revertMinorHashAutoFlag({ modelId: MODEL_ID, userId: MODERATOR_ID })
    ).toMatchObject({ rolledBack: 0, failed: 1 });
    expect(mockSetModelMinor).not.toHaveBeenCalled();
    expect(await row()).toMatchObject({ minor: true, lockedProperties: MINOR_LOCKS });
    expect((await row()).meta).toMatchObject({ minorFlagSnapshot: { source: 'manual' } });
    expect(await setMinorRows()).toBe(1);
  });

  it('🔴 keeps its claim through a fan-out longer than the expiry, refusing a confirm mid-way', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await seed({ snapshot: { ...mature, prevMinor: false } });
      const claimAge = async () =>
        (
          await holder.db.query<{ age: number }>(
            `SELECT extract(epoch FROM now() - (meta->'minorFlagSnapshot'->'revertClaim'->>'at')::timestamptz)
               AS age FROM "Model" WHERE id = $1`,
            [MODEL_ID]
          )
        ).rows[0].age;
      let confirmed: unknown;
      const unset = mockSetModelMinor.getMockImplementation()!;
      mockSetModelMinor.mockImplementationOnce(async (args: { id: number }) => {
        // Six minutes of fan-out, one minute at a time: the claim ages a minute, then a beat is due.
        for (let minute = 0; minute < 6; minute++) {
          await holder.db.query(
            `UPDATE "Model" SET meta = jsonb_set(meta, '{minorFlagSnapshot,revertClaim,at}',
               to_jsonb((meta->'minorFlagSnapshot'->'revertClaim'->>'at')::timestamptz
                 - interval '1 minute')) WHERE id = $1`,
            [MODEL_ID]
          );
          await vi.advanceTimersByTimeAsync(60_000);
          for (let i = 0; i < 50 && (await claimAge()) > 30; i++)
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        confirmed = await confirm().then(
          () => 'confirmed',
          (e: { code?: string }) => e.code
        );
        return unset(args);
      });

      expect(
        await revertMinorHashAutoFlag({ modelId: MODEL_ID, userId: MODERATOR_ID })
      ).toMatchObject({ rolledBack: 1 });
      expect(confirmed).toBe('BAD_REQUEST');
      expect(await setMinorRows()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a moderator confirm right after a revert that failed to write', async () => {
    await seed({ snapshot: { ...mature, prevMinor: false } });
    mockSetModelMinor.mockRejectedValueOnce(new Error('write failed'));

    expect(
      await revertMinorHashAutoFlag({ modelId: MODEL_ID, userId: MODERATOR_ID })
    ).toMatchObject({ failed: 1 });
    await confirm();

    expect(await setMinorRows()).toBe(1);
  });

  it('lets a confirm through once a revert claim is stale (control)', async () => {
    await seed({
      snapshot: { ...mature, prevMinor: false, revertClaim: { token: 'gone', at: '2020-01-01' } },
    });

    await confirm();

    expect(await setMinorRows()).toBe(1);
    expect((await row()).meta).toMatchObject({ minorFlagSnapshot: { source: 'manual' } });
  });
});

describe("a moderator's text-scan lift of a minor flag", () => {
  const lift = () =>
    ruleModelTextScanFlag({
      modelId: MODEL_ID,
      label: 'minor',
      keep: false,
      textHash: SCANNED_HASH,
      userId: MODERATOR_ID,
    });

  it.each([
    ['set it minor after the automated flag', 'text-scan', true],
    ['set the flag itself', 'manual', false],
  ])('records the ruling and keeps minor when a moderator %s', async (_, source, setSince) => {
    await seed({ snapshot: { ...mature, prevMinor: false, source } });
    if (setSince)
      await holder.db.query(
        `INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId", "createdAt")
       VALUES ($1, 'setMinor', 'model', $2, '2020-01-02T00:00:00Z')`,
        [MODERATOR_ID, MODEL_ID]
      );

    expect(await lift()).toMatchObject({ ruled: 'keptMinor', modelId: MODEL_ID });
    expect(await row()).toMatchObject({ minor: true, nsfw: false });
    expect(mockSetModelMinor).not.toHaveBeenCalled();
    expect(mockStampAppeal).toHaveBeenCalledOnce();
    expect(mockStampAppeal).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: 'appealGranted',
        grantHashes: { minor: SCANNED_HASH },
        expectTextHash: SCANNED_HASH,
      })
    );
    expect(mockSettle).toHaveBeenCalledOnce();
    expect(mockSettle).toHaveBeenCalledWith(expect.objectContaining({ liftedLabels: ['minor'] }));
  });

  // A text-scan flag on a model that carries no minor snapshot (its capture is best-effort).
  async function seedTextScanOnly(flagAt?: string) {
    await holder.db.query(
      `INSERT INTO "Model" (id, minor, nsfw, "sfwOnly", "lockedProperties", meta)
       VALUES ($1, true, false, true, '{minor,nsfw,sfwOnly}', $2::jsonb)`,
      [MODEL_ID, JSON.stringify({ textScanFlags: { minor: { at: flagAt } } })]
    );
  }
  const setMinorAt = (at: string) =>
    holder.db.query(
      `INSERT INTO "ModActivity" ("userId", activity, "entityType", "entityId", "createdAt")
       VALUES ($1, 'setMinor', 'model', $2, $3)`,
      [MODERATOR_ID, MODEL_ID, at]
    );

  it.each([
    ['🔴 keeps minor a moderator set after the flag', '2020-01-01T00:00:00Z', '2020-01-02', true],
    [
      'keeps minor a moderator set at the flag time',
      '2020-01-01T00:00:00Z',
      '2020-01-01T00:00:00Z',
      true,
    ],
    [
      'still lifts when the moderator set minor before the flag',
      '2020-01-02T00:00:00Z',
      '2020-01-01',
      false,
    ],
    [
      '🔴 keeps minor when the flag has no time and a moderator set minor',
      undefined,
      '2020-01-01',
      true,
    ],
  ])('with no flag snapshot, %s', async (_, flagAt, setAt, kept) => {
    await seedTextScanOnly(flagAt);
    await setMinorAt(setAt);

    expect(await lift()).toMatchObject({ ruled: kept ? 'keptMinor' : 'lifted' });
    if (kept) expect(mockSetModelMinor).not.toHaveBeenCalled();
    else expect(mockSetModelMinor).toHaveBeenCalledWith(expect.objectContaining({ minor: false }));
    expect(await row()).toMatchObject({ minor: kept });
    expect(mockStampAppeal).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'appealGranted' })
    );
  });

  it('undoes the automated flag when no moderator has flagged it since', async () => {
    await seed({ snapshot: { ...mature, prevMinor: false, source: 'text-scan' } });

    expect(await lift()).toMatchObject({ ruled: 'lifted' });
    expect(await row()).toMatchObject({ minor: false, nsfw: true });
  });
});
