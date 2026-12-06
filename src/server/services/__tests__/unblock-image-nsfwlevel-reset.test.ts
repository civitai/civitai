import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Prisma } from '@prisma/client';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { dbMock } from '~/__tests__/mocks/db.mock';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';

// Regression guard for the "unblock leaves nsfwLevel stuck at Blocked" bug
// (ClickUp 868kfwdzq). Blocking force-sets nsfwLevel=Blocked(32) and leaves the
// rating lock on; the post-unblock recompute (update_nsfw_levels_new) skips
// nsfwLevelLocked rows, so an unblocked image stayed permanently rated Blocked —
// hidden from feeds but publicly reachable by direct id.
//
// The fix lives as SQL inside handleUnblockImages: the unblock UPDATE now resets
// nsfwLevel -> 0 and clears the lock FOR THE Blocked ROWS ONLY, so the following
// updateNsfwLevel() can restore the true (tag-derived) level. The per-row CASE is
// evaluated by Postgres, so the emitted UPDATE is identical regardless of input —
// this asserts the wiring at the dbWrite boundary (the repo's established pattern,
// e.g. update-post-image-hidemeta-bust.test.ts): the reset+unlock is present AND
// the recompute (update_nsfw_levels_new) still fires afterward.
//
// image.service is the graph root; the mock scaffold mirrors the established
// recipe (image-metrics-timeout.test.ts): stub env + infra clients + the
// event-engine-common submodule so importing it boots no real infra. On top of
// that, dbRead/dbWrite are permissive proxies that capture the raw SQL, and the
// few fan-out helpers that actually run are overridden to no-ops.

const capturedQueryRaw: string[] = [];
const capturedExecRaw: string[] = [];
// $queryRaw and $executeRaw together, in call order.
const capturedRawInOrder: string[] = [];
const capturedExecUnsafe: string[] = [];
const capturedClickhouse: string[] = [];
// Set by a case that needs the blocklist disable to find live rows, or its write to fail.
const clickhouseFault: { liveRows?: { hash: string; reason: string }[]; insertError?: Error } = {};

// A permissive proxy is still needed for the clickhouse client, which has no canonical mock.
function makePermissive(overrides: Record<string, unknown> = {}): any {
  const handler: ProxyHandler<any> = {
    get(target, prop) {
      if (prop === 'then') return undefined;
      if (typeof prop === 'symbol') return undefined;
      if (prop in overrides) return overrides[prop as string];
      if (!(prop in target)) target[prop as string] = makePermissive();
      return target[prop as string];
    },
    apply() {
      return Promise.resolve([]);
    },
  };
  return new Proxy(function () {
    // Never runs: the apply trap answers every call.
  }, handler);
}

// dbRead/dbWrite come from the canonical mock (src/__tests__/setup.ts). It vivifies on property
// access exactly like the hand-rolled proxy this replaces, so nothing has to enumerate Prisma's
// surface — but it keeps the two clients DISTINCT, which the local pair also did. Every routing
// claim below is a line in the service, not an inference from the old fixture:
//
//   dbRead.image.findMany       image.service.ts:668   (handleUnblockImages)
//   dbWrite.$queryRaw           image.service.ts:692   (the unblock UPDATE)
//   dbWrite.$executeRaw         image.service.ts       (the unblock's follow-up writes)
//   dbWrite.$executeRawUnsafe   image.service.ts:878   (updateNsfwLevel, the recompute)
//   dbWrite.appeal.updateManyAndReturn  report.service.ts  (resolveEntityAppeal claims the appeals)
//   dbRead.user.findMany        report.service.ts:743
//   dbWrite.$queryRaw           report.service.ts      (settleResolvedAppeals' image write)
const dbWrite = dbMock.dbWrite;
const dbRead = dbMock.dbRead;
const mockFindMany = dbRead.image.findMany;

// The three raw-SQL seams every assertion in this file reads. Declared at module scope because
// they are the file's instrument rather than per-case behaviour; `vi.clearAllMocks()` in the
// beforeEach blocks clears call history without dropping an implementation.
// The unblock UPDATE's RETURNING: every id it claimed (its `Prisma.join` list) comes back restored.
const unblockedRows = (values: unknown[]) =>
  values.flatMap((v) => {
    const sql = v as { text?: unknown; values?: unknown[] } | null;
    return sql && typeof sql.text === 'string' && sql.values?.length && /^[$\d,\s]*$/.test(sql.text)
      ? sql.values.map((id) => ({ id, keptBlocked: false }))
      : [];
  });

dbWrite.$queryRaw.mockImplementation((strings: TemplateStringsArray, ...values: unknown[]) => {
  const sql = Array.isArray(strings) ? strings.join(' ? ') : String(strings);
  capturedQueryRaw.push(sql);
  capturedRawInOrder.push(sql);
  if (/AS "keptBlocked"/.test(sql) && /UPDATE "Image" SET/.test(sql))
    return Promise.resolve(unblockedRows(values));
  // The appeal ruling's image write (`settleResolvedAppeals`) reads postId+pHash back; seed a pHash
  // so the approved-path phash unblock (bulkRemoveBlockedImages) has something to remove.
  if (/RETURNING "postId", "pHash"/.test(sql))
    return Promise.resolve([{ postId: null, pHash: 999n }]);
  return Promise.resolve([]);
});
dbWrite.$executeRawUnsafe.mockImplementation((sql: string) => {
  capturedExecUnsafe.push(String(sql));
  return Promise.resolve(0);
});
dbWrite.$executeRaw.mockImplementation((strings: TemplateStringsArray, ..._values: unknown[]) => {
  const sql = Array.isArray(strings) ? strings.join(' ? ') : String(strings);
  capturedExecRaw.push(sql);
  capturedRawInOrder.push(sql);
  return Promise.resolve(0);
});
// Canonical `findUnique` already answers null and `findMany` already answers []; pinned anyway so
// what this file hands the service is readable here rather than in the shared defaults table.
dbRead.image.findUnique.mockResolvedValue(null);
dbRead.user.findMany.mockResolvedValue([]);

// event-engine-common is a git submodule, not checked out by default.
vi.mock('../../../../event-engine-common/services/metrics', () => ({
  MetricService: class {
    fetch = vi.fn();
  },
}));
vi.mock('../../../../event-engine-common/feeds', () => ({ ImagesFeed: class {} }));
vi.mock('../../../../event-engine-common/services/cache', () => ({ CacheService: class {} }));

// Real env validation throws in test; a Proxy hands back safe defaults for whatever
// image.service reads at import time (mirrors image-metrics-timeout.test.ts).
vi.mock('~/env/server', () => ({
  env: new Proxy({ LOGGING: [] as string[] } as Record<string, unknown>, {
    get: (target, prop) => {
      if (prop in target) return target[prop as string];
      if (typeof prop === 'string' && (prop.endsWith('_URL') || prop.endsWith('_ENDPOINT')))
        return 'https://test:test@localhost:5432/test';
      if (
        typeof prop === 'string' &&
        /(_CONCURRENCY|_LIMIT|_MS|_PORT|_TIMEOUT|_MAX|_SIZE|_COUNT)$/.test(prop)
      )
        return 1;
      return undefined;
    },
  }),
}));

vi.mock('~/server/clickhouse/client', () => ({
  clickhouse: makePermissive({
    // bulkRemoveBlockedImages queries blocked_images via clickhouse.$query — capture it so
    // the appeal-approve phash-unblock wiring is observable.
    $query: (strings: TemplateStringsArray, ..._values: unknown[]) => {
      capturedClickhouse.push(
        Array.isArray(strings) ? String.raw({ raw: strings }, ..._values) : String(strings)
      );
      const sql = Array.isArray(strings) ? strings.join('?') : String(strings);
      return Promise.resolve(
        /AS hash, reason/.test(sql) && clickhouseFault.liveRows ? clickhouseFault.liveRows : []
      );
    },
    insert: async () => {
      if (clickhouseFault.insertError) throw clickhouseFault.insertError;
    },
  }),
}));

// redis/sysRedis are deeply path-accessed at module load and used by the caches the fan-out
// touches (thumbnailCache.refresh). The canonical mock (src/__tests__/setup.ts) vivifies to any
// depth the same way the local proxies did, and additionally supplies the REAL REDIS_*_KEYS
// tables — the local ones answered every lookup with the same placeholder. Nothing here asserts
// a key.

// Fan-out helpers that actually execute in the reduced unblock path (postId/pHash null,
// no appeal, no moderatorId) — overridden to no-ops so only the SQL wiring is exercised.
vi.mock('~/server/services/image-review.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getImagTagsForReviewByImageIds: vi.fn(async () => []),
  deleteImagTagsForReviewByImageIds: vi.fn(),
}));
vi.mock('~/server/services/tagsOnImageNew.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  upsertTagsOnImageNew: vi.fn(),
}));
vi.mock('~/server/services/nsfwLevels.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  queueComicsForPanelImages: vi.fn(),
  queueComicsForPanelImage: vi.fn(),
}));
vi.mock('~/server/services/notification.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createNotification: vi.fn(),
}));
vi.mock('~/server/services/buzz.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  refundMultiAccountTransaction: vi.fn(async () => ({})),
  refundTransaction: vi.fn(async () => ({})),
}));
vi.mock('~/server/search-index', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  imagesMetricsSearchIndex: { queueUpdate: vi.fn() },
}));

vi.mock('~/server/services/image-models-reindex.service', () => ({
  queueDocumentsForImageMinorChanges: vi.fn(async () => undefined),
  queueArticlesAndComicsForImages: vi.fn(async () => undefined),
  queueDocumentsForBlockedImages: vi.fn(async () => undefined),
}));

const { handleUnblockImages, handleBlockImages, rescanUnratedImages } = await import(
  '../image.service'
);
const { unblockAccountDeletionImages } = await import('../account-deletion-images');
const { imagesMetricsSearchIndex } = await import('~/server/search-index');
const { queueDocumentsForImageMinorChanges, queueDocumentsForBlockedImages } = await import(
  '~/server/services/image-models-reindex.service'
);
const { resolveEntityAppeal } = await import('../report.service');
const { deleteImagTagsForReviewByImageIds } = await import(
  '~/server/services/image-review.service'
);
const { queueComicsForPanelImages } = await import('~/server/services/nsfwLevels.service');
const { createNotification } = await import('../notification.service');
const { refundMultiAccountTransaction } = await import('../buzz.service');
const { logToAxiom } = await import('~/server/logging/client');
const { isSafeToRetry } = await import('@civitai/buzz');

