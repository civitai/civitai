import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks';

const { setCrucibleStartingImages } = await import(
  '~/server/services/crucible-starting-images.service'
);
const { getCrucibleStartingImagesForViewer } = await import('~/server/services/crucible.service');

const OWNER = 5;
const MOD = 9;
const hour = 60 * 60 * 1000;

const crucible = (
  state: 'pending' | 'running' | 'ended',
  startingImageMode: string | null = null
) => {
  const now = Date.now();
  return {
    userId: OWNER,
    status: state === 'pending' ? 'Pending' : 'Active',
    startAt: new Date(state === 'pending' ? now + hour : now - 2 * hour),
    endAt: new Date(state === 'ended' ? now - hour : now + 2 * hour),
    nsfwLevel: 1,
    contentType: 'image',
    startingImageMode,
  };
};

const picked = (...ids: number[]) => ids.map((id) => ({ id, url: `u-${id}`, width: 1, height: 1 }));

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbWrite.$transaction.mockResolvedValue([]);
  dbMock.dbWrite.crucible.findMany.mockResolvedValue([]);
  dbMock.dbWrite.imageConnection.findMany.mockResolvedValue([]);
});

const set = (input: { images: ReturnType<typeof picked>; mode?: string }, userId = OWNER) =>
  setCrucibleStartingImages({
    id: 7,
    mode: 'flag',
    ...input,
    userId,
    isModerator: userId === MOD,
  } as Parameters<typeof setCrucibleStartingImages>[0]);

// Pins who may set starting images, and when, as set in civitai/civitai#11056.
describe('setCrucibleStartingImages', () => {
  it("refuses anyone else's crucible", async () => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue(crucible('pending'));
    await expect(set({ images: [] }, 77)).rejects.toThrow('your own crucible');
  });

  it('refuses the creator once it has started', async () => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue(crucible('running'));
    await expect(set({ images: [] })).rejects.toThrow('once it has started');
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('refuses everyone once it has ended', async () => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue(crucible('ended', 'flag'));
    await expect(set({ images: [] }, MOD)).rejects.toThrow('has ended');
  });

  it('never lets a running crucible start removing entries', async () => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue(crucible('running', 'flag'));
    await expect(set({ images: picked(1), mode: 'enforce' }, MOD)).rejects.toThrow(
      'not start removing'
    );
  });

  it("keeps a running enforce crucible's images, so entries judged stay judged", async () => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue(crucible('running', 'enforce'));
    dbMock.dbWrite.imageConnection.findMany.mockResolvedValue([
      { entityId: 7, image: { id: 1 } },
      { entityId: 7, image: { id: 2 } },
    ]);
    await expect(set({ images: picked(1, 3) }, MOD)).rejects.toThrow("can't change while it runs");
    await expect(set({ images: [] }, MOD)).rejects.toThrow("can't change while it runs");
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  // Enforce is moderator-only until the judge has a track record (civitai/civitai#11649).
  it('only lets a moderator switch a crucible to removing entries', async () => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue(crucible('pending', 'flag'));
    await expect(set({ images: picked(1), mode: 'enforce' })).rejects.toThrow('Only moderators');
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('turns the check off when the images are cleared', async () => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue(crucible('pending', 'enforce'));
    await expect(set({ images: [], mode: 'enforce' })).resolves.toEqual({
      imageIds: [],
      mode: null,
    });
    expect(dbMock.dbWrite.crucible.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { startingImageMode: null } })
    );
  });
});

