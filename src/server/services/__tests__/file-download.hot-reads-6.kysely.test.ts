import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import type * as FileService from '../file.service';
import type * as FliptClient from '~/server/flipt/client';
import type * as HotReads6 from '@civitai/db-queries/hot-reads-6';
import type * as TrainingDataRestricted from '@civitai/db-queries/training-data-restricted';
import type * as HotReads5Reads from '~/server/services/hot-reads-5.reads';
import * as queries from '@civitai/db-queries/hot-reads-6';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import { isFlipt } from '~/server/flipt/client';

/**
 * The download path's file list (`getFileForModelVersion`), on its two paths (by file id, and by
 * type): the Kysely read on the replica, with the filters the Prisma `where` had, whose file is the
 * one resolved (the Prisma stub holds a different one). The module setup below is
 * file-download-lookup.test.ts's.
 */

// Any flag read on these paths answers false, without a Flipt client.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(),
}));
vi.mock('@civitai/db-queries/hot-reads-6', async (importOriginal) => {
  const actual = await importOriginal<typeof HotReads6>();
  return Object.fromEntries(Object.keys(actual).map((name) => [name, vi.fn()]));
});
vi.mock('@prisma/client', () => {
  const validator = () => (x: unknown) => x;
  const sql = (strings: TemplateStringsArray, ...values: unknown[]) => ({
    strings,
    values,
    sql: strings.join('?'),
  });
  const raw = (s: string) => ({ sql: s, values: [] });
  const join = (values: unknown[], separator = ',') => ({ values, separator });
  const empty = { sql: '', values: [] };
  class Sql {}
  const known: Record<string, unknown> = {
    validator,
    sql,
    raw,
    join,
    empty,
    Sql,
    SortOrder: { asc: 'asc', desc: 'desc' },
    QueryMode: { default: 'default', insensitive: 'insensitive' },
    JsonNull: 'JsonNull',
    DbNull: 'DbNull',
    AnyNull: 'AnyNull',
  };
  const Prisma = new Proxy(known, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      return {};
    },
  });
  return new Proxy(
    { Prisma, PrismaClient: class PrismaClient {} },
    {
      get(target, prop: string) {
        if (prop in target) return (target as Record<string, unknown>)[prop];
        if (prop === '__esModule') return true;
        return {};
      },
    }
  );
});

// The moderator training-data check: clear unless a test restricts the version.
const { restrictedMock } = vi.hoisted(() => ({ restrictedMock: vi.fn() }));
vi.mock('@civitai/db-queries/training-data-restricted', async (importOriginal) => ({
  ...(await importOriginal<typeof TrainingDataRestricted>()),
  isTrainingDataRestricted: restrictedMock,
}));

// The version and its model, in the Prisma shape the Kysely reader returns; its rows are pinned in
// hot-reads-5.kysely-parity.test.ts.
const { versionRead } = vi.hoisted(() => ({ versionRead: vi.fn() }));
vi.mock('~/server/services/hot-reads-5.reads', async (importOriginal) => ({
  ...(await importOriginal<typeof HotReads5Reads>()),
  readModelVersionForFileViaKysely: versionRead,
}));
const modelFileFindMany = dbMock.dbRead.modelFile.findMany;
const modelFileFindFirst = dbMock.dbRead.modelFile.findFirst;
const recommendedResourceFindFirst = dbMock.dbRead.recommendedResource.findFirst;

// Entity-access check: grant access by default so the happy path reaches the
// file lookup + URL resolution.
const hasEntityAccessMock = vi.fn();
vi.mock('../common.service', () => ({
  hasEntityAccess: hasEntityAccessMock,
}));

// file.service imports getBountyEntryFilteredFiles from bountyEntry.service,
// which transitively pulls image.service → ../../../event-engine-common/feeds
// (a separate workspace package not resolvable from this import chain). It's
// only used by getFilesForModelVersion, NOT the getFileForModelVersion lookup
// under test — stub it so the module graph loads.
vi.mock('~/server/services/bountyEntry.service', () => ({
  getBountyEntryFilteredFiles: vi.fn(),
}));

// getFileForModelVersion sources the EA gate from getPaidAccess. Defaults to no gate so the lookup
// runs unblocked; the access-denial tests below drive an active gate through it.
const getPaidAccessMock = vi.fn();
vi.mock('~/server/services/paid-access.service', () => ({
  getPaidAccess: getPaidAccessMock,
  bustModelSaleCache: vi.fn(),
}));