const BLOCKED = 32;
// Prisma string enums (member === value); literals avoid a vitest/tsserver alias artifact.
const ENTITY_IMAGE = 'Image';
const APPEAL_APPROVED = 'Approved';

type AppealRow = {
  id: number;
  entityId: number;
  entityType: string;
  userId: number;
  status: string;
  buzzTransactionId: string | null;
  createdAt: Date;
};
type AppealWhere = {
  id?: { in: number[] };
  entityId?: { in: number[] };
  entityType?: string;
  status?: string;
};
const matchesAppeal = (row: AppealRow, where: AppealWhere) =>
  (!where.id || where.id.in.includes(row.id)) &&
  (!where.entityId || where.entityId.in.includes(row.entityId)) &&
  (!where.entityType || row.entityType === where.entityType) &&
  (!where.status || row.status === where.status);

// The Appeal table as rows behind both read-then-update (findMany + updateMany) and the claiming
// update, so a revert to read-then-update is measured against the same data.
function useAppealTable(rows: AppealRow[]) {
  dbRead.appeal.findMany.mockImplementation(async ({ where }: { where: AppealWhere }) =>
    rows.filter((row) => matchesAppeal(row, where)).map((row) => ({ ...row }))
  );
  const update = ({ where, data }: { where: AppealWhere; data: Partial<AppealRow> }) => {
    const hit = rows.filter((row) => matchesAppeal(row, where));
    for (const row of hit) Object.assign(row, data);
    return hit.map((row) => ({ ...row }));
  };
  dbWrite.appeal.updateMany.mockImplementation(async (args: Parameters<typeof update>[0]) => ({
    count: update(args).length,
  }));
  dbWrite.appeal.updateManyAndReturn.mockImplementation(
    async (args: Parameters<typeof update>[0]) => update(args)
  );
}

// The lift reads pending appeals (an applied rule Block keeps one pending); a fixture with none needs the table.
const PENDING_APPEAL_TABLES = `DO $$ BEGIN CREATE TYPE "EntityType" AS ENUM ('Image', 'Post', 'Model');
  EXCEPTION WHEN duplicate_object THEN NULL; END $$;
  DO $$ BEGIN CREATE TYPE "AppealStatus" AS ENUM ('Pending', 'Approved', 'Rejected');
  EXCEPTION WHEN duplicate_object THEN NULL; END $$;
  CREATE TABLE IF NOT EXISTS "Appeal" ("entityType" "EntityType", "entityId" int, status "AppealStatus");`;

describe('handleUnblockImages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedQueryRaw.length = 0;
    capturedExecUnsafe.length = 0;
    // A rating-locked image stuck at Blocked (KoNo/mod-rated then TOS'd) being unblocked.
    mockFindMany.mockResolvedValue([
      {
        id: 128489949,
        userId: 1,
        pHash: null,
        postId: null,
        nsfwLevel: BLOCKED,
        blockedFor: 'Moderated',
        needsReview: null,
      },
    ]);
  });

  // An accept out of the minor queue rewrites "minor", which no trigger watches.
  it('queues the models and articles of the unblocked images', async () => {
    await handleUnblockImages({
      csamReview: true,
      ids: [128489949],
      moderatorId: undefined,
    } as any);
    expect(queueDocumentsForImageMinorChanges).toHaveBeenCalledWith({ minorImageIds: [128489949] });
  });

  it("checks for an earlier review before writing this unblock's own review row", async () => {
    capturedRawInOrder.length = 0;
    await handleUnblockImages({
      csamReview: true,
      ids: [128489949],
      moderatorId: 9,
      removeMinorFlag: false,
    } as any);

    const rescan = capturedRawInOrder.findIndex((sql) => sql.includes('FROM "ModActivity" m'));
    const ownReview = capturedRawInOrder.findIndex((sql) =>
      sql.includes('INSERT INTO "ModActivity"')
    );
    expect(rescan).toBeGreaterThanOrEqual(0);
    expect(ownReview).toBeGreaterThan(rescan);
  });
});

describe('handleBlockImages and the search documents showing the images', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindMany.mockResolvedValue([
      {
        id: 128489949,
        userId: 1,
        pHash: null,
        postId: null,
        nsfwLevel: 1,
        blockedFor: null,
        needsReview: null,
      },
    ]);
  });

  // No trigger watches a block: the models, bounties and other documents showing the image are
  // queued here, whatever its minor flag.
  it('queues every document showing the blocked images', async () => {
    await handleBlockImages({ ids: [128489949], moderatorId: 9 } as any);
    expect(queueDocumentsForBlockedImages).toHaveBeenCalledTimes(1);
    expect(queueDocumentsForBlockedImages).toHaveBeenCalledWith([128489949]);
  });
});

describe('handleUnblockImages and a CSAM block', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindMany.mockResolvedValue([
      {
        id: 1,
        userId: 1,
        pHash: null,
        postId: null,
        nsfwLevel: 32,
        blockedFor: 'CSAM',
        needsReview: null,
      },
      {
        id: 2,
        userId: 1,
        pHash: null,
        postId: null,
        nsfwLevel: 32,
        blockedFor: 'moderated',
        needsReview: null,
      },
    ] as never);
  });

  it('leaves the CSAM-blocked image alone and unblocks the other', async () => {
    const result = await handleUnblockImages({
      csamReview: true,
      ids: [1, 2],
      moderatorId: undefined,
    } as any);

    const unblock = dbWrite.$queryRaw.mock.calls.filter(([strings]) =>
      (strings as TemplateStringsArray).join('?').includes('AS "keptBlocked"')
    );
    // The ids the UPDATE claimed, then the per-row CSAM re-check it carries: the block read from the
    // comma list in the statement's text, the review flag bound.
    const statements = unblock.map(([strings, ...values]) =>
      Prisma.sql(strings as never, ...(values as never[]))
    );
    // (the last three values are RETURNING's kept-blocked and rule-block statuses)
    expect(statements.map((statement) => statement.values.slice(-5, -3))).toEqual([[2, 'csam']]);
    expect(statements[0].text).toContain(`string_to_array("blockedFor", ',')`);
    expect(result.restored.map((image) => image.id)).toEqual([2]);
  });

  it('leaves alone an image the replica still shows unblocked but the primary has CSAM-blocked', async () => {
    const passthrough = dbWrite.$queryRaw.getMockImplementation()!;
    dbWrite.$queryRaw.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) =>
      (strings as unknown as string[]).join('?').includes('SELECT id FROM "Image"')
        ? Promise.resolve([{ id: 2 }])
        : passthrough(strings, ...values)) as never);
    try {
      const result = await handleUnblockImages({
        csamReview: true,
        ids: [1, 2],
        moderatorId: undefined,
      } as any);

      expect(result).toEqual({ restored: [], kept: [] });
      const drops = dbWrite.$executeRaw.mock.calls.filter(([strings]) =>
        (strings as TemplateStringsArray)
          .join('?')
          .includes('DELETE FROM "ImageDeferredBlockEffect"')
      );
      expect(drops).toEqual([]);
    } finally {
      dbWrite.$queryRaw.mockImplementation(passthrough as never);
    }
  });
});

describe('handleUnblockImages and a row the unblock put under its rule Block', () => {
  it('keeps that pHash on the blocklist and takes the restored one off', async () => {
    vi.clearAllMocks();
    capturedClickhouse.length = 0;
    vi.mocked(createNotification).mockResolvedValue(undefined as never);
    const image = {
      userId: 1,
      postId: null,
      nsfwLevel: 32,
      blockedFor: 'moderated',
      needsReview: null,
    };
    mockFindMany.mockResolvedValue([
      { ...image, id: 1, pHash: 111111n },
      { ...image, id: 2, pHash: 222222n },
    ] as never);
    const passthrough = dbWrite.$queryRaw.getMockImplementation()!;
    dbWrite.$queryRaw.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) =>
      /AS "keptBlocked"/.test(strings.join('?'))
        ? Promise.resolve([
            { id: 1, keptBlocked: true, ruleBlocked: true, ruleReason: 'held' },
            { id: 2, keptBlocked: false, ruleBlocked: false, ruleReason: null },
          ])
        : passthrough(strings, ...values)) as never);
    try {
      await handleUnblockImages({ csamReview: true, ids: [1, 2], moderatorId: 2 } as any);

      const disables = capturedClickhouse.filter((sql) => sql.includes('blocked_images'));
      // The disable read and its CSAM check: each one names the restored hash only.
      expect(disables.length).toBeGreaterThan(0);
      for (const sql of disables) {
        expect(sql).toContain('222222');
        expect(sql).not.toContain('111111');
      }
    } finally {
      dbWrite.$queryRaw.mockImplementation(passthrough as never);
    }
  });
});

describe('handleUnblockImages and a rule-Blocked row sharing a pHash with a restored one', () => {
  it('keeps a hash a kept row shares on the blocklist and lifts the unshared restored hash', async () => {
    vi.clearAllMocks();
    capturedClickhouse.length = 0;
    vi.mocked(createNotification).mockResolvedValue(undefined as never);
    const image = {
      userId: 1,
      postId: null,
      nsfwLevel: 32,
      blockedFor: 'moderated',
      needsReview: null,
    };
    mockFindMany.mockResolvedValue([
      { ...image, id: 1, pHash: 333333n },
      { ...image, id: 2, pHash: 333333n },
      { ...image, id: 3, pHash: 444444n },
    ] as never);
    const passthrough = dbWrite.$queryRaw.getMockImplementation()!;
    dbWrite.$queryRaw.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) =>
      /AS "keptBlocked"/.test(strings.join('?'))
        ? Promise.resolve([
            { id: 1, keptBlocked: true, ruleBlocked: true, ruleReason: 'held' },
            { id: 2, keptBlocked: false, ruleBlocked: false, ruleReason: null },
            { id: 3, keptBlocked: false, ruleBlocked: false, ruleReason: null },
          ])
        : passthrough(strings, ...values)) as never);
    try {
      const result = await handleUnblockImages({
        csamReview: true,
        ids: [1, 2, 3],
        moderatorId: 2,
      } as any);

      expect(result.restored.map(({ id }) => id)).toEqual([2, 3]);
      const disables = capturedClickhouse.filter((sql) => sql.includes('blocked_images'));
      expect(disables.length).toBeGreaterThan(0);
      for (const sql of disables) {
        expect(sql).toContain('444444');
        expect(sql).not.toContain('333333');
      }
    } finally {
      dbWrite.$queryRaw.mockImplementation(passthrough as never);
    }
  });
});

