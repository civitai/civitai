import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { NsfwLevel } from '~/server/common/enums';
import { strangerCoverPicker } from '~/server/services/collection-cover-visibility';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { PG, R, Blocked } = NsfwLevel;

type Row = {
  ingestion: 'Scanned' | 'Pending';
  nsfwLevel: number;
  needsReview: string | null;
  blockedFor: string | null;
  tosViolation: boolean;
  modelRestricted: boolean;
  minor: boolean;
};
const CLEAN: Row = {
  ingestion: 'Scanned',
  nsfwLevel: PG,
  needsReview: null,
  blockedFor: null,
  tosViolation: false,
  modelRestricted: false,
  minor: false,
};
// One clean row per shape, then one row per clause that fails exactly that clause.
const ROWS: Record<string, Partial<Row> & { id: number }> = {
  clean: { id: 1 },
  'clean at R': { id: 2, nsfwLevel: R },
  'not yet scanned': { id: 10, ingestion: 'Pending' },
  unrated: { id: 11, nsfwLevel: 0 },
  'held for review': { id: 12, needsReview: 'tag' },
  'a block reason': { id: 13, blockedFor: 'reason' },
  'a ToS violation': { id: 14, tosViolation: true },
  'rated Blocked': { id: 15, nsfwLevel: Blocked },
  'mature on a restricted model': { id: 16, nsfwLevel: R, modelRestricted: true },
  'minor-flagged at R': { id: 17, minor: true, nsfwLevel: R },
};
const SHOWN = ['clean', 'clean at R'];

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "userId" int NOT NULL DEFAULT 1, "nsfwLevel" int NOT NULL,
      ingestion "ImageIngestionStatus" NOT NULL, "needsReview" text, "blockedFor" text,
      "tosViolation" boolean NOT NULL, "modelRestricted" boolean NOT NULL, minor boolean NOT NULL
    );
  `);
  for (const shape of Object.values(ROWS)) {
    const r = { ...CLEAN, ...shape };
    await h.prisma.$executeRaw`INSERT INTO "Image"
      (id, "nsfwLevel", ingestion, "needsReview", "blockedFor", "tosViolation", "modelRestricted", minor)
      VALUES (${r.id}, ${r.nsfwLevel}, ${r.ingestion}::"ImageIngestionStatus", ${r.needsReview},
        ${r.blockedFor}, ${r.tosViolation}, ${r.modelRestricted}, ${r.minor})`;
  }
}, 60_000);

afterAll(async () => {
  await h?.stop();
});

const cover = (id: number) => ({
  id,
  userId: 1,
  needsReview: null,
  blockedFor: null,
  metadata: { width: 1, ruleId: 'rule-1' },
});

describe('strangerCoverPicker', () => {
  it('keeps only the covers that pass the shared servable rule', async () => {
    const covers = Object.values(ROWS).map(({ id }) => cover(id));
    const pick = await strangerCoverPicker([...covers, null, undefined], h.prisma);

    const shown = Object.entries(ROWS)
      .filter(([, { id }]) => pick(cover(id)) !== null)
      .map(([name]) => name);
    expect(shown).toEqual(SHOWN);
  });

  it('strips a kept cover as a non-moderator is sent it', async () => {
    const pick = await strangerCoverPicker([cover(1)], h.prisma);
    expect(pick(cover(1))).toEqual({ ...cover(1), metadata: { width: 1 } });
  });

  it('withholds a cover it was not asked about', async () => {
    const pick = await strangerCoverPicker([cover(2)], h.prisma);
    expect(pick(cover(1))).toBeNull();
  });
});
