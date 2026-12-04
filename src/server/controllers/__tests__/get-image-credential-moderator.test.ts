import { Prisma } from '@prisma/client';
import type * as CivitaiAuth from '@civitai/auth';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';

// The auth hub, a process boundary: no member tier for anyone.
vi.mock('@civitai/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof CivitaiAuth>()),
  createSessionClient: () => ({ getSessionUserById: async () => null }),
}));

const { getImageHandler } = await import('~/server/controllers/image.controller');

type HandlerCtx = Parameters<typeof getImageHandler>[0]['ctx'];
const UPLOADER = 7;
const STAFF = 5;

/**
 * image.get takes its moderator view from the credential (`actsAsModerator`), never from
 * `ctx.user.isModerator`: a moderator user on a credential that grants no moderator view gets a
 * plain user's image.
 */
async function get({ subject, isModerator = true }: { subject?: unknown; isModerator?: boolean }) {
  const ctx = {
    user: { id: STAFF, isModerator },
    subject,
    features: { canViewNsfw: true },
    req: { headers: { host: 'example.test' } },
    cache: null,
  } as unknown as HandlerCtx;
  return getImageHandler({ input: { id: 1 }, ctx }).catch((error: Error) => error);
}

const IMAGE_ROW = {
  id: 1,
  name: null,
  url: 'media-key',
  height: 1,
  width: 1,
  index: 0,
  hash: null,
  hideMeta: false,
  createdAt: new Date(0),
  mimeType: 'image/jpeg',
  scannedAt: new Date(0),
  needsReview: null,
  postId: null,
  ingestion: 'Scanned',
  blockedFor: null,
  type: 'image',
  metadata: null,
  nsfwLevel: 1,
  reviewId: null,
  dealId: null,
  sellerId: null,
  minor: false,
  poi: false,
  acceptableMinor: false,
  restricted: false,
  hasMeta: false,
  hasPositivePrompt: false,
  onSite: false,
  remixOfId: null,
  userId: UPLOADER,
  username: 'uploader',
  userImage: null,
  deletedAt: null,
  profilePictureId: null,
  availability: 'Public',
  publishedAt: new Date(0),
  reactions: null,
};

/** The image read getImage sent, with `?` for each bound value. */
function imageQueryText() {
  const call = dbMock.dbRead.$queryRaw.mock.calls.find(([strings]) =>
    (strings as unknown as string[]).join('?').includes('FROM "Image" i')
  ) as unknown as [TemplateStringsArray, ...unknown[]];
  return Prisma.sql(call[0], ...call.slice(1)).sql;
}

/** The image read for this viewer, cut short at the database (no row). */
async function queryFor(viewer: { subject?: unknown; isModerator?: boolean }) {
  dbMock.dbRead.$queryRaw.mockReset();
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
  await get(viewer);
  return imageQueryText();
}

/** One of the gates `imageVisibilityConditions` skips for a moderator view. */
const PRIVATE_POST_GATE = `p."availability" != 'Private'`;

const uploaderBlocksStaff = (blocked: boolean) =>
  dbMock.dbWrite.$queryRaw.mockResolvedValue(
    (blocked ? [{ id: UPLOADER, username: 'uploader' }] : []) as never
  );

beforeEach(() => {
  // The image's stats read waits out this budget on an empty cache; nothing here reads stats.
  setEnv({ CLICKHOUSE_IMAGE_METRICS_TIMEOUT_MS: 1 });
  dbMock.dbRead.$queryRaw.mockReset();
  dbMock.dbRead.$queryRaw.mockImplementation((async (strings: TemplateStringsArray) =>
    strings.join('?').includes('FROM "Image" i') ? [IMAGE_ROW] : []) as never);
  uploaderBlocksStaff(false);
});

describe('getImageHandler reads moderator rights from the credential', () => {
  it("🔴 keeps a plain user's gates on a scoped key", async () => {
    expect(await queryFor({ subject: { type: 'oauth' } })).toContain(PRIVATE_POST_GATE);
  });

  it('skips them for a moderator on a session (control)', async () => {
    expect(await queryFor({})).not.toContain(PRIVATE_POST_GATE);
  });

  it("🔴 applies the uploader's block to a moderator on a scoped key", async () => {
    uploaderBlocksStaff(true);
    expect(await get({ subject: { type: 'oauth' } })).toBeInstanceOf(Error);
  });

  it('serves the image on a scoped key when no block stands (control)', async () => {
    expect(await get({ subject: { type: 'oauth' } })).toMatchObject({
      id: 1,
      user: { id: UPLOADER },
    });
  });

  it('skips it for a moderator on a session (control)', async () => {
    uploaderBlocksStaff(true);
    expect(await get({})).toMatchObject({ id: 1, user: { id: UPLOADER } });
  });
});