describe('handleUnblockImages when a follow-up of a committed lift rejects', () => {
  it('still takes the restored pHash off the blocklist, then rethrows', async () => {
    vi.clearAllMocks();
    capturedClickhouse.length = 0;
    vi.mocked(queueComicsForPanelImages).mockRejectedValueOnce(new Error('comics queue down'));
    mockFindMany.mockResolvedValue([
      {
        id: 7,
        userId: 1,
        postId: null,
        pHash: 777777n,
        nsfwLevel: 32,
        blockedFor: 'moderated',
        needsReview: null,
      },
    ] as never);
    const passthrough = dbWrite.$queryRaw.getMockImplementation()!;
    let liftReads = 0;
    dbWrite.$queryRaw.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) => {
      if (!/AS "keptBlocked"/.test(strings.join('?'))) return passthrough(strings, ...values);
      liftReads++;
      return Promise.resolve([{ id: 7, keptBlocked: false, ruleBlocked: false, ruleReason: null }]);
    }) as never);
    try {
      await expect(
        handleUnblockImages({ csamReview: true, ids: [7], moderatorId: 2 } as any)
      ).rejects.toThrow('comics queue down');

      expect(liftReads).toBe(1);
      const disables = capturedClickhouse.filter((sql) => sql.includes('blocked_images'));
      expect(disables.length).toBeGreaterThan(0);
      expect(disables.some((sql) => sql.includes('777777'))).toBe(true);
    } finally {
      dbWrite.$queryRaw.mockImplementation(passthrough as never);
    }
  });
});

describe('handleUnblockImages when one chunk fails while another is still lifting', () => {
  const SHARED = 888888n;
  const OWN = 999999n;
  const rows = (ids: number[], needsReviewOf: (id: number) => string | null = () => null) =>
    ids.map((id) => ({
      id,
      userId: 1,
      postId: null,
      pHash: id === 2 || id === 501 ? SHARED : id === 3 ? OWN : null,
      nsfwLevel: 32,
      blockedFor: 'moderated',
      needsReview: needsReviewOf(id),
    }));
  const liftRow = (id: unknown) =>
    id === 501
      ? { id, keptBlocked: true, ruleBlocked: true, ruleReason: 'held' }
      : { id, keptBlocked: false, ruleBlocked: false, ruleReason: null };

  it('keeps a hash a slower chunk then puts under its rule Block on the blocklist', async () => {
    vi.clearAllMocks();
    capturedClickhouse.length = 0;
    vi.mocked(queueComicsForPanelImages).mockRejectedValueOnce(new Error('comics queue down'));
    // Chunk 1 is ids 1-500 (2 restored with SHARED); chunk 2 is id 501, rule-blocked with SHARED.
    mockFindMany.mockResolvedValue(rows(Array.from({ length: 501 }, (_, i) => i + 1)) as never);
    const passthrough = dbWrite.$queryRaw.getMockImplementation()!;
    dbWrite.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      if (!/AS "keptBlocked"/.test(strings.join('?'))) return passthrough(strings, ...values);
      const written = unblockedRows(values).map(({ id }) => liftRow(id));
      // Chunk 2 commits after chunk 1's follow-up has already rejected.
      if (written.some(({ id }) => id === 501)) await new Promise((r) => setTimeout(r, 30));
      return written;
    }) as never);
    try {
      await expect(
        handleUnblockImages({ csamReview: true, ids: [], moderatorId: 2 } as any)
      ).rejects.toThrow('comics queue down');

      const disables = capturedClickhouse.filter((sql) => sql.includes('blocked_images'));
      expect(disables.join(' ')).toContain('999999');
      expect(disables.join(' ')).not.toContain('888888');
    } finally {
      dbWrite.$queryRaw.mockImplementation(passthrough as never);
    }
  });

  it("keeps a hash on the blocklist when a group's UPDATE committed its rule Block and a sibling group's failed", async () => {
    vi.clearAllMocks();
    capturedClickhouse.length = 0;
    // Chunk 2 is ids 501 (no review) and 502 (poi review): two UPDATEs, and 502's rejects.
    mockFindMany.mockResolvedValue(
      rows(
        Array.from({ length: 502 }, (_, i) => i + 1),
        (id) => (id === 502 ? 'poi' : null)
      ) as never
    );
    const passthrough = dbWrite.$queryRaw.getMockImplementation()!;
    dbWrite.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      if (!/AS "keptBlocked"/.test(strings.join('?'))) return passthrough(strings, ...values);
      const ids = unblockedRows(values).map(({ id }) => id);
      if (ids.includes(502)) throw new Error('poi group write failed');
      return ids.map(liftRow);
    }) as never);
    try {
      await expect(
        handleUnblockImages({ csamReview: true, ids: [], moderatorId: 2 } as any)
      ).rejects.toThrow('poi group write failed');

      const disables = capturedClickhouse.filter((sql) => sql.includes('blocked_images'));
      expect(disables.join(' ')).toContain('999999');
      expect(disables.join(' ')).not.toContain('888888');
    } finally {
      dbWrite.$queryRaw.mockImplementation(passthrough as never);
    }
  });

  // Id 1 (appeal review) and id 2 (poi review) are two UPDATEs in one chunk; 2's rejects. Id 1 is lifted
  // either way, so its follow-ups and its appeal's settlement still run before the error is rethrown.
  it("runs a committed group's follow-ups and settles its appeal when a sibling group's UPDATE rejects", async () => {
    vi.clearAllMocks();
    capturedClickhouse.length = 0;
    capturedExecRaw.length = 0;
    mockFindMany.mockResolvedValue(rows([1, 2], (id) => (id === 1 ? 'appeal' : 'poi')) as never);
    const passthrough = dbWrite.$queryRaw.getMockImplementation()!;
    dbWrite.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      if (!/AS "keptBlocked"/.test(strings.join('?'))) return passthrough(strings, ...values);
      const ids = unblockedRows(values).map(({ id }) => id);
      if (ids.includes(2)) throw new Error('poi group write failed');
      return ids.map(liftRow);
    }) as never);
    try {
      await expect(
        handleUnblockImages({ csamReview: true, ids: [1, 2], moderatorId: 2 } as any)
      ).rejects.toThrow('poi group write failed');

      const sqlOf = (strings: unknown) =>
        Array.isArray(strings) ? strings.join('?') : String(strings);
      expect(vi.mocked(deleteImagTagsForReviewByImageIds).mock.calls).toEqual([[[1]]]);
      // The appeal settlement queues its own levelImageIds call; the lift's is the minorImageIds one.
      const minorQueues = vi
        .mocked(queueDocumentsForImageMinorChanges)
        .mock.calls.filter(([args]) => 'minorImageIds' in (args as object));
      expect(minorQueues).toEqual([[{ minorImageIds: [1] }]]);
      const deferredDrops = dbWrite.$executeRaw.mock.calls.filter(([s]) =>
        sqlOf(s).includes('DELETE FROM "ImageDeferredBlockEffect"')
      );
      expect(deferredDrops.map((call) => call.at(-1))).toEqual([[1]]);
      const activities = dbWrite.$executeRaw.mock.calls.filter(([s]) =>
        sqlOf(s).includes('INSERT INTO "ModActivity"')
      );
      expect(activities.map((call) => call.slice(1))).toEqual([[2, 'image', 'review', [1]]]);
      const appealClaims = vi.mocked(dbWrite.appeal.updateManyAndReturn).mock.calls;
      expect(appealClaims.map(([args]) => (args as any).where.entityId)).toEqual([{ in: [1] }]);

      // The rejected group's id 2 is still blocked: it must stay in the purge queue, unrated and
      // out of the search index. Each follow-up runs once, over exactly the committed id.
      const purgeDrops = dbWrite.$executeRaw.mock.calls.filter(([s]) =>
        /DELETE FROM "JobQueue"[\s\S]*"entityId" = ANY\(/.test(sqlOf(s))
      );
      expect(purgeDrops.map((call) => call.at(-1))).toEqual([[1]]);
      const rescans = dbWrite.$queryRaw.mock.calls.filter(([s]) =>
        /SET ingestion = CASE/.test(sqlOf(s))
      );
      expect(rescans.map((call) => call[4])).toEqual([[1]]);
      expect(vi.mocked(imagesMetricsSearchIndex.queueUpdate).mock.calls).toEqual([
        [[{ id: 1, action: SearchIndexUpdateQueueAction.Update }]],
      ]);
    } finally {
      dbWrite.$queryRaw.mockImplementation(passthrough as never);
    }
  });

  it('rethrows the rejected UPDATE and logs a follow-up or appeal failure of the committed group', async () => {
    vi.clearAllMocks();
    capturedClickhouse.length = 0;
    mockFindMany.mockResolvedValue(rows([1, 2], (id) => (id === 1 ? 'appeal' : 'poi')) as never);
    vi.mocked(queueComicsForPanelImages).mockRejectedValueOnce(new Error('comics queue down'));
    vi.mocked(dbWrite.appeal.updateManyAndReturn).mockRejectedValueOnce(
      new Error('appeal claim failed')
    );
    const passthrough = dbWrite.$queryRaw.getMockImplementation()!;
    dbWrite.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      if (!/AS "keptBlocked"/.test(strings.join('?'))) return passthrough(strings, ...values);
      const ids = unblockedRows(values).map(({ id }) => id);
      if (ids.includes(2)) throw new Error('poi group write failed');
      return ids.map(liftRow);
    }) as never);
    try {
      await expect(
        handleUnblockImages({ csamReview: true, ids: [1, 2], moderatorId: 2 } as any)
      ).rejects.toThrow('poi group write failed');
      const messages = vi.mocked(logToAxiom).mock.calls.map(([entry]) => (entry as any).message);
      expect(messages).toContain('lift follow-ups failed after a sibling group rejected');
      expect(messages).toContain('appeal resolution failed after an earlier unblock error');
    } finally {
      dbWrite.$queryRaw.mockImplementation(passthrough as never);
    }
  });

  const remixMarks = () =>
    dbWrite.$executeRaw.mock.calls
      .filter(([s]) => (s as string[]).join('?').includes('remixSourceReviewed'))
      .map((call) => (call.at(-1) as { values: unknown[] }).values);

  it('marks a committed remix source reviewed when a sibling group rejects', async () => {
    vi.clearAllMocks();
    mockFindMany.mockResolvedValue(
      rows([1, 2], (id) => (id === 1 ? 'remixSource' : 'poi')) as never
    );
    const passthrough = dbWrite.$queryRaw.getMockImplementation()!;
    dbWrite.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      if (!/AS "keptBlocked"/.test(strings.join('?'))) return passthrough(strings, ...values);
      const ids = unblockedRows(values).map(({ id }) => id);
      if (ids.includes(2)) throw new Error('poi group write failed');
      return ids.map(liftRow);
    }) as never);
    try {
      await expect(
        handleUnblockImages({ csamReview: true, ids: [1, 2], moderatorId: 2 } as any)
      ).rejects.toThrow('poi group write failed');
      expect(remixMarks()).toEqual([[1]]);
    } finally {
      dbWrite.$queryRaw.mockImplementation(passthrough as never);
    }
  });

  // Decision: the appeal claim and the remix mark are separate steps. An appeal throw must not skip
  // the remix mark of rows that are already lifted, or the remix-source audit re-flags them. If you
  // are about to merge them back into one try, this test is why not.
  it('still marks the remix source reviewed when the appeal claim throws, then rethrows it', async () => {
    vi.clearAllMocks();
    mockFindMany.mockResolvedValue(
      rows([1, 3], (id) => (id === 1 ? 'appeal' : 'remixSource')) as never
    );
    vi.mocked(dbWrite.appeal.updateManyAndReturn).mockRejectedValueOnce(
      new Error('appeal claim failed')
    );
    await expect(
      handleUnblockImages({ csamReview: true, ids: [1, 3], moderatorId: 2 } as any)
    ).rejects.toThrow('appeal claim failed');
    expect(remixMarks()).toEqual([[3]]);
  });

  it.each([
    { appealFails: false, thrown: 'remix mark failed', logged: [] },
    {
      appealFails: true,
      thrown: 'appeal claim failed',
      logged: ['remix-source review mark failed after an earlier unblock error'],
    },
  ])(
    'rethrows the first of the appeal and remix-mark errors and logs the other (appeal fails: $appealFails)',
    async ({ appealFails, thrown, logged }) => {
      vi.clearAllMocks();
      mockFindMany.mockResolvedValue(
        rows([1, 3], (id) => (id === 1 ? 'appeal' : 'remixSource')) as never
      );
      const appealClaim = vi.mocked(dbWrite.appeal.updateManyAndReturn);
      if (appealFails) appealClaim.mockRejectedValueOnce(new Error('appeal claim failed'));
      else appealClaim.mockResolvedValueOnce([] as never);
      const capture = dbWrite.$executeRaw.getMockImplementation()!;
      dbWrite.$executeRaw.mockImplementation(((
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        const result = capture(strings, ...values);
        if (strings.join('?').includes('remixSourceReviewed'))
          return Promise.reject(new Error('remix mark failed'));
        return result;
      }) as never);
      try {
        await expect(
          handleUnblockImages({ csamReview: true, ids: [1, 3], moderatorId: 2 } as any)
        ).rejects.toThrow(thrown);
        const messages = vi.mocked(logToAxiom).mock.calls.map(([entry]) => (entry as any).message);
        expect(messages.filter((m) => m?.startsWith('remix-source'))).toEqual(logged);
        expect(remixMarks()).toEqual([[3]]);
      } finally {
        dbWrite.$executeRaw.mockImplementation(capture as never);
      }
    }
  );

  // Chunk 1 (ids 1-500) rejects in its poi group before chunk 2 (id 501, appeal review) commits.
  // Chunk 2's follow-ups and appeal still run, and chunk 1's error is the one rethrown.
  it('runs a later chunk to the end after an earlier chunk rejected', async () => {
    vi.clearAllMocks();
    capturedExecRaw.length = 0;
    mockFindMany.mockResolvedValue(
      rows(
        Array.from({ length: 501 }, (_, i) => i + 1),
        (id) => (id === 2 ? 'poi' : id === 501 ? 'appeal' : null)
      ) as never
    );
    const passthrough = dbWrite.$queryRaw.getMockImplementation()!;
    dbWrite.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      if (!/AS "keptBlocked"/.test(strings.join('?'))) return passthrough(strings, ...values);
      const ids = unblockedRows(values).map(({ id }) => id);
      if (ids.includes(2)) throw new Error('poi group write failed');
      if (ids.includes(501)) await new Promise((r) => setTimeout(r, 30));
      return ids.map((id) => ({ id, keptBlocked: false, ruleBlocked: false, ruleReason: null }));
    }) as never);
    try {
      await expect(
        handleUnblockImages({ csamReview: true, ids: [], moderatorId: 2 } as any)
      ).rejects.toThrow('poi group write failed');
      const appealClaims = vi.mocked(dbWrite.appeal.updateManyAndReturn).mock.calls;
      expect(appealClaims.map(([args]) => (args as any).where.entityId)).toEqual([{ in: [501] }]);
      const deferredDrops = dbWrite.$executeRaw.mock.calls.filter(([s]) =>
        (s as string[]).join('?').includes('DELETE FROM "ImageDeferredBlockEffect"')
      );
      expect(deferredDrops.map((call) => call.at(-1))).toContainEqual([501]);
    } finally {
      dbWrite.$queryRaw.mockImplementation(passthrough as never);
    }
  });

  it("rethrows the chunk's error, not the blocklist write's, and logs the blocklist failure", async () => {
    vi.clearAllMocks();
    capturedClickhouse.length = 0;
    vi.mocked(queueComicsForPanelImages).mockRejectedValueOnce(new Error('comics queue down'));
    clickhouseFault.liveRows = [{ hash: '999999', reason: 'TOS' }];
    clickhouseFault.insertError = new Error('blocklist write failed');
    mockFindMany.mockResolvedValue(rows([3]) as never);
    try {
      await expect(
        handleUnblockImages({ csamReview: true, ids: [3], moderatorId: 2 } as any)
      ).rejects.toThrow('comics queue down');
      expect(vi.mocked(logToAxiom)).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'unblock-images',
          message: 'blocklist removal failed after a lift chunk rejected',
        })
      );
    } finally {
      delete clickhouseFault.liveRows;
      delete clickhouseFault.insertError;
    }
  });
});

