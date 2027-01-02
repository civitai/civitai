import { describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import { CosmeticType } from '~/shared/utils/prisma/enums';

import { getFeaturePageViewerCard, toViewerCard } from '../viewer-card';

const PICTURE = {
  id: 1,
  url: '11111111-2222-3333-4444-555555555555',
  type: 'image',
  ingestion: 'Scanned',
  nsfwLevel: 1,
};
type Looks = Parameters<typeof toViewerCard>[1];
const looks = (picture: object | null, cosmetics: object[] = []) =>
  ({ profilePicture: picture, cosmetics } as unknown as Looks);
const worn = (type: CosmeticType, data: object, name = 'Thing') => ({
  data: null,
  cosmetic: { id: 1, type, name, data },
});

describe('toViewerCard', () => {
  it('sends a scanned PG picture at the width the platform uses', () => {
    const { image } = toViewerCard('ada', looks(PICTURE));
    expect(image).toContain(`${PICTURE.url}/width=96,optimized=true/${PICTURE.url}`);
  });

  it.each([
    ['not scanned', { ingestion: 'Pending' }],
    ['rated above PG', { nsfwLevel: 2 }],
    ['a video', { type: 'video' }],
  ])('sends no picture when it is %s', (_, change) => {
    expect(toViewerCard('ada', looks({ ...PICTURE, ...change }))).toEqual({ username: 'ada' });
  });

  it('sends what the viewer wears, and nothing of a cosmetic without art', () => {
    const offsets = { top: 1, right: 2, bottom: 3, left: 4 };
    const { cosmetics } = toViewerCard(
      'ada',
      looks(null, [
        worn(CosmeticType.ProfileDecoration, { url: 'deco', offsets, crop: 'x' }),
        worn(CosmeticType.Badge, { url: 'badge', animated: true }, 'Gold'),
        worn(CosmeticType.NamePlate, { variant: 'text', color: '#fff' }),
      ])
    );
    expect(cosmetics).toEqual({
      decoration: { url: expect.stringContaining('deco/width=96'), offsets },
      badge: { url: expect.stringContaining('badge/width=96'), name: 'Gold', animated: true },
      nameplate: { variant: 'text', color: '#fff' },
    });
    // An undefined value would fail the page's props.
    const bare = [worn(CosmeticType.Badge, {}), worn(CosmeticType.NamePlate, {})];
    expect(toViewerCard('ada', looks(null, bare))).toStrictEqual({ username: 'ada' });
  });
});

describe('getFeaturePageViewerCard', () => {
  const ada = { id: 7, username: 'ada' };

  it("gives the viewer's own looks", async () => {
    const card = await getFeaturePageViewerCard(
      ada,
      async (ids) => (id) => looks(ids.includes(id) && id === ada.id ? PICTURE : null)
    );
    expect(card).toEqual({ username: 'ada', image: expect.stringContaining(PICTURE.url) });
  });

  it('gives the name alone when the lookup fails', async () => {
    const card = getFeaturePageViewerCard(ada, () => Promise.reject(new Error('cache down')));
    await expect(card).resolves.toEqual({ username: 'ada' });
  });

  it('gives the name alone when the lookup hangs, so the page still renders', async () => {
    vi.useFakeTimers();
    try {
      const card = getFeaturePageViewerCard(ada, () => new Promise(() => undefined));
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(card).resolves.toEqual({ username: 'ada' });
    } finally {
      vi.useRealTimers();
    }
  });
});
