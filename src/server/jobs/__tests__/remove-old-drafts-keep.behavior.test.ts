import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';

/** remove-old-drafts against a Postgres stand-in, so the keep predicate inside its DELETE decides. */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { mockDeregisterBatch } = vi.hoisted(() => ({
  mockDeregisterBatch: vi.fn(async (_versionIds: number[]) => ({ deleted: 0 })),
}));
vi.mock('~/utils/storage-resolver', () => ({ deregisterFileLocationsBatch: mockDeregisterBatch }));
vi.mock('~/utils/logging', () => ({ createLogger: () => () => undefined }));
vi.mock('~/server/jobs/job', () => ({ createJob: (_n: string, _c: string, fn: unknown) => fn }));

import { removeOldDrafts } from '~/server/jobs/remove-old-drafts';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';

const FREE_OWNER = 2;
const MODELS = [{ id: 20, userId: FREE_OWNER, versionId: 200 }];

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'Rescan');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int NOT NULL, "postId" int, "nsfwLevel" int NOT NULL DEFAULT 0,
      ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned', "needsReview" text,
      "blockedFor" text, metadata jsonb, "updatedAt" timestamp(3)
    );
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "userId" int NOT NULL, title text, detail text,
      "createdAt" timestamp(3) NOT NULL DEFAULT now(), "publishedAt" timestamp(3),
      "modelVersionId" int, "collectionId" int, metadata jsonb
    );
    CREATE TABLE "Model" (
      id int PRIMARY KEY, "userId" int NOT NULL, status text NOT NULL DEFAULT 'Draft', mode text,
      "deletedBy" int, meta jsonb NOT NULL DEFAULT '{}'
    );
    CREATE TABLE "Thread" (
      id serial PRIMARY KEY, "modelId" int REFERENCES "Model"(id) ON DELETE CASCADE, "reviewId" int,
      "postId" int, "imageId" int, "parentThreadId" int, "rootThreadId" int, "commentId" int,
      metadata jsonb NOT NULL DEFAULT '{}'
    );
    CREATE TABLE "CommentV2" (
      id serial PRIMARY KEY, "userId" int NOT NULL,
      "threadId" int NOT NULL REFERENCES "Thread"(id) ON DELETE CASCADE
    );
    CREATE TABLE "Comment" (
      id serial PRIMARY KEY, "userId" int NOT NULL,
      "modelId" int REFERENCES "Model"(id) ON DELETE CASCADE, "parentId" int
    );
    CREATE TABLE "ResourceReview" (
      id serial PRIMARY KEY, "modelId" int REFERENCES "Model"(id) ON DELETE CASCADE
    );
    CREATE TABLE "ModelVersion" (
      id int PRIMARY KEY, "modelId" int NOT NULL REFERENCES "Model"(id) ON DELETE CASCADE,
      "createdAt" timestamp(3) NOT NULL, "updatedAt" timestamp(3) NOT NULL,
      status text NOT NULL DEFAULT 'Draft', meta jsonb NOT NULL DEFAULT '{}',
      flags int NOT NULL DEFAULT 0
    );
    CREATE TABLE "ModelFile" (
      id serial PRIMARY KEY,
      "modelVersionId" int NOT NULL REFERENCES "ModelVersion"(id) ON DELETE CASCADE,
      "createdAt" timestamp(3) NOT NULL, type text NOT NULL DEFAULT 'Model',
      "sizeKB" float NOT NULL DEFAULT 0, "dataPurged" boolean NOT NULL DEFAULT false, metadata jsonb
    );
    CREATE TABLE "ImageResourceNew" ("imageId" int NOT NULL, "modelVersionId" int NOT NULL);
    CREATE TABLE "CsamReport" (
      id serial PRIMARY KEY, "userId" int, "reportSentAt" timestamp(3), "archivedAt" timestamp(3),
      images jsonb NOT NULL DEFAULT '[]', details jsonb NOT NULL DEFAULT '{}'
    );
  `);
  await applyCsamReportListing((sql) => db.exec(sql));
});
afterAll(() => db.close());

beforeEach(async () => {
  vi.clearAllMocks();
  await db.exec(`
    DELETE FROM "Model";
    INSERT INTO "Model" (id, "userId") VALUES ${MODELS.map((m) => `(${m.id}, ${m.userId})`).join(
      ', '
    )};
    INSERT INTO "ModelVersion" (id, "modelId", "createdAt", "updatedAt") VALUES ${MODELS.map(
      (m) => `(${m.versionId}, ${m.id}, now() - interval '200 days', now() - interval '200 days')`
    ).join(', ')};
  `);
  // The replica SELECT names every model as a candidate; everything on the primary runs on the
  // stand-in.
  dbMock.dbRead.$queryRaw.mockResolvedValue(MODELS.map(({ id, userId }) => ({ id, userId })));
  dbMock.dbWrite.$queryRaw.mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const flat = Prisma.sql(strings, ...(values as never[]));
    return (await db.query(flat.text, flat.values as unknown[])).rows;
  }) as never);
});

const remainingModels = async () =>
  (await db.query<{ id: number }>(`SELECT id FROM "Model" ORDER BY id`)).rows.map((r) => r.id);
const axiomEvents = (message: string) =>
  loggingMock.logToAxiom.mock.calls
    .map(([arg]) => arg as Record<string, unknown>)
    .filter((arg) => arg.message === message);

describe('remove-old-drafts and models a moderator acted on', () => {
  const MOD = 99;
  const CASES = [
    { id: 210, status: 'Draft', mode: 'TakenDown', deletedBy: null, kept: true },
    { id: 220, status: 'Deleted', mode: null, deletedBy: MOD, kept: true },
    { id: 230, status: 'Deleted', mode: 'TakenDown', deletedBy: null, kept: true },
    { id: 240, status: 'Deleted', mode: null, deletedBy: FREE_OWNER, kept: false },
    { id: 250, status: 'Deleted', mode: null, deletedBy: null, kept: false },
    { id: 260, status: 'Draft', mode: null, deletedBy: null, kept: false },
    // Unpublished by a moderator for a violation, then deleted by its owner.
    {
      id: 270,
      status: 'Deleted',
      mode: null,
      deletedBy: FREE_OWNER,
      kept: true,
      meta: {
        statusAtDelete: 'UnpublishedViolation',
        unpublishedReason: 'other',
        unpublishedBy: MOD,
      },
    },
    // Unpublished by a moderator, then deleted by its owner.
    {
      id: 271,
      status: 'Deleted',
      mode: null,
      deletedBy: FREE_OWNER,
      kept: true,
      meta: { statusAtDelete: 'Unpublished', unpublishedBy: MOD },
    },
    // The same, deleted before deletes recorded statusAtDelete: the takedown marks decide.
    {
      id: 272,
      status: 'Deleted',
      mode: null,
      deletedBy: FREE_OWNER,
      kept: true,
      meta: { unpublishedReason: 'other', unpublishedBy: MOD },
    },
    // A takedown reason alone, with no actor recorded, counts as a moderator's.
    {
      id: 275,
      status: 'Deleted',
      mode: null,
      deletedBy: FREE_OWNER,
      kept: true,
      meta: { unpublishedReason: 'other' },
    },
    // Controls: the owner unpublished it, or deleted it live.
    {
      id: 273,
      status: 'Deleted',
      mode: null,
      deletedBy: FREE_OWNER,
      kept: false,
      meta: { statusAtDelete: 'Unpublished', unpublishedBy: FREE_OWNER },
    },
    {
      id: 274,
      status: 'Deleted',
      mode: null,
      deletedBy: FREE_OWNER,
      kept: false,
      meta: { statusAtDelete: 'Published' },
    },
  ] as {
    id: number;
    status: string;
    mode: string | null;
    deletedBy: number | null;
    kept: boolean;
    meta?: Record<string, unknown>;
  }[];
  const sql = (v: string | number | null) =>
    v === null ? 'NULL' : typeof v === 'number' ? v : `'${v}'`;

  beforeEach(async () => {
    await db.exec(`
      DELETE FROM "Model";
      INSERT INTO "Model" (id, "userId", status, mode, "deletedBy", meta) VALUES ${CASES.map(
        (c) =>
          `(${c.id}, ${FREE_OWNER}, ${sql(c.status)}, ${sql(c.mode)}, ${sql(
            c.deletedBy
          )}, ${`'${JSON.stringify(c.meta ?? {})}'`})`
      ).join(', ')};
      INSERT INTO "ModelVersion" (id, "modelId", "createdAt", "updatedAt") VALUES ${CASES.map(
        (c) => `(${c.id * 10}, ${c.id}, now() - interval '200 days', now() - interval '200 days')`
      ).join(', ')};
    `);
    dbMock.dbRead.$queryRaw.mockResolvedValue(CASES.map(({ id }) => ({ id, userId: FREE_OWNER })));
  });

  it('keeps a taken-down model and one deleted by a moderator, and reaps owner and account deletes', async () => {
    await (removeOldDrafts as unknown as () => Promise<void>)();
    const kept = CASES.filter((c) => c.kept).map((c) => c.id);
    expect(await remainingModels()).toEqual(kept);
    expect(axiomEvents('Kept old draft models a moderator acted on')).toEqual([
      expect.objectContaining({ modelIds: kept }),
    ]);
  });
});

// Any CsamReport tied to a model keeps it, whatever the report's status and whoever it names.
describe('remove-old-drafts and models tied to a CsamReport', () => {
  const OLD = `now() - interval '2 years'`; // sent and archived this long ago
  const OLD_REPORT_OWNER = 80; // the subject of an old report
  const SECONDARY_OWNER = 84; // the secondary user of an old report
  const OTHER_SUBJECT = 81; // whom the version and image reports name; owns no model
  const POSTER = 82; // posted or made the listed images
  const cases = {
    oldReportOwner: { id: 180, userId: OLD_REPORT_OWNER },
    listedVersion: { id: 181, userId: FREE_OWNER },
    postedImage: { id: 182, userId: FREE_OWNER },
    secondaryOwner: { id: 184, userId: SECONDARY_OWNER },
    resourceVersion: { id: 185, userId: FREE_OWNER }, // a generated image report names it as a resource
    madeWith: { id: 187, userId: FREE_OWNER }, // a listed image was made with it
  };
  const UNLISTED_MODEL = 183; // control: reports list other images, versions and resources
  const tied = [...Object.values(cases), { id: UNLISTED_MODEL, userId: FREE_OWNER }];
  const keptIds = Object.values(cases).map((c) => c.id);

  beforeAll(async () => {
    const { listedVersion, postedImage, resourceVersion, madeWith } = cases;
    await db.exec(`
      INSERT INTO "Post" (id, "userId", "modelVersionId") VALUES
        (8201, ${POSTER}, ${postedImage.id}0), (8301, ${POSTER}, ${UNLISTED_MODEL}0);
      INSERT INTO "Image" (id, "userId", "postId") VALUES
        (8202, ${POSTER}, 8201), (8302, ${POSTER}, 8301), (8999, ${POSTER}, NULL),
        (8702, ${POSTER}, NULL), (8303, ${POSTER}, NULL);
      INSERT INTO "ImageResourceNew" ("imageId", "modelVersionId") VALUES
        (8702, ${madeWith.id}0), (8303, ${UNLISTED_MODEL}0);
      INSERT INTO "CsamReport" ("userId", "reportSentAt", "archivedAt", images, details) VALUES
        (${OLD_REPORT_OWNER}, ${OLD}, ${OLD}, '[]', '{}'),
        (${OTHER_SUBJECT}, ${OLD}, ${OLD}, '[]', '{"secondaryUserId": ${SECONDARY_OWNER}}'),
        (${OTHER_SUBJECT}, NULL, NULL, '[]', '{"modelVersionIds": [${listedVersion.id}0]}'),
        (${OTHER_SUBJECT}, NULL, NULL, '[]', '{"modelVersionIds": [990100026]}'),
        (${OTHER_SUBJECT}, ${OLD}, ${OLD}, '[{"id": 8202}]', '{}'),
        (${OTHER_SUBJECT}, ${OLD}, ${OLD}, '[{"id": 8999}]', '{}'),
        (${OTHER_SUBJECT}, ${OLD}, ${OLD}, '[{"id": 8702}]', '{}'),
        (${OTHER_SUBJECT}, ${OLD}, ${OLD}, '[]', '{"generatedImages": [{"resources": [
          "urn:air:sdxl:lora:civitai:1@${resourceVersion.id}0", "urn:air:sdxl:lora:civitai:1@${UNLISTED_MODEL}00"
        ]}]}');
    `);
  });

  beforeEach(async () => {
    await db.exec(`
      INSERT INTO "Model" (id, "userId") VALUES ${tied
        .map((m) => `(${m.id}, ${m.userId})`)
        .join(', ')};
      INSERT INTO "ModelVersion" (id, "modelId", "createdAt", "updatedAt") VALUES ${tied
        .map((m) => `(${m.id}0, ${m.id}, now() - interval '200 days', now() - interval '200 days')`)
        .join(', ')};
    `);
    dbMock.dbRead.$queryRaw.mockResolvedValue(tied);
  });

  it.each(Object.entries(cases))('keeps the model: %s', async (_name, { id }) => {
    await (removeOldDrafts as unknown as () => Promise<void>)();
    expect(await remainingModels()).toContain(id);
  });

  it('deletes the control, and reports the kept ones', async () => {
    await (removeOldDrafts as unknown as () => Promise<void>)();
    expect(await remainingModels()).not.toContain(UNLISTED_MODEL);
    expect(axiomEvents('Kept old draft models tied to a CsamReport')).toEqual([
      expect.objectContaining({ modelIds: [...keptIds].sort((a, b) => a - b) }),
    ]);
  });
});

// A draft whose Training Data zip is the dataset a published version of its owner's trained on.
describe("remove-old-drafts and a draft holding a published version's only dataset", () => {
  const DRAFT = 300;
  const PUBLISHED = 400;
  const RUN = 'wf-run';
  const OLD = `now() - interval '200 days'`;
  type Setup = {
    zip?: { type?: string; sizeKB?: number; dataPurged?: boolean; workflowId?: string };
    published?: {
      userId?: number;
      status?: string;
      versionStatus?: string;
      versionMeta?: Record<string, unknown>;
      modelMeta?: Record<string, unknown>;
      datasetKB?: number;
    };
  };

  async function seed({ zip = {}, published = {} }: Setup) {
    const p = {
      userId: FREE_OWNER,
      status: 'Published',
      versionStatus: 'Published',
      versionMeta: { trainingStudioWorkflowId: RUN },
      modelMeta: {},
      datasetKB: 0,
      ...published,
    };
    const z = { type: 'Training Data', sizeKB: 66_000, dataPurged: false, workflowId: RUN, ...zip };
    await db.exec(`
      DELETE FROM "Model";
      INSERT INTO "Model" (id, "userId", status, meta) VALUES
        (${DRAFT}, ${FREE_OWNER}, 'Draft', '{}'),
        (${PUBLISHED}, ${p.userId}, '${p.status}', '${JSON.stringify(p.modelMeta)}');
      INSERT INTO "ModelVersion" (id, "modelId", "createdAt", "updatedAt", status, meta) VALUES
        (${DRAFT}0, ${DRAFT}, ${OLD}, ${OLD}, 'Draft', '{}'),
        (${PUBLISHED}0, ${PUBLISHED}, ${OLD}, ${OLD}, '${p.versionStatus}',
         '${JSON.stringify(p.versionMeta)}');
      INSERT INTO "ModelFile" ("modelVersionId", "createdAt", type, "sizeKB", "dataPurged", metadata)
      VALUES
        (${DRAFT}0, ${OLD}, '${z.type}', ${z.sizeKB}, ${z.dataPurged},
         '${JSON.stringify({ trainingResults: { workflowId: z.workflowId } })}'),
        (${PUBLISHED}0, ${OLD}, 'Training Data', ${p.datasetKB}, false,
         '${JSON.stringify({ trainingResults: { workflowId: RUN } })}'),
        (${PUBLISHED}0, ${OLD}, 'Model', 50000, false, NULL);
    `);
    dbMock.dbRead.$queryRaw.mockResolvedValue([{ id: DRAFT, userId: FREE_OWNER }]);
  }
  const reap = async () => {
    await (removeOldDrafts as unknown as () => Promise<void>)();
    return (await remainingModels()).includes(DRAFT);
  };

  it('keeps the draft, and reports why', async () => {
    await seed({});
    expect(await reap()).toBe(true);
    expect(
      axiomEvents("Kept old draft models holding a published version's only training dataset")
    ).toEqual([expect.objectContaining({ modelIds: [DRAFT] })]);
    expect(axiomEvents('Kept old draft models tied to a CsamReport')).toEqual([]);
  });

  it('keeps it when the run is linked on the published model rather than its version', async () => {
    await seed({ published: { versionMeta: {}, modelMeta: { trainingStudioWorkflowId: RUN } } });
    expect(await reap()).toBe(true);
  });

  it("reads the version's own link before its model's", async () => {
    await seed({ published: { modelMeta: { trainingStudioWorkflowId: 'wf-other' } } });
    expect(await reap()).toBe(true);
  });

  it('reports a draft that is also tied to a CsamReport as report-tied', async () => {
    await seed({});
    await db.exec(`INSERT INTO "CsamReport" ("userId") VALUES (${FREE_OWNER})`);
    try {
      expect(await reap()).toBe(true);
      expect(axiomEvents('Kept old draft models tied to a CsamReport')).toEqual([
        expect.objectContaining({ modelIds: [DRAFT] }),
      ]);
      expect(
        axiomEvents("Kept old draft models holding a published version's only training dataset")
      ).toEqual([]);
    } finally {
      await db.exec(`DELETE FROM "CsamReport" WHERE "userId" = ${FREE_OWNER}`);
    }
  });

  it.each<[string, Setup]>([
    ['the matching file is not a Training Data zip', { zip: { type: 'Model' } }],
    ['the published version already has its own dataset', { published: { datasetKB: 66_000 } }],
    ['the version linked to the run is not published', { published: { versionStatus: 'Draft' } }],
    ['the model linked to the run is not published', { published: { status: 'Draft' } }],
    ['the zip records another run', { zip: { workflowId: 'wf-other' } }],
    ['the zip was purged', { zip: { dataPurged: true } }],
    ['the zip is empty', { zip: { sizeKB: 0 } }],
    ['another user published the run', { published: { userId: 77 } }],
  ])('reaps the draft when %s', async (_name, setup) => {
    await seed(setup);
    expect(await reap()).toBe(false);
  });
});

describe('remove-old-drafts and weights-locked versions', () => {
  const LOCKED = 290; // one of its versions is weights-locked
  const UNLOCKED = 291; // control: the same draft, nothing locked

  beforeEach(async () => {
    await db.exec(`
      DELETE FROM "Model";
      INSERT INTO "Model" (id, "userId") VALUES (${LOCKED}, ${FREE_OWNER}), (${UNLOCKED}, ${FREE_OWNER});
      INSERT INTO "ModelVersion" (id, "modelId", "createdAt", "updatedAt", flags) VALUES
        (${LOCKED}0, ${LOCKED}, now() - interval '200 days', now() - interval '200 days', 0),
        (${LOCKED}1, ${LOCKED}, now() - interval '200 days', now() - interval '200 days', ${ModelVersionFlag.WeightsLocked}),
        (${UNLOCKED}0, ${UNLOCKED}, now() - interval '200 days', now() - interval '200 days', 0);
    `);
    dbMock.dbRead.$queryRaw.mockResolvedValue([
      { id: LOCKED, userId: FREE_OWNER },
      { id: UNLOCKED, userId: FREE_OWNER },
    ]);
  });

  it('keeps a draft with a locked version and its files, and reaps the unlocked one', async () => {
    await (removeOldDrafts as unknown as () => Promise<void>)();
    expect(await remainingModels()).toEqual([LOCKED]);
    expect(mockDeregisterBatch).toHaveBeenCalledWith([UNLOCKED * 10]);
    expect(axiomEvents('Kept old draft models with a weights-locked version')).toEqual([
      expect.objectContaining({ modelIds: [LOCKED] }),
    ]);
    expect(axiomEvents('Kept old draft models tied to a CsamReport')).toEqual([]);
  });
});