describe('handleUnblockImages over more than one chunk', () => {
  it('keeps a hash a rule-Blocked row in one chunk shares with a restored row in another', async () => {
    vi.clearAllMocks();
    capturedClickhouse.length = 0;
    vi.mocked(createNotification).mockResolvedValue(undefined as never);
    // 501 rows: two chunks of the unblock's limiter, which takes 500 at a time.
    const ids = Array.from({ length: 501 }, (_, i) => i + 1);
    const hashOf = (id: number) => (id === 1 || id === 501 ? 555555n : id === 2 ? 666666n : null);
    mockFindMany.mockResolvedValue(
      ids.map((id) => ({
        id,
        userId: 1,
        postId: null,
        pHash: hashOf(id),
        nsfwLevel: 32,
        blockedFor: 'moderated',
        needsReview: null,
      })) as never
    );
    const passthrough = dbWrite.$queryRaw.getMockImplementation()!;
    dbWrite.$queryRaw.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) =>
      /AS "keptBlocked"/.test(strings.join('?'))
        ? Promise.resolve(
            unblockedRows(values).map(({ id }) =>
              id === 1
                ? { id, keptBlocked: true, ruleBlocked: true, ruleReason: 'held' }
                : { id, keptBlocked: false, ruleBlocked: false, ruleReason: null }
            )
          )
        : passthrough(strings, ...values)) as never);
    try {
      const result = await handleUnblockImages({ csamReview: true, ids, moderatorId: 2 } as any);

      expect(result.restored.map(({ id }) => id)).toContain(501);
      const disables = capturedClickhouse.filter((sql) => sql.includes('blocked_images'));
      expect(disables.join(' ')).not.toContain('555555');
      expect(disables.length).toBeGreaterThan(0);
      for (const sql of disables) expect(sql).toContain('666666');
    } finally {
      dbWrite.$queryRaw.mockImplementation(passthrough as never);
    }
  });
});

describe('handleUnblockImages and a block that put its effects off', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedExecRaw.length = 0;
    mockFindMany.mockResolvedValue([
      {
        id: 128489949,
        userId: 1,
        pHash: null,
        postId: null,
        nsfwLevel: 32,
        blockedFor: 'moderated',
        // The CSAM review cleared the flag that held the block's effects back.
        needsReview: null,
      },
    ] as never);
  });

  it('drops them unfired', async () => {
    await handleUnblockImages({
      csamReview: true,
      ids: [128489949],
      moderatorId: undefined,
    } as any);

    const drops = dbWrite.$executeRaw.mock.calls.filter(([strings]) =>
      (strings as TemplateStringsArray).join('?').includes('DELETE FROM "ImageDeferredBlockEffect"')
    );
    expect(drops.map((d) => d.slice(1))).toEqual([[[128489949]]]);
  });
});