describe('setCrucibleStartingImages, choosing the images', () => {
  const OTHER = 77;
  /** Image rows as the database holds them: who uploaded each, and how it is rated. */
  const stored = (rows: Record<number, Record<string, unknown>>) => {
    const row = (id: number) => ({
      id,
      userId: OWNER,
      url: `u-${id}`,
      type: 'image',
      width: 1,
      height: 1,
      nsfwLevel: 1,
      ingestion: 'Scanned',
      needsReview: null,
      tosViolation: false,
      minor: false,
      poi: false,
      acceptableMinor: false,
      blockedFor: null,
      modelRestricted: false,
      ...rows[id],
    });
    dbMock.dbRead.image.findUnique.mockImplementation((async ({
      where,
    }: {
      where: { id: number };
    }) => (rows[where.id] ? row(where.id) : null)) as never);
    dbMock.dbWrite.image.findUnique.mockImplementation((async ({
      where,
    }: {
      where: { id: number };
    }) => (rows[where.id] ? row(where.id) : null)) as never);
    dbMock.dbWrite.image.findMany.mockImplementation((async ({
      where,
    }: {
      where: { id: { in: number[] } };
    }) => where.id.in.filter((id) => rows[id]).map(row)) as never);
  };
  const saved = () =>
    dbMock.dbWrite.imageConnection.createMany.mock.calls
      .at(-1)?.[0]
      .data.map((c: { imageId: number }) => c.imageId);

  beforeEach(() => {
    dbMock.dbWrite.$queryRaw.mockResolvedValue([]);
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue(crucible('pending'));
  });

  it("saves the creator's own images, once each, and an upload still being scanned", async () => {
    stored({ 1: {}, 2: { ingestion: 'Pending', nsfwLevel: 0 } });
    await expect(set({ images: picked(1, 2, 1) })).resolves.toEqual({
      imageIds: [1, 2],
      mode: 'flag',
    });
    expect(saved()).toEqual([1, 2]);
  });

  it("refuses a creator another user's image, and lets a moderator pick it", async () => {
    stored({ 1: { userId: OTHER } });
    await expect(set({ images: picked(1) })).rejects.toThrow('your own images');
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();

    await expect(set({ images: picked(1) }, MOD)).resolves.toMatchObject({ imageIds: [1] });
  });

  it.each([
    ["rated outside the crucible's levels", { nsfwLevel: 4 }, 'outside this crucible'],
    ['that is a video', { type: 'video' }, 'not videos'],
    ['that the remix engines refuse', { minor: true }, 'may depict a minor'],
  ])('refuses an image %s', async (_, overrides, message) => {
    stored({ 1: {}, 2: overrides });
    await expect(set({ images: picked(1, 2) })).rejects.toThrow(message);
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('refuses starting images on a video crucible', async () => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue({
      ...crucible('pending'),
      contentType: 'video',
    });
    stored({ 1: {} });
    await expect(set({ images: picked(1) })).rejects.toThrow('image crucibles only');
    expect(dbMock.dbWrite.$transaction).not.toHaveBeenCalled();
  });

  it("lets the creator keep a moderator's enforce while it is pending", async () => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue(crucible('pending', 'enforce'));
    stored({ 1: {} });
    await expect(set({ images: picked(1), mode: 'enforce' })).resolves.toEqual({
      imageIds: [1],
      mode: 'enforce',
    });
  });

  it('lets a moderator resave a running enforce crucible with the same images', async () => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue(crucible('running', 'enforce'));
    dbMock.dbWrite.imageConnection.findMany.mockResolvedValue([
      { entityId: 7, image: { id: 1 } },
      { entityId: 7, image: { id: 2 } },
    ]);
    stored({ 1: {}, 2: {} });
    await expect(set({ images: picked(2, 1, 2), mode: 'enforce' }, MOD)).rejects.toThrow(
      'not start removing'
    );
    await expect(set({ images: picked(2, 1, 2), mode: 'flag' }, MOD)).resolves.toMatchObject({
      imageIds: [2, 1],
    });
  });
});

