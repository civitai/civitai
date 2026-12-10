import { describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { NsfwLevel, OnboardingSteps } from '~/server/common/enums';
import { ImageIngestionStatus } from '~/shared/utils/prisma/enums';
import { comicsRouter } from '../comics.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const OWNER = 5;
const OTHER = 7;

const image = (id: number, nsfwLevel: number, userId = OWNER) => ({
  id,
  url: `key-${id}`,
  width: 1,
  height: 1,
  userId,
  nsfwLevel,
  modelRestricted: false,
  ingestion: ImageIngestionStatus.Scanned,
  blockedFor: null,
  sourceKey: null as string | null,
});

const caller = (isGreen: boolean) =>
  comicsRouter.createCaller({
    user: { id: OWNER, isModerator: false, onboarding: OnboardingSteps.Buzz, muted: false },
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    features: { trpcFlagGuardPerRequest: true, comicCreator: true, isGreen },
    req: undefined,
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    track: {},
    ip: '127.0.0.1',
  } as never);

// The owner's own unrated image, their own mature one, another user's unrated one, a safe one.
const OWN_UNRATED = image(1, 0);
const OWN_MATURE = image(2, NsfwLevel.R);
const OTHERS_UNRATED = image(3, 0, OTHER);
const SAFE = image(4, NsfwLevel.PG13, OTHER);
const ALL = [OWN_UNRATED, OWN_MATURE, OTHERS_UNRATED, SAFE];

async function referenceImageIds(isGreen: boolean) {
  dbMock.dbWrite.comicProject.findUnique.mockResolvedValue({
    id: 3,
    userId: OWNER,
    tosViolation: false,
    coverImage: null,
    heroImage: null,
    chapters: [],
  } as never);
  dbMock.dbWrite.comicProjectReference.findMany.mockResolvedValue([{ referenceId: 11 }] as never);
  dbMock.dbWrite.comicReference.findMany.mockResolvedValue([
    { id: 11, userId: OWNER, images: ALL.map((img, position) => ({ position, image: img })) },
  ] as never);
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
  const project = await caller(isGreen).getProjectShell({ id: 3 });
  return project.references.flatMap((ref) => ref.images.map((ri) => ri.image.id));
}

async function coverIds(isGreen: boolean) {
  dbMock.dbRead.comicProject.findMany.mockResolvedValue(
    ALL.map((img, i) => ({
      id: 100 + i,
      name: 'p',
      nsfwLevel: 0,
      coverImage: img,
      heroImage: img,
      chapters: [],
      updatedAt: new Date(0),
      createdAt: new Date(0),
    })) as never
  );
  const projects = await caller(isGreen).getMyProjects();
  return projects.map((p) => [p.coverImage?.id ?? null, p.heroImage?.id ?? null]);
}

async function shownSourceKeys(isGreen: boolean, images: { url: string }[] = ALL) {
  dbMock.dbWrite.comicProject.findUnique.mockResolvedValue({ id: 3, userId: OWNER } as never);
  dbMock.dbWrite.comicChapter.findUnique.mockResolvedValue({
    id: 20,
    nsfwLevel: 0,
    panels: images.map((img, i) => ({
      id: 30 + i,
      imageUrl: null,
      image: null,
      references: [],
      metadata: { sourceImageUrl: img.url },
    })),
  } as never);
  dbMock.dbWrite.image.findMany.mockResolvedValue(ALL as never);
  const chapter = await caller(isGreen).getChapter({ projectId: 3, chapterPosition: 0 });
  return chapter.panels.map(
    (p) => ((p.metadata ?? {}) as { sourceImageUrl?: string }).sourceImageUrl ?? null
  );
}

// Pins the green-site policy, civitai/civitai#10848.
// On green: the owner's own unrated image and the safe one, never their own mature image or another
// user's unrated one.
describe('the images a comics read shows its owner on the green site', () => {
  it('in the references of getProjectShell', async () => {
    expect(await referenceImageIds(true)).toEqual([OWN_UNRATED.id, SAFE.id]);
  });

  it('as the cover and hero of getMyProjects', async () => {
    expect(await coverIds(true)).toEqual([
      [OWN_UNRATED.id, OWN_UNRATED.id],
      [null, null],
      [null, null],
      [SAFE.id, SAFE.id],
    ]);
  });

  it('as a panel source image in getChapter', async () => {
    expect(await shownSourceKeys(true)).toEqual([OWN_UNRATED.url, null, null, SAFE.url]);
  });

  // ALL as copies: each row's url a server key, its upload key in sourceKey. A copy's scan is
  // not of what its upload key serves now.
  it('never as a panel source image named by the upload key its copy was made from', async () => {
    const uploadKey = (img: { id: number }) => `upload-${img.id}`;
    for (const img of ALL) Object.assign(img, { sourceKey: uploadKey(img) });
    try {
      expect(
        await shownSourceKeys(
          true,
          ALL.map((img) => ({ url: uploadKey(img) }))
        )
      ).toEqual([null, null, null, null]);
    } finally {
      for (const img of ALL) Object.assign(img, { sourceKey: null });
    }
  });
});

describe('the images a comics read shows its owner off the green site', () => {
  it('are every servable one', async () => {
    expect(await referenceImageIds(false)).toEqual(ALL.map((img) => img.id));
    expect(await coverIds(false)).toEqual(ALL.map((img) => [img.id, img.id]));
    expect(await shownSourceKeys(false)).toEqual(ALL.map((img) => img.url));
  });
});