describe('resolveEntityAppeal on an image', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedQueryRaw.length = 0;
    capturedExecRaw.length = 0;
    capturedExecUnsafe.length = 0;
    capturedClickhouse.length = 0;
    useAppealTable([
      {
        id: 555,
        entityId: 128489949,
        entityType: ENTITY_IMAGE,
        userId: 1,
        status: 'Pending',
        buzzTransactionId: null,
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ]);
  });

  it('clears the appeal review on the approved image, which a scan would keep', async () => {
    const pg = new PGlite();
    await pg.exec(`CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Rescan', 'Error', 'Blocked');
      ${CSAM_LINK_TABLES_SQL}
      ${WITHHELD_TABLES_SQL}
      ALTER TABLE "User" ADD "deletedAt" timestamp;
      CREATE TABLE IF NOT EXISTS "ModerationRule" (id int PRIMARY KEY, action text NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true);
      CREATE TABLE IF NOT EXISTS "ModerationRuleVersion" (id serial PRIMARY KEY, "ruleId" int NOT NULL, action text NOT NULL);
      ${PENDING_APPEAL_TABLES}
      CREATE TABLE "Image" (id int PRIMARY KEY, url text NOT NULL DEFAULT 'u', "userId" int, "postId" int,
      "pHash" bigint, "nsfwLevel" int NOT NULL, "nsfwLevelLocked" boolean NOT NULL DEFAULT false,
      "needsReview" text, "blockedFor" text, metadata jsonb, ingestion "ImageIngestionStatus", type text NOT NULL DEFAULT 'image');
      INSERT INTO "User" (id) VALUES (1);
      INSERT INTO "Image" (id, "userId", "postId", "pHash", "nsfwLevel", "needsReview", "blockedFor", metadata, ingestion)
        VALUES (128489949, 1, NULL, 999, 32, 'appeal', 'moderated', '{}'::jsonb, 'Blocked');`);
    const raw = pgliteRaw(pg);
    const capture = dbWrite.$queryRaw.getMockImplementation();
    dbWrite.$queryRaw.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) =>
      /RETURNING "postId", "pHash"/.test(strings.join(''))
        ? raw.queryRaw(strings, ...values)
        : capture!(strings, ...values)) as never);

    try {
      await resolveEntityAppeal({
        ids: [128489949],
        entityType: ENTITY_IMAGE,
        status: APPEAL_APPROVED,
        userId: 2023372,
      } as any);
      const { rows } = await pg.query<{ needsReview: string | null; ingestion: string }>(
        `SELECT "needsReview", ingestion FROM "Image"`
      );
      // Control: the approval's write landed, so the review below is its doing.
      expect(rows[0].ingestion).toBe('Scanned');
      expect(rows[0].needsReview).toBeNull();
    } finally {
      if (capture) dbWrite.$queryRaw.mockImplementation(capture);
      await pg.close();
    }
  });

  it('removes the approved image pHash from the blocked-hash set', async () => {
    await resolveEntityAppeal({
      ids: [128489949],
      entityType: ENTITY_IMAGE,
      status: APPEAL_APPROVED,
      userId: 2023372,
    } as any);

    // bulkRemoveBlockedImages only reaches its clickhouse query when it's handed a non-empty
    // hash list — so a blocked_images query proves the pHash was wired through on approval.
    expect(capturedClickhouse.some((sql) => sql.includes('blocked_images'))).toBe(true);
  });

  it('does NOT touch the blocked-hash set when the appeal is denied', async () => {
    await resolveEntityAppeal({
      ids: [128489949],
      entityType: ENTITY_IMAGE,
      status: 'Rejected',
      userId: 2023372,
    } as any);

    expect(capturedClickhouse.some((sql) => sql.includes('blocked_images'))).toBe(false);
  });

  // An image can be appealed again after a re-block, and a reopened appeal keeps its row. The
  // notification service reuses the row for a repeated key, so a per-entity key would show the
  // second decision as the first one.
  it('keys the resolution notification by appeal, not only by image', async () => {
    await resolveEntityAppeal({
      ids: [128489949],
      entityType: ENTITY_IMAGE,
      status: 'Rejected',
      userId: 2023372,
    } as any);

    expect(createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        key: `entity-appeal-resolved:Image:128489949:555:${Date.parse('2026-01-01T00:00:00Z')}`,
        category: 'Moderation',
      })
    );
  });

  // With several appeals per image, only the pending one may be closed, refunded and notified.
  it('resolves only the pending appeal when the image also has an earlier, decided one', async () => {
    const rows = [
      {
        id: 554,
        entityId: 128489949,
        entityType: ENTITY_IMAGE,
        userId: 1,
        status: 'Approved',
        buzzTransactionId: null,
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
      {
        id: 555,
        entityId: 128489949,
        entityType: ENTITY_IMAGE,
        userId: 1,
        status: 'Pending',
        buzzTransactionId: null,
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ];
    useAppealTable(rows);

    await resolveEntityAppeal({
      ids: [128489949],
      entityType: ENTITY_IMAGE,
      status: 'Rejected',
      userId: 2023372,
    } as any);

    expect(rows.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: 554, status: 'Approved' },
      { id: 555, status: 'Rejected' },
    ]);
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  // Two moderators (or a double submit) resolving one appeal both used to read it Pending, and
  // each refunded it. Only the resolution whose update closes the row may refund.
  it('refunds the fee once when two resolutions of one appeal race', async () => {
    useAppealTable([
      {
        id: 555,
        entityId: 128489949,
        entityType: ENTITY_IMAGE,
        userId: 1,
        status: 'Pending',
        buzzTransactionId: 'appeal-1-1790000000000-abcd1234',
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ]);
    const resolve = () =>
      resolveEntityAppeal({
        ids: [128489949],
        entityType: ENTITY_IMAGE,
        status: APPEAL_APPROVED,
        userId: 2023372,
      } as any);

    await Promise.all([resolve(), resolve()]);

    expect(refundMultiAccountTransaction).toHaveBeenCalledTimes(1);
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  // Decision, not an accident: a timed-out refund may still have landed, so retrying it can pay
  // the fee back twice. Do not restore a blanket retry around this call.
  it('retries an appeal refund only when the request never reached Buzz', async () => {
    useAppealTable([
      {
        id: 555,
        entityId: 128489949,
        entityType: ENTITY_IMAGE,
        userId: 1,
        status: 'Pending',
        buzzTransactionId: 'appeal-1-1790000000000-abcd1234',
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ]);

    await resolveEntityAppeal({
      ids: [128489949],
      entityType: ENTITY_IMAGE,
      status: APPEAL_APPROVED,
      userId: 2023372,
    } as any);

    expect(refundMultiAccountTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ externalTransactionIdPrefix: 'appeal-1-1790000000000-abcd1234' }),
      { shouldRetry: isSafeToRetry }
    );
  });

  it('does not resend an appeal refund that timed out', async () => {
    useAppealTable([
      {
        id: 555,
        entityId: 128489949,
        entityType: ENTITY_IMAGE,
        userId: 1,
        status: 'Pending',
        buzzTransactionId: 'appeal-1-1790000000000-abcd1234',
        createdAt: new Date('2026-01-01T00:00:00Z'),
      },
    ]);
    vi.mocked(refundMultiAccountTransaction).mockRejectedValueOnce(
      Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    );

    await resolveEntityAppeal({
      ids: [128489949],
      entityType: ENTITY_IMAGE,
      status: APPEAL_APPROVED,
      userId: 2023372,
    } as any);

    expect(refundMultiAccountTransaction).toHaveBeenCalledTimes(1);
    expect(logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'resolve-entity-appeal',
        appealId: 555,
        buzzTransactionId: 'appeal-1-1790000000000-abcd1234',
      })
    );
  });
});

// PERMIT site of the minor content rule: a moderator's plain Accept in the minor review queue
// clears the minor flag on mature images and keeps it on safe ones. It is not a gate that hides,
// so it stays off the shared rule; swapping the rule in here keeps mature images flagged.
describe('handleUnblockImages — minor queue Accept truth table', () => {
  it('clears the minor flag on mature images and keeps it on safe ones', async () => {
    const pg = new PGlite();
    await pg.exec(`CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Rescan', 'Error', 'Blocked');
      CREATE TABLE "User" (id int PRIMARY KEY, "deletedAt" timestamp);
      CREATE TABLE "TextScanHold" ("entityType" text, "entityId" int, label text, status text);
      CREATE TABLE IF NOT EXISTS "ModerationRule" (id int PRIMARY KEY, action text NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true);
      CREATE TABLE IF NOT EXISTS "ModerationRuleVersion" (id serial PRIMARY KEY, "ruleId" int NOT NULL, action text NOT NULL);
      ${PENDING_APPEAL_TABLES}
      CREATE TABLE "Image" (id int PRIMARY KEY, "userId" int, "nsfwLevel" int NOT NULL,
      minor boolean NOT NULL, "needsReview" text, "blockedFor" text, metadata jsonb,
      "scannedAt" timestamp, ingestion "ImageIngestionStatus", "scanJobs" jsonb,
      "nsfwLevelLocked" boolean NOT NULL DEFAULT false, type text NOT NULL DEFAULT 'image');
      CREATE TABLE "TagsOnImageDetails" ("imageId" int, disabled boolean);
      CREATE TABLE "ModActivity" ("entityType" text, "entityId" int, activity text,
        "createdAt" timestamp NOT NULL DEFAULT now(), details jsonb, id serial);`);
    const levels: [number, boolean][] = [
      [0, true],
      [1, true],
      [2, true],
      [4, false],
      [8, false],
      [16, false],
    ];
    for (const [i, [nsfwLevel]] of levels.entries())
      await pg.query(
        `INSERT INTO "Image" VALUES ($1, NULL, $2, true, 'minor', NULL, '{}'::jsonb, NULL, 'Pending')`,
        [i + 1, nsfwLevel]
      );
    const raw = pgliteRaw(pg);
    const capture = dbWrite.$queryRaw.getMockImplementation();
    dbWrite.$queryRaw.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.join('').includes('UPDATE "Image"')
        ? raw.queryRaw(strings, ...values)
        : Promise.resolve([])) as never);
    mockFindMany.mockResolvedValue(
      levels.map(([nsfwLevel], i) => ({
        id: i + 1,
        userId: 1,
        pHash: null,
        postId: null,
        nsfwLevel,
        blockedFor: null,
        needsReview: 'minor',
      })) as never
    );

    try {
      await handleUnblockImages({
        csamReview: true,
        ids: levels.map((_, i) => i + 1),
        moderatorId: undefined,
        removeMinorFlag: false,
      } as any);
      const { rows } = await pg.query<{ nsfwLevel: number; minor: boolean; needsReview: string }>(
        `SELECT "nsfwLevel", minor, "needsReview" FROM "Image" ORDER BY id`
      );
      expect(rows.map((row) => [row.nsfwLevel, row.minor])).toEqual(levels);
      // A moderator's decision clears the review a scan could only add to.
      expect(rows.map((row) => row.needsReview)).toEqual(levels.map(() => null));
    } finally {
      if (capture) dbWrite.$queryRaw.mockImplementation(capture);
      await pg.close();
    }
  });
});

