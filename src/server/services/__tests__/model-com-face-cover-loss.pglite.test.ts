import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { NsfwLevel } from '~/server/common/enums';
import { findModelsWithLostComCover } from '~/server/services/model-com-face-recheck.service';
import { isComSafeLevel } from '~/shared/utils/model-sfw-face';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { PG, PG13, R, X } = NsfwLevel;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

// model id -> its .com cover and listing; cover image id = model id + 100.
const MODELS: Record<string, { id: number; cover: number | null; sfwName?: null; deleted?: true }> =
  {
    'cover re-rated to R': { id: 1, cover: R },
    'cover re-rated to X': { id: 2, cover: X },
    'cover deleted': { id: 3, cover: null },
    'cover unrated': { id: 4, cover: 0 },
    'cover still PG13': { id: 5, cover: PG13 },
    'cover still PG': { id: 6, cover: PG },
    'no .com title': { id: 7, cover: R, sfwName: null },
    'model Deleted': { id: 8, cover: R, deleted: true },
  };
/** A model whose unsafe cover is not among the images the job handed over. */
const UNTOUCHED = { id: 9, cover: R };

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "ModelStatus" AS ENUM ('Draft', 'Published', 'Deleted');
    CREATE TABLE "Image" (id INTEGER PRIMARY KEY, "nsfwLevel" INTEGER NOT NULL);
    CREATE TABLE "Model" (
      id INTEGER PRIMARY KEY,
      "sfwCoverImageId" INTEGER,
      "sfwName" TEXT,
      status "ModelStatus" NOT NULL
    );
  `);
  for (const m of [...Object.values(MODELS), UNTOUCHED]) {
    const imageId = m.id + 100;
    if (m.cover != null)
      await h.pg.query(`INSERT INTO "Image" VALUES ($1, $2)`, [imageId, m.cover]);
    await h.pg.query(`INSERT INTO "Model" VALUES ($1, $2, $3, $4)`, [
      m.id,
      imageId,
      'sfwName' in m ? m.sfwName : 'A safe title',
      'deleted' in m && m.deleted ? 'Deleted' : 'Published',
    ]);
  }
});

afterAll(async () => {
  await h?.stop();
});

// Policy pinned here (civitai/civitai#12457): a .com cover counts as lost when it is deleted, unrated
// (nsfwLevel 0), or above sfwBrowsingLevelsFlag. Change this test if .com's level changes.
describe('which models a .com cover delete or re-rate sends to a text rescan', () => {
  const jobImageIds = Object.values(MODELS).map((m) => m.id + 100);

  it('returns exactly the live models whose cover is gone, unrated or above PG13', async () => {
    const ids = await findModelsWithLostComCover(h.prisma, jobImageIds);
    const byName = Object.fromEntries(
      Object.entries(MODELS).map(([name, m]) => [name, ids.includes(m.id)])
    );
    expect(byName).toEqual({
      'cover re-rated to R': true,
      'cover re-rated to X': true,
      'cover deleted': true,
      'cover unrated': true,
      'cover still PG13': false,
      'cover still PG': false,
      'no .com title': false,
      'model Deleted': false,
    });
    expect(ids).not.toContain(UNTOUCHED.id);
  });

  it('agrees with isComSafeLevel on every rated cover of a live, titled model', async () => {
    const ids = await findModelsWithLostComCover(h.prisma, jobImageIds);
    for (const m of Object.values(MODELS)) {
      if (m.cover == null || m.sfwName === null || m.deleted) continue;
      expect(ids.includes(m.id), `cover level ${m.cover}`).toBe(!isComSafeLevel(m.cover));
    }
  });
});
