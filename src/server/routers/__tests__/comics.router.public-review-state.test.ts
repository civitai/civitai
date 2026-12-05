import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { comicsRouter } from '../comics.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * The public comics reads select an image's `needsReview` to decide whether it is served, and
 * carry it to no one but a moderator (raw) and the image's uploader (`ownerVisibleNeedsReview`)
 * (civitai/civitai#11411). The rule: docs/features/image-rating.md, "Who can see it".
 */

const OWNER = 5;
const image = (id: number) => ({
  id,
  url: `key-${id}`,
  userId: OWNER,
  nsfwLevel: 1,
  modelRestricted: false,
  ingestion: 'Scanned',
  blockedFor: null,
  // A review that is not a hold: the image is still served.
  needsReview: 'poi',
});

const callerFor = (user: { id: number; isModerator: boolean } | undefined) =>
  comicsRouter.createCaller({
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    features: { trpcFlagGuardPerRequest: true, comicCreator: true, isGreen: false },
    req: undefined,
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    track: {},
    ip: '127.0.0.1',
  } as never);

const project = (panelReview: string | null = null) => ({
  id: 3,
  name: 'Comic',
  description: null,
  userId: OWNER,
  coverImage: image(1),
  heroImage: image(2),
  heroImagePosition: null,
  meta: null,
  genre: null,
  nsfwLevel: 1,
  status: 'Active',
  tosViolation: false,
  publishedAt: new Date(2026, 0, 1),
  updatedAt: new Date(2026, 0, 1),
  user: {
    id: OWNER,
    username: 'creator',
    image: null,
    deletedAt: null,
    bannedAt: null,
    cosmetics: [],
  },
  chapters: [
    {
      id: 30,
      projectId: 3,
      position: 0,
      name: 'One',
      status: 'Published',
      nsfwLevel: 1,
      publishedAt: new Date(2026, 0, 1),
      availability: 'Public',
      earlyAccessConfig: null,
      earlyAccessEndsAt: null,
      panels: [
        {
          id: 300,
          imageUrl: 'key-9',
          prompt: '',
          position: 0,
          image: {
            ...image(9),
            needsReview: panelReview,
            tosViolation: false,
            hash: null,
            width: 1,
            height: 1,
          },
        },
      ],
    },
  ],
});

const STRANGER = { id: 77, isModerator: false };
const MODERATOR = { id: 88, isModerator: true };
const UPLOADER = { id: OWNER, isModerator: false };

const listed = async (user: typeof STRANGER | undefined) => {
  dbMock.dbRead.comicProject.findMany.mockResolvedValue([{ ...project(), chapters: [] }] as never);
  const { items } = await callerFor(user).getPublicProjects({ limit: 10, sort: 'Newest' });
  return items[0];
};
const read = async (user: typeof STRANGER | undefined) => {
  dbMock.dbRead.comicProject.findUnique.mockResolvedValue(project() as never);
  return callerFor(user).getPublicProjectForReader({ id: 3 });
};

beforeEach(() => {
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
});

describe.each([
  ['getPublicProjects', listed],
  ['getPublicProjectForReader', read],
])('%s', (_, fetch) => {
  it.each([
    ['a signed-out reader', undefined],
    ['a stranger', STRANGER],
  ])('gives %s the cover and hero without their review state', async (__, user) => {
    const { coverImage, heroImage } = await fetch(user);
    expect(coverImage).toMatchObject({ id: 1 });
    expect(heroImage).toMatchObject({ id: 2 });
    expect(coverImage).not.toHaveProperty('needsReview');
    expect(heroImage).not.toHaveProperty('needsReview');
  });

  it('gives the uploader the owner-visible review state, and a moderator the raw one', async () => {
    expect((await fetch(UPLOADER)).coverImage).toMatchObject({ needsReview: 'review' });
    expect((await fetch(MODERATOR)).coverImage).toMatchObject({ needsReview: 'poi' });
  });
});

describe('a panel image under review on getPublicProjectForReader', () => {
  const readReviewed = (user: typeof STRANGER | undefined) => {
    dbMock.dbRead.comicProject.findUnique.mockResolvedValue(project('poi') as never);
    return callerFor(user).getPublicProjectForReader({ id: 3 });
  };
  const panelImage = async (user: typeof STRANGER | undefined) =>
    (await readReviewed(user)).chapters[0].panels[0].image;

  // A panel under review holds its chapter back (`isPanelTainted`), so its review state never
  // reaches a stranger: the only chapter is withheld and the comic reads as missing.
  it.each([
    ['a signed-out reader', undefined],
    ['a stranger', STRANGER],
  ])('is withheld from %s with its chapter', async (__, user) => {
    await expect(readReviewed(user)).rejects.toThrow('Comic not found');
  });

  it('gives the uploader the owner-visible review state, and a moderator the raw one', async () => {
    expect(await panelImage(UPLOADER)).toMatchObject({ needsReview: 'review' });
    expect(await panelImage(MODERATOR)).toMatchObject({ needsReview: 'poi' });
  });
});
