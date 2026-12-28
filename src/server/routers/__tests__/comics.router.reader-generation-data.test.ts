import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { comicsRouter } from '../comics.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * `generationDataRequiresLogin` on the public comic reader: while it is on, a signed-out reader
 * gets each panel without its prompt. Off, or signed in, unchanged.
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

const callerFor = (user: { id: number; isModerator: boolean } | undefined, flagOn: boolean) =>
  comicsRouter.createCaller({
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    features: {
      trpcFlagGuardPerRequest: true,
      comicCreator: true,
      isGreen: false,
      ...(flagOn ? { generationDataRequiresLogin: true } : {}),
    },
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
          prompt: 'a lighthouse at dusk',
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

const READER = { id: 77, isModerator: false };

const panelPrompts = async (user: typeof READER | undefined, flagOn: boolean) => {
  dbMock.dbRead.comicProject.findUnique.mockResolvedValue(project() as never);
  const comic = await callerFor(user, flagOn).getPublicProjectForReader({ id: 3 });
  return comic.chapters.flatMap((chapter) => chapter.panels.map((panel) => panel.prompt));
};

beforeEach(() => {
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
});

// Access policy: civitai/civitai#11617 (generationDataRequiresLogin)
describe('public comic reader and generationDataRequiresLogin', () => {
  it('ON, signed out: no panel prompt', async () => {
    expect(await panelPrompts(undefined, true)).toEqual(['']);
  });

  it.each([
    ['OFF, signed out', undefined, false],
    ['ON, signed in', READER, true],
  ] as const)('%s: unchanged', async (_l, user, flagOn) => {
    expect(await panelPrompts(user, flagOn)).toEqual(['a lighthouse at dusk']);
  });
});
