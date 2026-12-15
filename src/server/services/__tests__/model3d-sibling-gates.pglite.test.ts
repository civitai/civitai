import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { ReportEntity } from '~/shared/utils/report-helpers';

/**
 * The paths keyed by a 3D model's id (or a review of one) refuse a stranger a model they cannot reach
 * by id exactly as they refuse an id that does not exist (civitai/civitai#12458, following #12448).
 * Ids are invented.
 */

const { createModel3DReviewReport } = await import('~/server/services/model3d-report.service');
const { createReport } = await import('~/server/services/report.service');
const { trackModel3DDownload } = await import('~/server/services/model3d.service');
const { commentSurfaces } = await import('~/server/services/commentv3/surfaces');
const { createPost } = await import('~/server/services/post.service');

const OWNER = 7;
const BANNED = 8;
const STRANGER = 99;
const MISSING = 404;

const PUBLISHED = 1;

// [id, label, owner, status, deleted, nsfwLevel, tosViolation, availability, poi]
const HIDDEN: [number, string, number, string, boolean, number, boolean, string, boolean?][] = [
  [2, 'a draft', OWNER, 'Draft', false, 1, false, 'Public'],
  [3, 'a deleted model', OWNER, 'Published', true, 1, false, 'Public'],
  [4, 'a Blocked-level model', OWNER, 'Published', false, 32, false, 'Public'],
  [5, 'a ToS-removed model', OWNER, 'Published', false, 1, true, 'Public'],
  [6, 'a private model', OWNER, 'Published', false, 1, false, 'Private'],
  [7, "a banned owner's model", BANNED, 'Published', false, 1, false, 'Public'],
  [8, 'a POI model', OWNER, 'Published', false, 1, false, 'Public', true],
];
const ROWS = [
  [
    PUBLISHED,
    'published',
    OWNER,
    'Published',
    false,
    1,
    false,
    'Public',
  ] as (typeof HIDDEN)[number],
  ...HIDDEN,
];
/** Each model's one review has the model's id plus this. */
const REVIEW = 100;

let db: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  db = await startPglitePrisma(`
    CREATE TYPE "Model3DStatus" AS ENUM ('Draft', 'Published', 'Unpublished', 'Deleted');
    CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');
    CREATE TABLE "User" (id INTEGER PRIMARY KEY, "bannedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3));
    CREATE TABLE "Model3D" (
      id INTEGER PRIMARY KEY, "userId" INTEGER NOT NULL REFERENCES "User"(id),
      status "Model3DStatus" NOT NULL, "deletedAt" TIMESTAMP(3), "nsfwLevel" INTEGER NOT NULL,
      "tosViolation" BOOLEAN NOT NULL, poi BOOLEAN NOT NULL DEFAULT false,
      availability "Availability" NOT NULL
    );
    CREATE TABLE "Model3DReview" (
      id INTEGER PRIMARY KEY, "model3dId" INTEGER NOT NULL REFERENCES "Model3D"(id),
      "userId" INTEGER NOT NULL REFERENCES "User"(id)
    );
    INSERT INTO "User" (id, "bannedAt", "deletedAt") VALUES
      (${OWNER}, NULL, NULL), (${BANNED}, now(), NULL), (${STRANGER}, NULL, NULL);
  `);
  for (const [id, , owner, status, deleted, level, tos, availability, poi = false] of ROWS) {
    await db.pg.query(
      `INSERT INTO "Model3D" (id, "userId", status, "deletedAt", "nsfwLevel", "tosViolation", availability, poi)
       VALUES ($1, $2, $3, ${deleted ? 'now()' : 'NULL'}, $4, $5, $6, $7)`,
      [id, owner, status, level, tos, availability, poi]
    );
    await db.pg.query(
      `INSERT INTO "Model3DReview" (id, "model3dId", "userId") VALUES ($1, $2, $3)`,
      [REVIEW + id, id, owner]
    );
  }
});
afterAll(() => db.stop());

