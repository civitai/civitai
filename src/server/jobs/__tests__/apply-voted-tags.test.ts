import { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import type * as Job from '~/server/jobs/job';
import type * as TagsOnImageNew from '~/server/services/tagsOnImageNew.service';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

vi.setConfig({ hookTimeout: 60_000 });

const { mockUpsert } = vi.hoisted(() => ({ mockUpsert: vi.fn() }));
const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));

// The withheld rule runs for real on PGlite.
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.db);
  return { kyselyRead: db, kyselyWrite: db };
});

vi.mock('~/server/jobs/job', async (importOriginal) => ({
  ...(await importOriginal<typeof Job>()),
  createJob: (name: string, cron: string, fn: (e: unknown) => Promise<unknown>) => ({
    name,
    cron,
    run: () => fn(undefined),
  }),
  getJobDate: vi.fn().mockResolvedValue([new Date(0), vi.fn()]),
}));
vi.mock('~/server/services/tagsOnImageNew.service', async (importOriginal) => ({
  ...(await importOriginal<typeof TagsOnImageNew>()),
  insertTagsOnImageNew: vi.fn(),
  upsertTagsOnImageNew: mockUpsert,
  deleteTagsOnImageNew: vi.fn(),
}));

import { applyVotedTags } from '~/server/jobs/apply-voted-tags';
import { deleteTagsOnImageNew } from '~/server/services/tagsOnImageNew.service';
import { dbMock } from '~/__tests__/mocks/db.mock';

const WITHHELD = 101;
const CLEAN = 103;

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(CSAM_LINK_TABLES_SQL);
  await holder.db.exec(`
    CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, url text NOT NULL, type "MediaType" NOT NULL DEFAULT 'image',
      ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned', "needsReview" text,
      "blockedFor" text, "userId" int NOT NULL, "pHash" bigint, "postId" int
    );
    ${WITHHELD_TABLES_SQL}
    INSERT INTO "Image" (id, url, "needsReview", "userId") VALUES (${WITHHELD}, 'key-a', 'csam', 7);
    INSERT INTO "Image" (id, url, "userId") VALUES (${CLEAN}, 'key-c', 7);
  `);
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('applyVotedTags — moderator upvote on a disabled tag', () => {
  it('re-enables the disabled tag, not the newly applied ones', async () => {
    const queries = vi.mocked(dbMock.dbWrite.$queryRaw);
    queries
      .mockResolvedValueOnce([{ imageId: 1, tagId: 11 }] as never) // newly over threshold
      .mockResolvedValueOnce([{ imageId: 2, tagId: 22 }] as never); // disabled, mod-upvoted

    await applyVotedTags.run({} as never);

    expect(mockUpsert).toHaveBeenCalledWith([{ imageId: 2, tagId: 22, disabled: false }]);
    expect(mockUpsert).not.toHaveBeenCalledWith([{ imageId: 1, tagId: 11, disabled: false }]);
  });
});

describe('applyVotedTags — a heavy downvote on a moderation tag', () => {
  it('disables it on a clean image, and sends it to review on a withheld one', async () => {
    vi.mocked(dbMock.dbWrite.$queryRaw)
      .mockResolvedValueOnce([] as never) // upvotes: newly over threshold
      .mockResolvedValueOnce([] as never) // upvotes: disabled, mod-upvoted
      .mockResolvedValueOnce([] as never) // upvotes: mark applied
      .mockResolvedValueOnce([] as never) // downvotes: to delete
      .mockResolvedValueOnce([
        { imageId: WITHHELD, tagId: 9 },
        { imageId: CLEAN, tagId: 9 },
      ] as never) // downvotes: to disable
      .mockResolvedValueOnce([{ imageId: WITHHELD, tagId: 9 }] as never); // downvotes: to review

    await applyVotedTags.run({} as never);

    const written = mockUpsert.mock.calls.flatMap(([rows]) => rows);
    expect(written).toContainEqual({
      imageId: CLEAN,
      tagId: 9,
      disabled: true,
      needsReview: false,
    });
    expect(written).toContainEqual({ imageId: WITHHELD, tagId: 9, needsReview: true });
    expect(written.filter((r) => r.imageId === WITHHELD)).toEqual([
      { imageId: WITHHELD, tagId: 9, needsReview: true },
    ]);
    // The fence re-checks inside the upsert; withheld-tag-write-fence.pglite.test.ts runs it.
    expect(mockUpsert.mock.calls.filter(([rows]) => rows.length).map(([, opts]) => opts)).toEqual([
      { withheld: { csamReview: false, then: 'review' } },
    ]);
    // Only the disabled tag's upvotes are marked applied.
    const applied = JSON.stringify(vi.mocked(dbMock.dbWrite.$executeRaw).mock.calls);
    expect(applied).toContain(`"imageId\\":${CLEAN}`);
    expect(applied).not.toContain(`"imageId\\":${WITHHELD}`);
  });
});

describe('applyVotedTags — a downvoted rated tag', () => {
  it('deletes it from a clean image, and leaves it on a withheld one', async () => {
    vi.mocked(dbMock.dbWrite.$queryRaw)
      .mockResolvedValueOnce([] as never) // upvotes: newly over threshold
      .mockResolvedValueOnce([] as never) // upvotes: disabled, mod-upvoted
      .mockResolvedValueOnce([] as never) // upvotes: mark applied
      .mockResolvedValueOnce([
        { imageId: WITHHELD, tagId: 8 },
        { imageId: CLEAN, tagId: 8 },
      ] as never) // downvotes: to delete
      .mockResolvedValueOnce([] as never) // downvotes: to disable
      .mockResolvedValueOnce([] as never); // downvotes: to review

    await applyVotedTags.run({} as never);

    // The fence re-checks inside the DELETE; withheld-tag-write-fence.pglite.test.ts runs it.
    expect(vi.mocked(deleteTagsOnImageNew)).toHaveBeenCalledWith(
      [{ imageId: CLEAN, tagId: 8 }],
      undefined, // no transaction
      { withheld: { csamReview: false } }
    );
    const applied = JSON.stringify(vi.mocked(dbMock.dbWrite.$executeRaw).mock.calls);
    expect(applied).toContain(`"imageId\\":${CLEAN}`);
    expect(applied).not.toContain(`"imageId\\":${WITHHELD}`);
  });
});