describe('setCrucibleStartingImages, racing the start', () => {
  /** The crucible as it is by the time the write lands; the update applies its where to it. */
  const landsOn = (current: ReturnType<typeof crucible>) =>
    dbMock.dbWrite.crucible.update.mockImplementation((async ({
      where,
    }: {
      where: {
        startingImageMode?: string | null;
        status?: string;
        OR?: { startAt: null | { gt: Date } }[];
      };
    }) => {
      const matches =
        (!('startingImageMode' in where) ||
          where.startingImageMode === current.startingImageMode) &&
        (!where.status || where.status === current.status) &&
        (!where.OR ||
          where.OR.some(({ startAt }) =>
            startAt === null ? current.startAt === null : current.startAt > startAt.gt
          ));
      if (!matches)
        throw new Prisma.PrismaClientKnownRequestError('No record found', {
          code: 'P2025',
          clientVersion: 'test',
        });
      return { id: 7 };
    }) as never);
  const own = { 1: { userId: OWNER } };

  beforeEach(() => {
    dbMock.dbWrite.$queryRaw.mockResolvedValue([]);
    dbMock.dbRead.image.findUnique.mockImplementation((async ({
      where,
    }: {
      where: { id: number };
    }) => (own[where.id as 1] ? { userId: OWNER } : null)) as never);
    dbMock.dbWrite.image.findUnique.mockResolvedValue({ nsfwLevel: 1, modelRestricted: false });
    dbMock.dbWrite.image.findMany.mockResolvedValue([
      {
        id: 1,
        userId: OWNER,
        url: 'u-1',
        type: 'image',
        width: 1,
        height: 1,
        nsfwLevel: 1,
        ingestion: 'Scanned',
        needsReview: null,
        tosViolation: false,
        minor: false,
        poi: false,
        acceptableMinor: false,
        blockedFor: null,
        modelRestricted: false,
      },
    ]);
    // The real batch transaction runs its queries; one that throws rolls the rest back.
    dbMock.dbWrite.$transaction.mockImplementation((async (queries: Promise<unknown>[]) =>
      Promise.all(queries)) as never);
  });

  it("refuses a creator's save that lands after the crucible started", async () => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue(crucible('pending'));
    landsOn({ ...crucible('running'), status: 'Pending' });
    await expect(set({ images: picked(1) })).rejects.toThrow('changed while saving');

    landsOn(crucible('pending'));
    await expect(set({ images: picked(1) })).resolves.toMatchObject({ imageIds: [1] });
  });

  it("refuses a moderator's save when the check was switched to enforce meanwhile", async () => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue(crucible('running', 'flag'));
    landsOn(crucible('running', 'enforce'));
    await expect(set({ images: picked(1) }, MOD)).rejects.toThrow('changed while saving');
  });
});