beforeEach(() => {
  for (const client of [dbMock.dbRead, dbMock.dbWrite]) {
    client.model3D.findUnique.mockImplementation(((args: never) =>
      db.prisma.model3D.findUnique(args)) as never);
    client.model3D.findFirst.mockImplementation(((args: never) =>
      db.prisma.model3D.findFirst(args)) as never);
    client.model3DReview.findUnique.mockImplementation(((args: never) =>
      db.prisma.model3DReview.findUnique(args)) as never);
  }
  dbMock.dbWrite.report.create.mockReset();
});

const stranger = { id: STRANGER, isModerator: false };

const reviewReport = (id: number, user: { id: number; isModerator: boolean } = stranger) =>
  createModel3DReviewReport({
    input: { id, reason: 'TOSViolation', details: {} } as never,
    user: user as never,
  });
const genericReviewReport = (id: number) =>
  createReport({
    userId: STRANGER,
    isModerator: false,
    id,
    type: ReportEntity.Model3DReview,
    reason: 'TOSViolation',
    details: {},
  } as never);
const track = { file: vi.fn() };
const download = (id: number, user: { id: number; isModerator: boolean } | undefined = stranger) =>
  trackModel3DDownload({ id, userId: user?.id, isModerator: user?.isModerator, track });
const commentRead = (id: number) =>
  commentSurfaces.model3d.assertVisible!(id, { user: stranger } as never);
const post = (model3dId: number) =>
  createPost({ userId: STRANGER, isModerator: false, model3dId } as never);

const refusal = async (call: Promise<unknown>, id: number) => {
  const error = await call.then(
    () => undefined,
    (e: { code?: string; message?: string }) => e
  );
  return (
    error && { code: error.code, message: error.message?.replace(new RegExp(`\\b${id}$`), '<id>') }
  );
};

describe.each([
  ['review report create', (id: number) => reviewReport(REVIEW + id), REVIEW + MISSING],
  [
    'generic review report create',
    (id: number) => genericReviewReport(REVIEW + id),
    REVIEW + MISSING,
  ],
  ['download tracking', download, MISSING],
  ['comment section read', commentRead, MISSING],
  ['post create', post, MISSING],
] as const)('%s on a 3D model a stranger cannot reach', (_, call, missingId) => {
  it.each(HIDDEN.map(([id, label]) => [label, id] as const))(
    'answers %s as a missing id',
    async (__, id) => {
      const missing = await refusal(call(MISSING), missingId);
      expect(missing?.code).toBe('NOT_FOUND');
      const ownId = missingId === MISSING ? id : REVIEW + id;
      expect(await refusal(call(id), ownId)).toEqual(missing);
    }
  );
});

describe('the same paths on a 3D model the caller can reach', () => {
  it('files a review report for a stranger on a published model', async () => {
    await reviewReport(REVIEW + PUBLISHED);
    expect(dbMock.dbWrite.report.create).toHaveBeenCalledTimes(1);
  });

  it('files a review report for a moderator on a draft', async () => {
    await reviewReport(REVIEW + 2, { id: STRANGER, isModerator: true });
    expect(dbMock.dbWrite.report.create).toHaveBeenCalledTimes(1);
  });

  it('counts a download of a published model, and the owner of their own draft', async () => {
    track.file.mockClear();
    await download(PUBLISHED, undefined);
    await download(2, { id: OWNER, isModerator: false });
    expect(track.file.mock.calls.map(([e]) => e.entityId)).toEqual([PUBLISHED, 2]);
  });

  it('opens the comment section of a published model', async () => {
    await expect(commentRead(PUBLISHED)).resolves.toBeUndefined();
  });

  // Past the 3D check the generic report and post create write through mocks this file does not
  // set up, so these assert only that the published model is not refused as missing.
  it.each([
    [
      'generic review report create',
      () => genericReviewReport(REVIEW + PUBLISHED),
      REVIEW + PUBLISHED,
      () => genericReviewReport(REVIEW + MISSING),
      REVIEW + MISSING,
    ],
    ['post create', () => post(PUBLISHED), PUBLISHED, () => post(MISSING), MISSING],
  ] as const)(
    '%s does not answer a published model as missing',
    async (_, ok, okId, gone, goneId) => {
      expect(await refusal(ok(), okId)).not.toEqual(await refusal(gone(), goneId));
    }
  );
});
