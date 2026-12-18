import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import type * as FeatureFlagsService from '~/server/services/feature-flags.service';
import type * as ImageVisibilityService from '~/server/services/image-visibility.service';
import type * as ImageService from '~/server/services/image.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { envMock } from '~/__tests__/mocks/env.mock';

type Drawn = {
  title: string;
  creator: string;
  imageUrl: string | null;
  art?: string;
  stats: { value: string; label: string }[];
};

const { assertImageVisibleToViewer, getFeatureFlagsAsync, getImageMetricsObject, drawn } =
  vi.hoisted(() => ({
    assertImageVisibleToViewer: vi.fn(),
    getFeatureFlagsAsync: vi.fn(),
    getImageMetricsObject: vi.fn(),
    drawn: [] as Drawn[],
  }));

vi.mock('next/og', () => ({
  ImageResponse: class {
    constructor(element: { props?: { data?: Drawn } }) {
      if (element.props?.data) drawn.push(element.props.data);
    }
    async arrayBuffer() {
      return new ArrayBuffer(0);
    }
  },
}));
// The visibility rule and the metrics read reach Postgres, Redis and ClickHouse.
vi.mock('~/server/services/image-visibility.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageVisibilityService>()),
  assertImageVisibleToViewer,
}));
vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageService>()),
  getImageMetricsObject,
}));
vi.mock('~/server/services/feature-flags.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsService>()),
  getFeatureFlagsAsync,
}));

envMock.set({ CF_ZONE_ID: 'zone' });
const { default: handler } = await import('~/pages/api/og');

const SONG_ID = 7;
const COVER_ID = 70;
const COVER_URL = 'cover-uuid';
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

const song = (over: Record<string, unknown> = {}) => ({
  id: SONG_ID,
  type: 'audio',
  nsfwLevel: 1,
  metadata: { title: 'Midnight Drive' },
  user: { username: 'singer' },
  track: { coverImageId: COVER_ID },
  ...over,
});
const cover = (over: Record<string, unknown> = {}) => ({
  id: COVER_ID,
  userId: 1,
  postId: null,
  url: COVER_URL,
  type: 'image',
  width: 512,
  height: 512,
  nsfwLevel: 1,
  ingestion: 'Scanned',
  blockedFor: null,
  needsReview: null,
  acceptableMinor: false,
  ...over,
});

async function card(songRow: object | null, coverRow: object | null = cover()) {
  dbMock.dbRead.image.findFirst.mockResolvedValue(songRow as never);
  dbMock.dbRead.track.findMany.mockResolvedValue(
    songRow ? ([{ imageId: SONG_ID, coverImageId: COVER_ID, genre: null }] as never) : []
  );
  dbMock.dbRead.image.findMany.mockResolvedValue([
    { id: SONG_ID, userId: 1, postId: 2 },
    ...(coverRow ? [coverRow] : []),
  ] as never);
  drawn.length = 0;
  const res = {
    status: vi.fn(() => res),
    setHeader: vi.fn(() => res),
    send: vi.fn(() => res),
    json: vi.fn(() => res),
    end: vi.fn(() => res),
  } as unknown as NextApiResponse;
  await handler(
    {
      method: 'GET',
      query: { type: 'song', id: String(SONG_ID) },
      headers: { host: 'civitai.com' },
    } as unknown as NextApiRequest,
    res
  );
  expect(res.status).not.toHaveBeenCalled();
  return drawn[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  getFeatureFlagsAsync.mockResolvedValue({ music: true });
  assertImageVisibleToViewer.mockResolvedValue({ userId: 1, nsfwLevel: 1, postId: 2 });
  getImageMetricsObject.mockResolvedValue({
    [SONG_ID]: { play: 1234, reactionLike: 5, comment: 2 },
  });
  fetchMock.mockResolvedValue(
    new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/jpeg' } })
  );
});

describe('/api/og?type=song', () => {
  it("draws the song's title, creator, plays and its cover", async () => {
    const drawnCard = await card(song());
    expect(drawnCard.title).toBe('Midnight Drive');
    expect(drawnCard.creator).toBe('singer');
    expect(drawnCard.imageUrl).toMatch(/^data:image\/jpeg;base64,/);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(COVER_URL);
    expect(drawnCard.stats).toContainEqual({ value: '1.2k', label: 'Plays' });
    expect(assertImageVisibleToViewer).toHaveBeenCalledWith({ id: SONG_ID, music: true });
  });

  it('draws the default song art for a song without a cover', async () => {
    const drawnCard = await card(song({ track: { coverImageId: null } }), null);
    expect(drawnCard.imageUrl).toBeNull();
    expect(drawnCard.art).toBe('song');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['rated mature', { nsfwLevel: 4 }],
    ['held for review', { needsReview: 'minor' }],
    ['not scanned yet', { ingestion: 'Pending' }],
    ['blocked', { blockedFor: 'tos' }],
    ['flagged as showing a minor', { acceptableMinor: true }],
    ["another user's", { userId: 99 }],
  ])('draws the default art in place of a cover %s', async (_, over) => {
    const drawnCard = await card(song(), cover(over));
    expect(drawnCard.imageUrl).toBeNull();
    expect(drawnCard.art).toBe('song');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('names a mature song by its creator only', async () => {
    const drawnCard = await card(song({ nsfwLevel: 4 }));
    expect(drawnCard.title).toBe('Song by singer');
    expect(drawnCard.creator).toBe('singer');
  });

  it('falls back to the generic card when the music flag is off for a signed-out viewer', async () => {
    getFeatureFlagsAsync.mockResolvedValue({ music: false });
    await card(song());
    expect(drawn).toHaveLength(0);
  });

  it('falls back to the generic card for a song the page would not show', async () => {
    assertImageVisibleToViewer.mockRejectedValue(new Error('NOT_FOUND'));
    await card(song());
    expect(drawn).toHaveLength(0);
  });
});