// Pins which starting images a viewer is sent, as set in civitai/civitai#11056.
describe('getCrucibleStartingImagesForViewer', () => {
  const image = (id: number, nsfwLevel: number, extra: Record<string, unknown> = {}) => ({
    id,
    url: `u-${id}`,
    type: 'image',
    width: 1,
    height: 1,
    nsfwLevel,
    ingestion: 'Scanned',
    needsReview: null,
    tosViolation: false,
    minor: false,
    poi: false,
    acceptableMinor: false,
    blockedFor: null,
    modelRestricted: false,
    ...extra,
  });

  const visible = {
    userId: OWNER,
    nsfwLevel: 1 | 8,
    textNsfw: false,
    ingestion: 'Scanned',
    takenDownAt: null,
    startingImageMode: 'flag',
    image: { ingestion: 'Scanned', nsfwLevel: 1, needsReview: null, tosViolation: false },
  };

  beforeEach(() => {
    dbMock.dbRead.crucible.findUnique.mockResolvedValue(visible);
    dbMock.dbRead.imageConnection.findMany.mockResolvedValue([
      { entityId: 7, image: image(1, 1) },
      { entityId: 7, image: image(2, 8) },
      { entityId: 7, image: image(3, 1, { poi: true }) },
    ]);
  });

  it("sends only the starting images inside the viewer's level, and counts the rest", async () => {
    await expect(
      getCrucibleStartingImagesForViewer({ crucibleId: 7, browsingLevel: 1, userId: 77 })
    ).resolves.toEqual({ images: [expect.objectContaining({ id: 1 })], hiddenCount: 1 });
    const x = await getCrucibleStartingImagesForViewer({
      crucibleId: 7,
      browsingLevel: 1 | 8,
      userId: 77,
    });
    expect(x.images.map((i) => i.id)).toEqual([1, 2]);
  });

  // Same visibility as the crucible's own page (assertCrucibleVisible).
  it.each([
    ['taken down', { takenDownAt: new Date() }, {}],
    ['still being scanned', { ingestion: 'Pending' }, {}],
    ['off-site on the green site', {}, { isGreen: true }],
    ['by a creator the viewer is blocked from', {}, { blockedCreatorIds: [OWNER] }],
  ])('is not found for a crucible %s', async (_, crucibleOverrides, viewer) => {
    dbMock.dbRead.crucible.findUnique.mockResolvedValue({ ...visible, ...crucibleOverrides });
    await expect(
      getCrucibleStartingImagesForViewer({ crucibleId: 7, browsingLevel: 1, userId: 77, ...viewer })
    ).rejects.toThrow('Crucible not found');
    // A moderator still sees it.
    await expect(
      getCrucibleStartingImagesForViewer({
        crucibleId: 7,
        browsingLevel: 1,
        userId: MOD,
        isModerator: true,
        ...viewer,
      })
    ).resolves.toMatchObject({ hiddenCount: expect.any(Number) });
  });

  it('sends nothing for a crucible with no starting-image check', async () => {
    dbMock.dbRead.crucible.findUnique.mockResolvedValue({
      ...visible,
      startingImageMode: null,
    });
    await expect(
      getCrucibleStartingImagesForViewer({ crucibleId: 7, browsingLevel: 1, userId: 77 })
    ).resolves.toEqual({ images: [], hiddenCount: 0 });
  });

  it('never sends a mature starting image to a green-site viewer', async () => {
    const green = await getCrucibleStartingImagesForViewer({
      crucibleId: 7,
      browsingLevel: 1 | 8,
      userId: OWNER,
      isGreen: true,
    });
    expect(green.images.map((i) => i.id)).toEqual([1]);
  });
});

describe('re-rating a starting image', () => {
  it("re-rates its crucible's starting-image level in the update-nsfw-levels job", async () => {
    const { jobQueueJobs } = await import('~/server/jobs/job-queue');
    const job = jobQueueJobs.find((j) => j.name === 'update-nsfw-levels')!;
    // The image trigger queues every Image."nsfwLevel" write for this job.
    dbMock.dbRead.jobQueue.findMany.mockResolvedValue([
      { entityId: 41, entityType: 'Image', type: 'UpdateNsfwLevel', createdAt: new Date() },
    ]);
    dbMock.dbRead.imageConnection.findMany.mockResolvedValue([
      { entityType: 'CrucibleStartingImage', entityId: 7 },
    ]);
    dbMock.dbWrite.crucible.findMany.mockResolvedValue([
      { id: 7, nsfwLevel: 1 | 4, startingImageNsfwLevel: 1 },
    ]);
    dbMock.dbWrite.imageConnection.findMany.mockResolvedValue([
      {
        entityId: 7,
        image: {
          id: 41,
          userId: OWNER,
          url: 'u-41',
          type: 'image',
          width: 1,
          height: 1,
          nsfwLevel: 4,
          ingestion: 'Scanned',
          needsReview: null,
          tosViolation: false,
          minor: false,
          poi: false,
          acceptableMinor: false,
          blockedFor: null,
          modelRestricted: false,
        },
      },
    ]);

    await job.run({} as Parameters<typeof job.run>[0]).result;

    expect(dbMock.dbWrite.crucible.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 7 }, data: { startingImageNsfwLevel: 4 } })
    );
  });
});