// Control whether the delivery URL resolves. A throw here is the
// "genuinely unresolvable URL" case the fix must turn into a 404 (`not-found`),
// NOT a 500 (`error`).
const resolveDownloadUrlMock = vi.fn();
vi.mock('~/utils/delivery-worker', () => ({
  resolveDownloadUrl: resolveDownloadUrlMock,
}));

function publishedModelVersion(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    status: 'Published',
    model: {
      id: 10,
      name: 'Test Model',
      type: 'Checkpoint',
      publishedAt: new Date(),
      status: 'Published',
      userId: 999,
      mode: null,
      nsfw: false,
      availability: 'Public',
      poi: false,
    },
    name: 'v1',
    trainedWords: [],
    earlyAccessEndsAt: null,
    earlyAccessConfig: null,
    createdAt: new Date(),
    requireAuth: false,
    usageControl: 'Download',
    ...overrides,
  };
}

const flag = vi.mocked(isFlipt);
const q = vi.mocked(queries);

/** What the Prisma file stub holds, so a file served from it is told apart from the Kysely one. */
const prismaFile = {
  id: 9455,
  url: 'https://files.example/prisma.safetensors',
  name: 'prisma.safetensors',
  overrideName: null,
  type: 'Model',
  metadata: { format: 'SafeTensor' },
  sizeKB: 10,
  hashes: [{ hash: 'prisma' }],
};
const kyselyFile = {
  ...prismaFile,
  id: 9456,
  url: 'https://files.example/kysely.safetensors',
  name: 'kysely.safetensors',
  hashes: [{ hash: 'kysely' }],
};

describe("getFileForModelVersion (the version's files)", () => {
  let getFileForModelVersion: typeof FileService.getFileForModelVersion;
  beforeAll(async () => {
    ({ getFileForModelVersion } = await import('../file.service'));
  }, 60000);

  beforeEach(() => {
    installFakeCacheRedis();
    dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
    versionRead.mockReset().mockResolvedValue(publishedModelVersion());
    modelFileFindMany.mockReset().mockResolvedValue([prismaFile]);
    hasEntityAccessMock.mockReset().mockResolvedValue([{ hasAccess: true, permissions: 0 }]);
    getPaidAccessMock.mockReset().mockResolvedValue({});
    resolveDownloadUrlMock
      .mockReset()
      .mockResolvedValue({ url: 'https://cdn/ok', urlExpiryDate: new Date() });
    q.listDownloadFiles.mockReset();
    flag.mockReset().mockResolvedValue(false);
    restrictedMock.mockReset().mockResolvedValue(false);
  });

  const viewer = { id: 1, isModerator: false };
  const resolvedFileIds = () => resolveDownloadUrlMock.mock.calls.map((call) => call[0]);

  it('by type: the Kysely read on the replica, whose file is served', async () => {
    q.listDownloadFiles.mockResolvedValue([kyselyFile] as never);
    await getFileForModelVersion({ modelVersionId: 1, type: 'Model', noAuth: true, user: viewer });
    expect(q.listDownloadFiles.mock.calls).toEqual([
      [kyselyRead, { modelVersionId: 1, notReplaced: true, type: 'Model', publicOnly: true }],
      [kyselyRead, { modelVersionId: 1 }],
    ]);
    expect(q.listDownloadFiles.mock.calls[0][0]).toBe(kyselyRead);
    expect(resolvedFileIds()).toEqual([kyselyFile.id]);
    expect(modelFileFindMany).not.toHaveBeenCalled();
  });

  it('by id: the Kysely read on the replica, public files only', async () => {
    q.listDownloadFiles.mockResolvedValue([kyselyFile] as never);
    await getFileForModelVersion({
      modelVersionId: 1,
      fileId: kyselyFile.id,
      noAuth: true,
      user: viewer,
    });
    // The second read is every file on the version, which the download is named against.
    expect(q.listDownloadFiles.mock.calls).toEqual([
      [kyselyRead, { modelVersionId: 1, publicOnly: true }],
      [kyselyRead, { modelVersionId: 1 }],
    ]);
    expect(q.listDownloadFiles.mock.calls[0][0]).toBe(kyselyRead);
    expect(resolvedFileIds()).toEqual([kyselyFile.id]);
    expect(modelFileFindMany).not.toHaveBeenCalled();
  });

  it('by id, as a moderator: the Kysely read, every visibility', async () => {
    q.listDownloadFiles.mockResolvedValue([kyselyFile] as never);
    await getFileForModelVersion({
      modelVersionId: 1,
      fileId: kyselyFile.id,
      noAuth: true,
      user: { id: 1, isModerator: true },
    });
    expect(q.listDownloadFiles.mock.calls).toEqual([
      [kyselyRead, { modelVersionId: 1, publicOnly: false, includeDeleted: true }],
    ]);
    expect(resolvedFileIds()).toEqual([kyselyFile.id]);
    expect(modelFileFindMany).not.toHaveBeenCalled();
  });
});

