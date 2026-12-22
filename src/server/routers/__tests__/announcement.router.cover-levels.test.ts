import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { NsfwLevel } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';

import { announcementRouter } from '../announcement.router';

// Real router, service and level rule over the mocked database: fails if the router stops
// passing the request's levels or the service stops applying them.

const AUTHOR = 101;
const VIEWER = 202;
const R_COVER = 1;
const PG_COVER = 2;

const row = (id: number, nsfwLevel: number) => ({
  id,
  title: `announcement ${id}`,
  content: 'kept',
  metadata: {},
  domain: ['all'],
  cover: {
    id: 500 + id,
    url: `cover-key-${id}`,
    nsfwLevel,
    userId: AUTHOR,
    modelRestricted: false,
    ingestion: 'Scanned',
    blockedFor: null,
    needsReview: null as string | null,
  },
  user: { id: AUTHOR, username: 'author', image: null, deletedAt: null },
});

const GREEN = { isGreen: true, canViewNsfw: false };
const RED = { isGreen: false, canViewNsfw: true };

function callerFor(
  site: typeof GREEN,
  userId?: number,
  { isModerator = false, appToken = false } = {}
) {
  return announcementRouter.createCaller({
    user: userId ? { id: userId, isModerator, tier: 'free', username: 'viewer' } : undefined,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    // A full-scope OAuth token: past the scope check, yet not a full user credential.
    ...(appToken ? { apiKeyId: 9, subject: { type: 'oauth', id: 'client' } } : { apiKeyId: null }),
    req: { headers: { host: site.isGreen ? 'civitai.com' : 'civitai.red' } },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: { trpcFlagGuardPerRequest: true, creatorAnnouncements: true, ...site },
    track: { action: vi.fn(() => Promise.resolve(true)) },
  } as never);
}

const covers = (rows: { id: number; cover: { url: string } | null; nsfwLevel: number }[]) =>
  rows.map(({ id, cover, nsfwLevel }) => ({ id, cover: cover?.url ?? null, nsfwLevel }));

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbRead.announcement.findMany.mockResolvedValue([
    row(R_COVER, NsfwLevel.R),
    row(PG_COVER, NsfwLevel.PG),
  ] as never);
});

// civitai/civitai#10767
describe('announcement covers follow the site’s browsing levels', () => {
  it('civitai.com sends a signed-out profile visitor no R cover, url or rating; the PG cover stays', async () => {
    const rows = await callerFor(GREEN).getCreatorAnnouncements({ userId: AUTHOR });

    expect(covers(rows)).toEqual([
      { id: R_COVER, cover: null, nsfwLevel: 0 },
      { id: PG_COVER, cover: 'cover-key-2', nsfwLevel: NsfwLevel.PG },
    ]);
    expect(JSON.stringify(rows)).not.toContain('cover-key-1');
  });

  it('civitai.com sends a signed-in profile visitor, and the cover’s own author, no R cover', async () => {
    for (const viewer of [VIEWER, AUTHOR]) {
      const rows = await callerFor(GREEN, viewer).getCreatorAnnouncements({ userId: AUTHOR });
      expect(covers(rows)[0]).toEqual({ id: R_COVER, cover: null, nsfwLevel: 0 });
      expect(JSON.stringify(rows)).not.toContain('cover-key-1');
    }
  });

  it('civitai.com sends a follower’s feed no R cover', async () => {
    const { items } = await callerFor(GREEN, VIEWER).getFollowedAnnouncements();

    expect(covers(items)).toEqual([
      { id: R_COVER, cover: null, nsfwLevel: 0 },
      { id: PG_COVER, cover: 'cover-key-2', nsfwLevel: NsfwLevel.PG },
    ]);
  });

  it('civitai.com sends an unrated cover to its own author only', async () => {
    const unrated = { ...row(3, 0), cover: { ...row(3, 0).cover, ingestion: 'Pending' } };
    dbMock.dbRead.announcement.findMany.mockResolvedValue([unrated] as never);

    const seen = async (viewer?: number) =>
      covers(await callerFor(GREEN, viewer).getCreatorAnnouncements({ userId: AUTHOR }))[0].cover;

    expect(await seen(AUTHOR)).toBe('cover-key-3');
    expect(await seen(VIEWER)).toBeNull();
    expect(await seen()).toBeNull();
  });

  it('sends a cover under a review hold to its own author only, and the cover without one to all', async () => {
    const held = {
      ...row(4, NsfwLevel.PG),
      cover: { ...row(4, NsfwLevel.PG).cover, needsReview: 'minor' },
    };
    dbMock.dbRead.announcement.findMany.mockResolvedValue([
      held,
      row(PG_COVER, NsfwLevel.PG),
    ] as never);

    const seen = async (viewer?: number) =>
      covers(await callerFor(RED, viewer).getCreatorAnnouncements({ userId: AUTHOR })).map(
        (r) => r.cover
      );

    expect(await seen(AUTHOR)).toEqual(['cover-key-4', 'cover-key-2']);
    expect(await seen(VIEWER)).toEqual([null, 'cover-key-2']);
    expect(await seen()).toEqual([null, 'cover-key-2']);
  });

  // civitai/civitai#11411.
  // Decision (civitai/civitai#12610): a csam hold is never sent to its own author, unlike every
  // other hold.
  it.each([
    ['minor', 'cover-key-4'],
    ['csam', null],
  ])(
    'sends its author a %s-held cover on a session as %s, never on an app token',
    async (hold, onSession) => {
      const held = {
        ...row(4, NsfwLevel.PG),
        cover: { ...row(4, NsfwLevel.PG).cover, needsReview: hold },
      };
      dbMock.dbRead.announcement.findMany.mockResolvedValue([held] as never);
      const seen = async (appToken: boolean) =>
        covers(
          await callerFor(RED, AUTHOR, { appToken }).getCreatorAnnouncements({ userId: AUTHOR })
        )[0].cover;

      expect(await seen(false)).toBe(onSession);
      expect(await seen(true)).toBeNull();
    }
  );

  it('sends a moderator a minor-held cover on a session, never a csam-held one', async () => {
    const held = (id: number, needsReview: string) => ({
      ...row(id, NsfwLevel.PG),
      cover: { ...row(id, NsfwLevel.PG).cover, needsReview },
    });
    dbMock.dbRead.announcement.findMany.mockResolvedValue([
      held(4, 'minor'),
      held(5, 'csam'),
    ] as never);
    const seen = async (appToken: boolean) =>
      covers(
        await callerFor(RED, VIEWER, { isModerator: true, appToken }).getCreatorAnnouncements({
          userId: AUTHOR,
        })
      ).map((r) => r.cover);

    expect(await seen(false)).toEqual(['cover-key-4', null]);
    expect(await seen(true)).toEqual([null, null]);
  });

  it('civitai.red keeps the R cover on the profile and in the feed', async () => {
    const profile = await callerFor(RED, VIEWER).getCreatorAnnouncements({ userId: AUTHOR });
    const { items } = await callerFor(RED, VIEWER).getFollowedAnnouncements();

    for (const rows of [profile, items])
      expect(covers(rows)[0]).toEqual({
        id: R_COVER,
        cover: 'cover-key-1',
        nsfwLevel: NsfwLevel.R,
      });
  });
});