// Policy: LIFT_WHILE_OWNER_DELETED in @civitai/shared/account-deletion-grace: a deleted owner's image is never served.
describe('handleUnblockImages while the owner is deleted', () => {
  it('keeps the image Blocked, recorded as Scanned for an account restore; another owner is restored', async () => {
    const pg = new PGlite();
    await pg.exec(`CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Rescan', 'Error', 'Blocked');
      ${CSAM_LINK_TABLES_SQL}
      ${WITHHELD_TABLES_SQL}
      ALTER TABLE "User" ADD "deletedAt" timestamp, ADD "bannedAt" timestamp;
      CREATE TYPE "EntityType" AS ENUM ('Image');
      CREATE TYPE "AppealStatus" AS ENUM ('Pending', 'Approved', 'Rejected');
      CREATE TABLE "Appeal" ("entityType" "EntityType", "entityId" int, status "AppealStatus");
      CREATE TABLE IF NOT EXISTS "ModerationRule" (id int PRIMARY KEY, action text NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true);
      CREATE TABLE IF NOT EXISTS "ModerationRuleVersion" (id serial PRIMARY KEY, "ruleId" int NOT NULL, action text NOT NULL);
      ${PENDING_APPEAL_TABLES}
      CREATE TABLE "Image" (id int PRIMARY KEY, url text, "pHash" bigint, "userId" int, "postId" int, "nsfwLevel" int NOT NULL,
      "nsfwLevelLocked" boolean NOT NULL DEFAULT false,
      minor boolean NOT NULL DEFAULT false, "needsReview" text, "blockedFor" text, metadata jsonb,
      "scannedAt" timestamp, ingestion "ImageIngestionStatus", "scanJobs" jsonb, type text NOT NULL DEFAULT 'image');
      CREATE TABLE "ModActivity" ("userId" int, "entityType" text, "entityId" int, activity text, id serial);
      CREATE DOMAIN "JobQueueType" AS text;
      CREATE TABLE "JobQueue" ("entityId" int, "entityType" "EntityType", type "JobQueueType",
        "createdAt" timestamp(3) NOT NULL DEFAULT now(), PRIMARY KEY ("entityType", "entityId", type));
      INSERT INTO "JobQueue" VALUES (1, 'Image', 'BlockedImageDelete', '2026-01-01');
      INSERT INTO "User" (id, "deletedAt") VALUES (1, now()), (2, NULL);
      INSERT INTO "Image" (id, "userId", "nsfwLevel", "blockedFor", metadata, ingestion) VALUES
        -- The grace block's recorded rating, a moderator's lock: it outlives the lift, so a restore
        -- puts the lock back.
        (1, 1, 4, 'moderated', '{"ruleId": 3, "keep": 1, "accountDeletionPriorNsfwLevel": 4, "accountDeletionPriorNsfwLevelLocked": true}', 'Blocked'),
        (2, 2, 32, 'moderated', '{"ruleId": 3, "keep": 1}', 'Blocked');
      UPDATE "Image" SET url = 'img-' || id;`);
    const raw = pgliteRaw(pg);
    const capture = dbWrite.$queryRaw.getMockImplementation();
    const captureExec = dbWrite.$executeRaw.getMockImplementation();
    dbWrite.$executeRaw.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) =>
      /INSERT INTO "(ModActivity|JobQueue)"/.test(strings.join(''))
        ? raw.executeRaw(strings, ...values)
        : Promise.resolve(0)) as never);
    vi.mocked(imagesMetricsSearchIndex.queueUpdate).mockClear();
    dbWrite.$queryRaw.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) =>
      /AS "keptBlocked"|RETURNING "Image".id/.test(strings.join(''))
        ? raw.queryRaw(strings, ...values)
        : Promise.resolve([])) as never);
    mockFindMany.mockResolvedValue(
      [1, 2].map((id) => ({
        id,
        userId: id,
        pHash: null,
        postId: null,
        nsfwLevel: 32,
        blockedFor: 'moderated',
        needsReview: null,
      })) as never
    );

    try {
      const result = await handleUnblockImages({
        csamReview: true,
        ids: [1, 2],
        moderatorId: 9,
      } as any);
      expect({
        restored: result.restored.map((x) => x.id),
        kept: result.kept.map((x) => x.id),
      }).toEqual({ restored: [2], kept: [1] });
      const { rows } = await pg.query<{
        id: number;
        ingestion: string;
        blockedFor: string | null;
        metadata: unknown;
      }>(
        `SELECT id, ingestion::text AS ingestion, "blockedFor", metadata FROM "Image" ORDER BY id`
      );
      expect(rows).toEqual([
        {
          id: 1,
          ingestion: 'Blocked',
          blockedFor: 'moderated',
          metadata: {
            keep: 1,
            accountDeletionPriorIngestion: 'Scanned',
            accountDeletionPriorBlockedFor: null,
            accountDeletionPriorNeedsReview: null,
            accountDeletionPriorNsfwLevel: 4,
            accountDeletionPriorNsfwLevelLocked: true,
          },
        },
        { id: 2, ingestion: 'Scanned', blockedFor: null, metadata: { keep: 1 } },
      ]);
      const level = await pg.query(`SELECT "nsfwLevel" FROM "Image" WHERE id = 1`);
      expect(level.rows).toEqual([{ nsfwLevel: 32 }]);
      // Not a takedown activity for the kept row; 'review' only for the restored one.
      const acts = await pg.query(`SELECT "entityId", activity FROM "ModActivity" ORDER BY 1`);
      expect(acts.rows).toEqual([
        { entityId: 1, activity: 'reviewOwnerDeleted' },
        { entityId: 2, activity: 'review' },
      ]);
      // The kept row's purge clock starts again.
      const clock = await pg.query(
        `SELECT "createdAt" > now() - interval '1 hour' AS fresh FROM "JobQueue" WHERE "entityId" = 1`
      );
      expect(clock.rows).toEqual([{ fresh: true }]);
      // Out of search for the kept row, updated for the restored one.
      expect(
        vi.mocked(imagesMetricsSearchIndex.queueUpdate).mock.calls.flatMap(([items]) => items)
      ).toEqual(
        expect.arrayContaining([
          { id: 1, action: SearchIndexUpdateQueueAction.Delete },
          { id: 2, action: SearchIndexUpdateQueueAction.Update },
        ])
      );

      // The owner comes back: the account restore brings the kept image back Scanned.
      await pg.query(`UPDATE "User" SET "deletedAt" = NULL WHERE id = 1`);
      await unblockAccountDeletionImages(1);
      const back = await pg.query(
        `SELECT ingestion::text AS ingestion, "blockedFor", metadata FROM "Image" WHERE id = 1`
      );
      expect(back.rows).toEqual([
        { ingestion: 'Scanned', blockedFor: null, metadata: { keep: 1 } },
      ]);
    } finally {
      if (capture) dbWrite.$queryRaw.mockImplementation(capture);
      if (captureExec) dbWrite.$executeRaw.mockImplementation(captureExec);
      await pg.close();
    }
  });
});

describe('handleUnblockImages and the CSAM review flag', () => {
  // Flagged: removed or live, the owner deleted (1) or not (2). Image 5 is the control.
  const SEED = `CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Rescan', 'Error', 'Blocked');
      CREATE TABLE "User" (id int PRIMARY KEY, "deletedAt" timestamp, "bannedAt" timestamp);
      CREATE TABLE IF NOT EXISTS "ModerationRule" (id int PRIMARY KEY, action text NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true);
      CREATE TABLE IF NOT EXISTS "ModerationRuleVersion" (id serial PRIMARY KEY, "ruleId" int NOT NULL, action text NOT NULL);
      ${PENDING_APPEAL_TABLES}
      CREATE TABLE "Image" (id int PRIMARY KEY, "userId" int, "postId" int, "nsfwLevel" int NOT NULL,
      "nsfwLevelLocked" boolean NOT NULL DEFAULT false,
      minor boolean NOT NULL DEFAULT false, "needsReview" text, "blockedFor" text, metadata jsonb,
      "scannedAt" timestamp, ingestion "ImageIngestionStatus", "scanJobs" jsonb, type text NOT NULL DEFAULT 'image');
      INSERT INTO "User" VALUES (1, now()), (2, NULL);
      INSERT INTO "Image" (id, "userId", "nsfwLevel", "needsReview", "blockedFor", ingestion) VALUES
        (1, 2, 32, 'csam', 'moderated', 'Blocked'),
        (2, 2, 4, 'csam', NULL, 'Scanned'),
        (3, 1, 32, 'csam', 'moderated', 'Blocked'),
        (4, 1, 4, 'csam', NULL, 'Scanned'),
        (5, 2, 32, NULL, 'moderated', 'Blocked');`;
  const FLAGGED_ROWS = [
    { id: 1, needsReview: 'csam', blockedFor: 'moderated', ingestion: 'Blocked' },
    { id: 2, needsReview: 'csam', blockedFor: null, ingestion: 'Scanned' },
    { id: 3, needsReview: 'csam', blockedFor: 'moderated', ingestion: 'Blocked' },
    { id: 4, needsReview: 'csam', blockedFor: null, ingestion: 'Scanned' },
  ];

  /** Unblocks images 1-5 against PGlite. `readsMissTheFlag` lists every image unflagged and makes the
   *  primary re-check find none, so only the UPDATE's own WHERE stands between them. */
  const unblockAll = async (readsMissTheFlag: boolean) => {
    const pg = new PGlite();
    await pg.exec(SEED);
    const raw = pgliteRaw(pg);
    const capture = dbWrite.$queryRaw.getMockImplementation();
    const captureExec = dbWrite.$executeRaw.getMockImplementation();
    const deferredDrops: unknown[] = [];
    dbWrite.$executeRaw.mockImplementation(((
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      if (strings.join('').includes('DELETE FROM "ImageDeferredBlockEffect"'))
        deferredDrops.push(values[0]);
      return Promise.resolve(0);
    }) as never);
    vi.mocked(deleteImagTagsForReviewByImageIds).mockClear();
    vi.mocked(queueComicsForPanelImages).mockClear();
    vi.mocked(queueDocumentsForImageMinorChanges).mockClear();
    dbWrite.$queryRaw.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join('');
      if (/AS "keptBlocked"/.test(text)) return raw.queryRaw(strings, ...values);
      if (/SELECT id FROM "Image"/.test(text))
        return readsMissTheFlag ? Promise.resolve([]) : raw.queryRaw(strings, ...values);
      return Promise.resolve([]);
    }) as never);
    const { rows: seeded } = await pg.query<{
      id: number;
      needsReview: string | null;
      blockedFor: string | null;
    }>(`SELECT id, "needsReview", "blockedFor" FROM "Image" ORDER BY id`);
    mockFindMany.mockResolvedValue(
      seeded.map((row) => ({
        ...row,
        needsReview: readsMissTheFlag ? null : row.needsReview,
        userId: 1,
        pHash: null,
        postId: null,
        nsfwLevel: 32,
      })) as never
    );
    try {
      const result = await handleUnblockImages({
        csamReview: true,
        ids: [1, 2, 3, 4, 5],
        moderatorId: 9,
      } as any);
      const { rows } = await pg.query(
        `SELECT id, "needsReview", "blockedFor", ingestion::text AS ingestion FROM "Image" ORDER BY id`
      );
      // The ids each follow-up was handed.
      const followUps = {
        deferredDrops,
        reviewTags: vi.mocked(deleteImagTagsForReviewByImageIds).mock.calls.map(([ids]) => ids),
        comics: vi.mocked(queueComicsForPanelImages).mock.calls.map(([ids]) => ids),
        minor: vi
          .mocked(queueDocumentsForImageMinorChanges)
          .mock.calls.map(([arg]) => (arg as { minorImageIds?: number[] }).minorImageIds)
          .filter(Boolean),
      };
      return { restored: result.restored.map((x) => x.id), rows, followUps };
    } finally {
      if (capture) dbWrite.$queryRaw.mockImplementation(capture);
      if (captureExec) dbWrite.$executeRaw.mockImplementation(captureExec);
      await pg.close();
    }
  };

  it('leaves each flagged image flagged and as it was, and restores the other', async () => {
    const { restored, rows } = await unblockAll(false);
    expect(restored).toEqual([5]);
    expect(rows).toEqual([
      ...FLAGGED_ROWS,
      { id: 5, needsReview: null, blockedFor: null, ingestion: 'Scanned' },
    ]);
  });

  it('leaves them as they were from the UPDATE alone, when the reads before it miss the flag', async () => {
    const { restored, rows, followUps } = await unblockAll(true);
    expect(restored).toEqual([5]);
    expect(rows.slice(0, 4)).toEqual(FLAGGED_ROWS);
    // A row the UPDATE skipped gets none of the unblock's follow-ups.
    expect(followUps).toEqual({
      deferredDrops: [[5]],
      reviewTags: [[5]],
      comics: [[5]],
      minor: [[5]],
    });
  });
});