/**
 * A kept (soft-deleted) Training Data row, with the version's files read by the real
 * `listDownloadFiles` SQL on PGlite: the report archiver falls back to it, a moderator reaches it by
 * file id, and nobody else reaches it at all. That access rule was settled in civitai/civitai#11994.
 */
let pg: PGlite;
const kysely = pgliteKysely(() => pg);
const OWNER = 999;
const VERSION = 1;
const LIVE = 11;
const KEPT_OLD = 12;
const KEPT_NEW = 13;
const MODEL_FILE = 14;
const KEPT_MODEL_FILE = 15;

const insert = (
  id: number,
  { type = 'Training Data', deletedAt = 'NULL', extra = {} as Record<string, string> } = {}
) => {
  const cols = [
    'id',
    '"modelVersionId"',
    'url',
    'name',
    'type',
    '"deletedAt"',
    ...Object.keys(extra),
  ];
  const vals = [
    id,
    VERSION,
    `'https://files/${id}.zip'`,
    `'f${id}.zip'`,
    `'${type}'`,
    deletedAt,
    ...Object.values(extra),
  ];
  return pg.exec(`INSERT INTO "ModelFile" (${cols.join(', ')}) VALUES (${vals.join(', ')})`);
};

const moderator = { id: 1, isModerator: true };
const stranger = { id: 2, isModerator: false };
const owner = { id: OWNER, isModerator: false };

describe('kept Training Data on the download path', () => {
  let getFileForModelVersion: typeof FileService.getFileForModelVersion;
  let getReportPackTrainingDataFile: typeof FileService.getReportPackTrainingDataFile;
  type Args = Parameters<typeof FileService.getFileForModelVersion>[0];
  const resolve = (args: Partial<Args>) =>
    getFileForModelVersion({
      modelVersionId: VERSION,
      attribution: { caller: 'other', actor: 'internal' },
      redCapable: true,
      ...args,
    } as Args);
  // The report packs' own entry point, so a pack that stops passing the kept fallback fails here.
  const archive = (user: Args['user'] = stranger) => getReportPackTrainingDataFile(VERSION, user);
  const served = (result: Awaited<ReturnType<typeof resolve>>) =>
    result.status === 'success' ? result.fileId : result.status;

  beforeAll(async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    pg = new PGlite();
    await pg.exec(`
      CREATE TYPE "ScanResultCode" AS ENUM ('Pending', 'Success', 'Danger', 'Error');
      CREATE TABLE "ModelFile" (
        id int PRIMARY KEY, "modelVersionId" int, url text, name text, "overrideName" text,
        type text, metadata jsonb, "sizeKB" float8 DEFAULT 1, visibility text DEFAULT 'Public',
        "dataPurged" bool DEFAULT false, "replacedAt" timestamp(3), "deletedAt" timestamp(3),
        "pickleScanResult" "ScanResultCode" DEFAULT 'Success',
        "virusScanResult" "ScanResultCode" DEFAULT 'Success'
      );
      CREATE TABLE "ModelFileHash" ("fileId" int, type text, hash text);
    `);
    ({ getFileForModelVersion, getReportPackTrainingDataFile } = await import('../file.service'));
  }, 60000);
  afterAll(() => pg.close());

  beforeEach(async () => {
    installFakeCacheRedis();
    await pg.exec('DELETE FROM "ModelFile"');
    flag.mockReset().mockResolvedValue(false);
    restrictedMock.mockReset().mockResolvedValue(false);
    dbMock.dbWrite.$executeRaw.mockReset().mockResolvedValue(1 as never);
    const actual = await vi.importActual<typeof HotReads6>('@civitai/db-queries/hot-reads-6');
    q.listDownloadFiles
      .mockReset()
      .mockImplementation((_db, where) => actual.listDownloadFiles(kysely, where));
    dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
    versionRead.mockReset().mockResolvedValue(publishedModelVersion());
    hasEntityAccessMock.mockReset().mockResolvedValue([{ hasAccess: true, permissions: 0 }]);
    getPaidAccessMock.mockReset().mockResolvedValue({});
    resolveDownloadUrlMock
      .mockReset()
      .mockResolvedValue({ url: 'https://cdn/ok', urlExpiryDate: new Date() });
  });

  describe('the report archiver', () => {
    it('takes the live dataset over a kept one', async () => {
      await insert(KEPT_NEW, { deletedAt: "now() - interval '1 hour'" });
      await insert(LIVE);
      expect(served(await archive())).toBe(LIVE);
    });

    it('takes the latest kept dataset when none is live', async () => {
      await insert(KEPT_OLD, { deletedAt: "now() - interval '2 days'" });
      await insert(KEPT_NEW, { deletedAt: "now() - interval '1 hour'" });
      expect(served(await archive())).toBe(KEPT_NEW);
    });

    it('does not reach kept rows of another type', async () => {
      await insert(KEPT_MODEL_FILE, { type: 'Model', deletedAt: 'now()' });
      expect(
        served(
          await resolve({
            type: 'Model',
            user: stranger,
            weightsLockExempt: 'csam-report',
            keptTrainingDataFallback: true,
          })
        )
      ).toBe('not-found');
    });

    it('the weights-lock exemption alone does not reach a kept dataset', async () => {
      await insert(KEPT_NEW, { deletedAt: 'now()' });
      expect(
        served(
          await resolve({ type: 'Training Data', user: stranger, weightsLockExempt: 'csam-report' })
        )
      ).toBe('not-found');
    });
  });

  describe('a moderator', () => {
    it('reaches a kept dataset by its file id', async () => {
      await insert(LIVE);
      await insert(KEPT_OLD, { deletedAt: 'now()' });
      expect(served(await resolve({ fileId: KEPT_OLD, user: moderator }))).toBe(KEPT_OLD);
    });

    it('still gets the live dataset, not a kept one, without a file id', async () => {
      await insert(KEPT_NEW, { deletedAt: 'now()' });
      expect(served(await resolve({ type: 'Training Data', user: moderator }))).toBe('not-found');
      await insert(LIVE);
      expect(served(await resolve({ type: 'Training Data', user: moderator }))).toBe(LIVE);
    });

    it('does not reach a kept file of another type by id', async () => {
      await insert(MODEL_FILE, { type: 'Model' });
      await insert(KEPT_MODEL_FILE, { type: 'Model', deletedAt: 'now()' });
      expect(served(await resolve({ fileId: KEPT_MODEL_FILE, user: moderator }))).toBe('not-found');
    });
  });

  // An anonymous caller stops at sign-in before any file is read, so a signed-in stranger is the public.
  describe('owners, the public and a moderator stripped of moderator rights', () => {
    // A bearer credential that withholds moderator rights reaches here as `isModerator: false`
    // (download-credential-gate.ts), so it is this case.
    const callers: Array<[string, Partial<Args>]> = [
      ['the owner', { user: owner }],
      ['a signed-in stranger', { user: stranger }],
      ['a moderator credential without moderator rights', { user: { id: 1, isModerator: false } }],
    ];

    it.each(callers)('%s gets not-found for a kept dataset by file id', async (_name, args) => {
      await insert(KEPT_OLD, { deletedAt: 'now()' });
      expect(served(await resolve({ fileId: KEPT_OLD, ...args }))).toBe('not-found');
    });

    it.each(callers)(
      '%s gets not-found by type when only a kept dataset exists',
      async (_name, args) => {
        await insert(KEPT_OLD, { deletedAt: 'now()' });
        expect(served(await resolve({ type: 'Training Data', ...args }))).toBe('not-found');
      }
    );

    it('a live dataset is served to the same callers, so the not-found above is the kept row', async () => {
      await insert(LIVE);
      for (const [, args] of callers)
        expect(served(await resolve({ fileId: LIVE, ...args }))).toBe(LIVE);
    });
  });

  // A kept row must pass every gate a live one does.
  describe('a kept dataset passes the gates a live one does', () => {
    const cases: Array<{
      name: string;
      extra?: Record<string, string>;
      versionOverrides?: Record<string, unknown>;
      call: (fileId: number) => Promise<Awaited<ReturnType<typeof resolve>>>;
      expected: string;
    }> = [
      {
        name: 'a purged dataset, by a moderator',
        extra: { '"dataPurged"': 'true' },
        call: (fileId) => resolve({ fileId, user: moderator }),
        expected: 'data-removed',
      },
      {
        name: 'a dataset that failed its virus scan, by the archiver for a non-moderator reporter',
        extra: { '"virusScanResult"': "'Danger'" },
        call: () => archive(stranger),
        expected: 'not-found',
      },
      {
        name: 'an unpublished version, by the archiver for a non-moderator reporter',
        versionOverrides: { status: 'Draft' },
        call: () => archive(stranger),
        expected: 'not-found',
      },
      {
        name: 'a deleted model, by the archiver for a non-moderator reporter',
        versionOverrides: {
          model: { ...publishedModelVersion().model, status: 'Deleted', deletedAt: new Date() },
        },
        call: () => archive(stranger),
        expected: 'not-found',
      },
    ];

    it.each(cases)('$name', async ({ extra, versionOverrides, call, expected }) => {
      versionRead.mockResolvedValue(publishedModelVersion(versionOverrides));
      await insert(LIVE, { extra });
      const live = served(await call(LIVE));
      await pg.exec('DELETE FROM "ModelFile"');
      await insert(KEPT_OLD, { deletedAt: 'now()', extra });
      const kept = served(await call(KEPT_OLD));
      expect({ live, kept }).toEqual({ live: expected, kept: expected });
    });
  });

  // The captions access rule (civitai/civitai#11981), on the site's own download path.
  describe('a version the moderator training-data check restricts', () => {
    const granted = { id: 3, isModerator: true, permissions: ['csamReports'] };
    const audit = dbMock.dbWrite.$executeRaw;
    beforeEach(() => restrictedMock.mockResolvedValue(true));

    it('is not-found for a moderator without the grant, by type and by file id, with no url', async () => {
      await insert(LIVE);
      await insert(KEPT_OLD, { deletedAt: 'now()' });
      expect(served(await resolve({ type: 'Training Data', user: moderator }))).toBe('not-found');
      expect(served(await resolve({ fileId: LIVE, user: moderator }))).toBe('not-found');
      expect(served(await resolve({ fileId: KEPT_OLD, user: moderator }))).toBe('not-found');
      expect(resolveDownloadUrlMock).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
      expect(restrictedMock).toHaveBeenCalledWith(kyselyWrite, VERSION, expect.any(Function));
    });

    it('is served to the grant holder, recorded before the url', async () => {
      await insert(LIVE);
      audit.mockImplementation((async () => {
        expect(resolveDownloadUrlMock).not.toHaveBeenCalled();
        return 1;
      }) as never);
      expect(served(await resolve({ fileId: LIVE, user: granted }))).toBe(LIVE);
      expect(audit).toHaveBeenCalledTimes(1);
    });

    it('is not-found for the grant holder when the record cannot be written', async () => {
      await insert(LIVE);
      audit.mockRejectedValue(new Error('db down'));
      expect(served(await resolve({ fileId: LIVE, user: granted }))).toBe('not-found');
      expect(resolveDownloadUrlMock).not.toHaveBeenCalled();
    });

    it('is not-found when the check itself fails', async () => {
      await insert(LIVE);
      const actual = await vi.importActual<typeof TrainingDataRestricted>(
        '@civitai/db-queries/training-data-restricted'
      );
      const broken = {
        transaction: () => {
          throw new Error('no database');
        },
      } as unknown as Parameters<typeof actual.isTrainingDataRestricted>[0];
      restrictedMock.mockImplementation((_db, id, onError) =>
        actual.isTrainingDataRestricted(broken, id, onError)
      );
      expect(served(await resolve({ fileId: LIVE, user: moderator }))).toBe('not-found');
    });

    // Controls: every other caller and file is answered as before, without the check.
    it('serves the owner, a stranger and the report archiver as an unrestricted version would', async () => {
      await insert(LIVE);
      const answers = async () => [
        served(await resolve({ fileId: LIVE, user: owner })),
        served(await resolve({ fileId: LIVE, user: stranger })),
        served(await archive(moderator)),
      ];
      const restricted = await answers();
      restrictedMock.mockResolvedValue(false);
      expect(restricted).toEqual(await answers());
      expect(restricted).toEqual([LIVE, LIVE, LIVE]);
    });

    it("serves a moderator a restricted version's other files, without the check", async () => {
      await insert(MODEL_FILE, { type: 'Model' });
      expect(served(await resolve({ fileId: MODEL_FILE, user: moderator }))).toBe(MODEL_FILE);
      expect(restrictedMock).not.toHaveBeenCalled();
    });

    it("serves a moderator an unrestricted version's dataset", async () => {
      restrictedMock.mockResolvedValue(false);
      await insert(LIVE);
      expect(served(await resolve({ fileId: LIVE, user: moderator }))).toBe(LIVE);
    });
  });
});