// Policy: LIFT_WHILE_OWNER_DELETED in @civitai/shared/account-deletion-grace: a deleted owner's image is never served.
describe('rescanUnratedImages after a lift kept blocked for a deleted owner', () => {
  it('counts the kept lift as a moderator review and does not send the image back to the scanner', async () => {
    const pg = new PGlite();
    await pg.exec(`CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Rescan', 'Error', 'Blocked');
      CREATE TABLE IF NOT EXISTS "ModerationRule" (id int PRIMARY KEY, action text NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true);
      CREATE TABLE IF NOT EXISTS "ModerationRuleVersion" (id serial PRIMARY KEY, "ruleId" int NOT NULL, action text NOT NULL);
      ${PENDING_APPEAL_TABLES}
      CREATE TABLE "Image" (id int PRIMARY KEY, "nsfwLevel" int NOT NULL, "blockedFor" text,
        ingestion "ImageIngestionStatus", "scanJobs" jsonb, type text NOT NULL DEFAULT 'image');
      CREATE TABLE "TagsOnImageDetails" ("imageId" int, disabled boolean);
      CREATE TABLE "ModActivity" ("entityType" text, "entityId" int, activity text, id serial);
      INSERT INTO "Image" VALUES (1, 0, NULL, 'Scanned', NULL), (2, 0, NULL, 'Scanned', NULL);
      INSERT INTO "ModActivity" VALUES ('image', 1, 'reviewOwnerDeleted');`);
    const raw = pgliteRaw(pg);
    const capture = dbWrite.$queryRaw.getMockImplementation();
    dbWrite.$queryRaw.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.join('').includes('RETURNING i.id, i.ingestion')
        ? raw.queryRaw(strings, ...values)
        : Promise.resolve([])) as never);
    try {
      await rescanUnratedImages([1, 2]);
      const { rows } = await pg.query<{ id: number; ingestion: string }>(
        `SELECT id, ingestion::text AS ingestion FROM "Image" ORDER BY id`
      );
      expect(rows).toEqual([
        { id: 1, ingestion: 'Scanned' },
        { id: 2, ingestion: 'Rescan' },
      ]);
    } finally {
      if (capture) dbWrite.$queryRaw.mockImplementation(capture);
      await pg.close();
    }
  });
});

describe('handleUnblockImages and the feed sort', () => {
  const TRIGGERS = path.resolve(
    __dirname,
    '../../../../packages/civitai-db-schema/prisma/programmability/image_post_triggers.sql'
  );
  const pause = () => new Promise((r) => setTimeout(r, 20));

  it('moves an image first shown by the release, and no other', async () => {
    const pg = new PGlite();
    await pg.exec(`CREATE TYPE "ImageIngestionStatus" AS ENUM
        ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
      CREATE TABLE "User" (id int PRIMARY KEY, "deletedAt" timestamp, "bannedAt" timestamp);
      CREATE TABLE "Post" (id int PRIMARY KEY, "publishedAt" timestamp(3));
      CREATE TABLE IF NOT EXISTS "ModerationRule" (id int PRIMARY KEY, action text NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true);
      CREATE TABLE IF NOT EXISTS "ModerationRuleVersion" (id serial PRIMARY KEY, "ruleId" int NOT NULL, action text NOT NULL);
      ${PENDING_APPEAL_TABLES}
      CREATE TABLE "Image" (
        id serial PRIMARY KEY, "userId" int, "postId" int,
        "createdAt" timestamp(3) NOT NULL DEFAULT now(), "updatedAt" timestamp(3) NOT NULL DEFAULT now(),
        "scannedAt" timestamp(3), "sortAt" timestamp(3), "firstVisibleAt" timestamp(3),
        ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Pending',
        "needsReview" text, "blockedFor" text, "tosViolation" boolean NOT NULL DEFAULT false,
        "acceptableMinor" boolean NOT NULL DEFAULT false, minor boolean NOT NULL DEFAULT false,
        poi boolean NOT NULL DEFAULT false, "modelRestricted" boolean NOT NULL DEFAULT false,
        "nsfwLevel" int NOT NULL DEFAULT 0, "nsfwLevelLocked" boolean NOT NULL DEFAULT false,
        metadata jsonb NOT NULL DEFAULT '{}', "scanJobs" jsonb, type text NOT NULL DEFAULT 'image');
      CREATE TABLE "TagsOnImageDetails" ("imageId" int, disabled boolean);
      CREATE TABLE "ModActivity" ("userId" int, "entityType" text, "entityId" int, activity text, id serial);
      INSERT INTO "User" VALUES (1, NULL, NULL);
      INSERT INTO "Post" VALUES (1, now() - interval '2 days');`);
    await pg.exec(readFileSync(TRIGGERS, 'utf8'));
    const insert = (id: number, needsReview: string | null) =>
      pg.query(
        `INSERT INTO "Image" (id, "userId", "postId", "createdAt", "scannedAt", ingestion, "nsfwLevel", "needsReview", poi)
         VALUES ($1, 1, 1, now() - interval '2 days', now() - interval '2 days', 'Scanned', 1, $2, $3)`,
        [id, needsReview, needsReview === 'poi']
      );
    // Above image_first_visible_min_id(), which the empty sequence puts at 1.
    const SERVED = 11; // shown, then held again
    const NEVER_SHOWN = 12; // held from upload
    const NEVER_HELD = 13;
    await insert(SERVED, null);
    await insert(NEVER_SHOWN, 'poi');
    await insert(NEVER_HELD, null);
    await pause();
    await pg.query(`UPDATE "Image" SET "needsReview" = 'poi', poi = true WHERE id = $1`, [SERVED]);
    const sortAt = async () =>
      new Map(
        (await pg.query<{ id: number; sortAt: Date }>(`SELECT id, "sortAt" FROM "Image"`)).rows.map(
          (row) => [row.id, row.sortAt.getTime()]
        )
      );
    const before = await sortAt();
    const { rows: shown } = await pg.query<{ id: number }>(
      `SELECT id FROM "Image" WHERE "firstVisibleAt" IS NOT NULL ORDER BY id`
    );
    expect(shown.map((row) => row.id)).toEqual([SERVED, NEVER_HELD]);
    await pause();

    const raw = pgliteRaw(pg);
    const capture = dbWrite.$queryRaw.getMockImplementation();
    dbWrite.$queryRaw.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.join('').includes('UPDATE "Image"')
        ? raw.queryRaw(strings, ...values)
        : Promise.resolve([])) as never);
    mockFindMany.mockResolvedValue(
      [SERVED, NEVER_SHOWN].map((id) => ({
        id,
        userId: 1,
        pHash: null,
        postId: 1,
        nsfwLevel: 1,
        blockedFor: null,
        needsReview: 'poi',
      })) as never
    );

    try {
      const releasedAt = Date.now();
      await handleUnblockImages({
        csamReview: true,
        ids: [SERVED, NEVER_SHOWN],
        moderatorId: undefined,
      } as any);
      const after = await sortAt();
      const { rows } = await pg.query<{ needsReview: string | null }>(
        `SELECT "needsReview" FROM "Image" ORDER BY id`
      );
      expect(rows.map((row) => row.needsReview)).toEqual([null, null, null]);
      expect(after.get(SERVED)).toBe(before.get(SERVED));
      expect(after.get(NEVER_HELD)).toBe(before.get(NEVER_HELD));
      // Its first showing, within a week of publish: the feed lists it from the release.
      expect(after.get(NEVER_SHOWN)).toBeGreaterThanOrEqual(releasedAt - 1000);
    } finally {
      if (capture) dbWrite.$queryRaw.mockImplementation(capture);
      await pg.close();
    }
  });
});

describe('handleUnblockImages and an image withheld from the moderator', () => {
  // A CSAM block lands on the url of image 1 after the caller's own check and before the UPDATE.
  const run = async (csamReview: boolean) => {
    const pg = new PGlite();
    await pg.exec(`CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Rescan', 'Error', 'Blocked');
      ${CSAM_LINK_TABLES_SQL}
      ${WITHHELD_TABLES_SQL}
      ALTER TABLE "User" ADD "deletedAt" timestamp, ADD "bannedAt" timestamp;
      CREATE TYPE "EntityType" AS ENUM ('Image');
      CREATE TYPE "AppealStatus" AS ENUM ('Pending', 'Approved', 'Rejected');
      CREATE TABLE "Appeal" ("entityType" "EntityType", "entityId" int, status "AppealStatus");
      CREATE TABLE IF NOT EXISTS "ModerationRule" (id int PRIMARY KEY, action text NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true);
      CREATE TABLE IF NOT EXISTS "ModerationRuleVersion" (id serial PRIMARY KEY, "ruleId" int NOT NULL, action text NOT NULL);
      ${PENDING_APPEAL_TABLES}
      CREATE TABLE "Image" (id int PRIMARY KEY, url text NOT NULL, "pHash" bigint, "userId" int,
      "postId" int, "nsfwLevel" int NOT NULL, "nsfwLevelLocked" boolean NOT NULL DEFAULT false,
      minor boolean NOT NULL DEFAULT false, "needsReview" text, "blockedFor" text, metadata jsonb,
      "scannedAt" timestamp, ingestion "ImageIngestionStatus", "scanJobs" jsonb, type text NOT NULL DEFAULT 'image');
      CREATE TABLE "ModActivity" ("userId" int, "entityType" text, "entityId" int, activity text, id serial);
      CREATE DOMAIN "JobQueueType" AS text;
      CREATE TABLE "JobQueue" ("entityId" int, "entityType" "EntityType", type "JobQueueType",
        "createdAt" timestamp(3) NOT NULL DEFAULT now(), PRIMARY KEY ("entityType", "entityId", type));
      INSERT INTO "User" (id) VALUES (1), (2);
      INSERT INTO "Appeal" VALUES ('Image', 1, 'Pending');
      INSERT INTO "Image" (id, url, "userId", "nsfwLevel", "blockedFor", "needsReview", metadata, ingestion) VALUES
        (1, 'shared', 1, 32, 'moderated', 'appeal', '{}', 'Blocked');`);
    const raw = pgliteRaw(pg);
    const capture = dbWrite.$queryRaw.getMockImplementation();
    const captureExec = dbWrite.$executeRaw.getMockImplementation();
    dbWrite.$executeRaw.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) =>
      /INSERT INTO "(ModActivity|JobQueue)"/.test(strings.join(''))
        ? raw.executeRaw(strings, ...values)
        : Promise.resolve(0)) as never);
    dbWrite.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      if (!/AS "keptBlocked"/.test(strings.join(''))) return [];
      await pg.exec(
        `INSERT INTO "Image" (id, url, "userId", "nsfwLevel", "blockedFor", ingestion) VALUES (2, 'shared', 2, 32, 'CSAM', 'Blocked') ON CONFLICT DO NOTHING`
      );
      return raw.queryRaw(strings, ...values);
    }) as never);
    vi.mocked(dbWrite.appeal.updateManyAndReturn)
      .mockClear()
      .mockResolvedValue([] as never);
    mockFindMany.mockResolvedValue([
      {
        id: 1,
        userId: 1,
        pHash: null,
        postId: null,
        nsfwLevel: 32,
        blockedFor: 'moderated',
        needsReview: 'appeal',
      },
    ] as never);
    try {
      const result = await handleUnblockImages({ ids: [1], moderatorId: 9, csamReview });
      const { rows } = await pg.query<{ ingestion: string; blockedFor: string | null }>(
        `SELECT ingestion::text AS ingestion, "blockedFor" FROM "Image" WHERE id = 1`
      );
      return {
        restored: result.restored.map((x) => x.id),
        row: rows[0],
        appealClaimed: vi.mocked(dbWrite.appeal.updateManyAndReturn).mock.calls.length > 0,
      };
    } finally {
      if (capture) dbWrite.$queryRaw.mockImplementation(capture);
      if (captureExec) dbWrite.$executeRaw.mockImplementation(captureExec);
      await pg.close();
    }
  };

  it('is not lifted, and its pending appeal is not approved, without the grant', async () => {
    expect(await run(false)).toEqual({
      restored: [],
      row: { ingestion: 'Blocked', blockedFor: 'moderated' },
      appealClaimed: false,
    });
  });

  it('is lifted, and its appeal approved, for a moderator holding the grant', async () => {
    expect(await run(true)).toMatchObject({ restored: [1], appealClaimed: true });
  });
});

/**
 * Both lift doors, on real SQL: the lift UPDATE itself takes a restored row off Blocked and unlocks
 * it, so a step after it that throws cannot leave the row Scanned at Blocked. Image 1 is appealed
 * and Blocked under a rating lock; a CSAM-blocked image 2 on the same url makes it withheld from a
 * moderator without the grant.
 */
describe('a lift of a Blocked, rating-locked image', () => {
  const TAG_LEVEL = 4;
  type Door = 'unblock' | 'appeal';
  const lift = async (
    door: Door,
    {
      csamReview = true,
      ownerDeleted = false,
      withheld = false,
      recomputeThrows = false,
    }: {
      csamReview?: boolean;
      ownerDeleted?: boolean;
      withheld?: boolean;
      recomputeThrows?: boolean;
    } = {}
  ) => {
    const pg = new PGlite();
    await pg.exec(`CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Rescan', 'Error', 'Blocked');
      ${CSAM_LINK_TABLES_SQL}
      ${WITHHELD_TABLES_SQL}
      ALTER TABLE "User" ADD "deletedAt" timestamp, ADD "bannedAt" timestamp;
      CREATE TABLE IF NOT EXISTS "ModerationRule" (id int PRIMARY KEY, action text NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true);
      CREATE TABLE IF NOT EXISTS "ModerationRuleVersion" (id serial PRIMARY KEY, "ruleId" int NOT NULL, action text NOT NULL);
      ${PENDING_APPEAL_TABLES}
      CREATE TABLE "Image" (id int PRIMARY KEY, url text NOT NULL, "pHash" bigint, "userId" int,
      "postId" int, "nsfwLevel" int NOT NULL, "nsfwLevelLocked" boolean NOT NULL DEFAULT false,
      minor boolean NOT NULL DEFAULT false, "needsReview" text, "blockedFor" text, metadata jsonb,
      "scannedAt" timestamp, ingestion "ImageIngestionStatus", "scanJobs" jsonb, type text NOT NULL DEFAULT 'image');
      -- Stands in for the tag recompute: rates an unlocked row at R, as its tags would.
      CREATE FUNCTION update_nsfw_levels_new(ids int[]) RETURNS void LANGUAGE sql AS
        $$ UPDATE "Image" SET "nsfwLevel" = ${TAG_LEVEL} WHERE id = ANY(ids) AND NOT "nsfwLevelLocked" $$;
      INSERT INTO "User" (id, "deletedAt") VALUES (1, ${
        ownerDeleted ? 'now()' : 'NULL'
      }), (2, NULL);
      INSERT INTO "Image" (id, url, "userId", "nsfwLevel", "nsfwLevelLocked", "blockedFor", "needsReview", metadata, ingestion) VALUES
        (1, 'shared', 1, 32, true, 'moderated', 'appeal', '{}', 'Blocked');
      ${
        withheld
          ? `INSERT INTO "Image" (id, url, "userId", "nsfwLevel", "blockedFor", ingestion) VALUES (2, 'shared', 2, 32, 'CSAM', 'Blocked');`
          : ''
      }`);
    const raw = pgliteRaw(pg);
    const capture = dbWrite.$queryRaw.getMockImplementation();
    const captureExec = dbWrite.$executeRaw.getMockImplementation();
    const captureUnsafe = dbWrite.$executeRawUnsafe.getMockImplementation();
    dbWrite.$executeRaw.mockImplementation((() => Promise.resolve(0)) as never);
    // Only the lift UPDATEs run on the database; every other raw read answers empty.
    dbWrite.$queryRaw.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) =>
      /AS "keptBlocked"/.test(strings.join(''))
        ? raw.queryRaw(strings, ...values)
        : Promise.resolve([])) as never);
    dbWrite.$executeRawUnsafe.mockImplementation((async (sql: string) => {
      if (!sql.includes('update_nsfw_levels_new')) return 0;
      if (recomputeThrows) throw new Error('recompute down');
      await pg.query(sql);
      return 0;
    }) as never);
    const appeal = {
      id: 50,
      entityId: 1,
      entityType: ENTITY_IMAGE,
      userId: 1,
      status: APPEAL_APPROVED,
      buzzTransactionId: null,
      resolvedAt: new Date(),
      createdAt: new Date('2026-01-01T00:00:00Z'),
    };
    vi.mocked(dbWrite.appeal.updateManyAndReturn)
      .mockClear()
      .mockResolvedValue([appeal] as never);
    vi.mocked(dbWrite.appeal.updateMany)
      .mockClear()
      .mockResolvedValue({ count: 1 } as never);
    mockFindMany.mockResolvedValue([
      {
        id: 1,
        userId: 1,
        pHash: null,
        postId: null,
        nsfwLevel: 32,
        blockedFor: 'moderated',
        needsReview: 'appeal',
      },
    ] as never);
    try {
      const done =
        door === 'unblock'
          ? handleUnblockImages({ ids: [1], moderatorId: 9, csamReview })
          : resolveEntityAppeal({
              ids: [1],
              entityType: ENTITY_IMAGE,
              status: APPEAL_APPROVED,
              userId: 9,
            } as never);
      const error = await done.then(
        () => null,
        (e: unknown) => e
      );
      const { rows } = await pg.query<Record<string, unknown>>(
        `SELECT ingestion::text AS ingestion, "nsfwLevel", "nsfwLevelLocked" FROM "Image" WHERE id = 1`
      );
      const reopened = vi
        .mocked(dbWrite.appeal.updateMany)
        .mock.calls.some(([args]) => (args as any)?.data?.status === 'Pending');
      return { error, row: rows[0], reopened };
    } finally {
      if (capture) dbWrite.$queryRaw.mockImplementation(capture);
      if (captureExec) dbWrite.$executeRaw.mockImplementation(captureExec);
      if (captureUnsafe) dbWrite.$executeRawUnsafe.mockImplementation(captureUnsafe);
      await pg.close();
    }
  };

  const lifted = { ingestion: 'Scanned', nsfwLevel: TAG_LEVEL, nsfwLevelLocked: false };
  const liftedUnrated = { ...lifted, nsfwLevel: 0 };
  const kept = { ingestion: 'Blocked', nsfwLevel: 32, nsfwLevelLocked: true };

  it.each<Door>(['unblock', 'appeal'])(
    '%s: comes off Blocked, unlocked, and rated from its tags',
    async (door) => {
      expect(await lift(door)).toMatchObject({ error: null, row: lifted, reopened: false });
    }
  );

  it.each<Door>(['unblock', 'appeal'])(
    '%s: keeps level and lock while the owner is deleted',
    async (door) => {
      expect(await lift(door, { ownerDeleted: true })).toMatchObject({ row: kept });
    }
  );

  it.each<Door>(['unblock', 'appeal'])(
    '%s: a recompute that throws leaves the row fully lifted',
    async (door) => {
      const result = await lift(door, { recomputeThrows: true });
      expect(result.row).toEqual(liftedUnrated);
      // The unblock passes the error on; the appeal approval logs it and stays approved.
      if (door === 'unblock') expect(result.error).toBeInstanceOf(Error);
      else expect(result).toMatchObject({ error: null, reopened: false });
    }
  );

  it('appeal: an approval without the grant leaves a withheld image blocked, back to Pending', async () => {
    expect(await lift('appeal', { withheld: true })).toMatchObject({
      row: kept,
      reopened: true,
    });
  });

  it("unblock: a granted moderator's unblock of a withheld image settles its appeal approved", async () => {
    expect(await lift('unblock', { withheld: true, csamReview: true })).toMatchObject({
      error: null,
      row: lifted,
      reopened: false,
    });
    expect(dbWrite.appeal.updateManyAndReturn).toHaveBeenCalled();
  });
});
