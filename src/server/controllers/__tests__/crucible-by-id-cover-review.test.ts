import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CrucibleService from '~/server/services/crucible.service';

const h = vi.hoisted(() => ({ detail: null as unknown }));

vi.mock('~/server/services/crucible.service', async (importOriginal) => {
  const actual = await importOriginal<typeof CrucibleService>();
  return {
    ...actual,
    // As the service does: judged for the viewer on the stored cover.
    getCrucibleDetail: async ({
      userId,
      isModerator,
    }: {
      userId?: number;
      isModerator?: boolean;
    }) =>
      h.detail && {
        ...(h.detail as object),
        hiddenByScan: actual.isCrucibleHiddenByScan(h.detail as never, {
          viewerId: userId,
          isModerator,
        }),
      },
  };
});
vi.mock('~/server/services/crucible-block-lists', () => ({
  getAllBlockedCreatorIds: async () => [],
  getBlockedCreatorIds: async () => [],
}));

const { getCrucibleByIdHandler } = await import('~/server/controllers/crucible.controller');

const OWNER = 4;
const detail = (cover: {
  needsReview: string | null;
  tosViolation: boolean;
  nsfwLevel?: number;
  blockedFor?: string | null;
  minor?: boolean;
  acceptableMinor?: boolean;
  poi?: boolean;
}) => ({
  id: 1,
  userId: OWNER,
  name: 'Night Drive',
  description: null,
  textNsfw: false,
  nsfwLevel: 1,
  ingestion: 'Scanned',
  takenDownAt: null,
  heroImage: null,
  imageId: 10,
  image: {
    id: 10,
    url: 'cover',
    ingestion: 'Scanned',
    nsfwLevel: 1,
    blockedFor: null,
    minor: false,
    acceptableMinor: false,
    poi: false,
    ...cover,
  },
});
// A background image with every checked field clear; tests override one at a time.
const HERO = {
  id: 11,
  url: 'hero',
  ingestion: 'Scanned',
  nsfwLevel: 1,
  needsReview: null,
  tosViolation: false,
  blockedFor: null,
  minor: false,
  acceptableMinor: false,
  poi: false,
};
const asViewer = (id: number, isModerator = false) =>
  getCrucibleByIdHandler({
    input: { id: 1 },
    ctx: { user: { id, isModerator }, features: {} } as never,
  });

beforeEach(() => {
  h.detail = null;
});

describe('getCrucibleByIdHandler and the cover review fields', () => {
  it('hides a crucible whose cover is in review or a ToS violation from everyone else', async () => {
    h.detail = detail({ needsReview: 'minor', tosViolation: false });
    expect(await asViewer(9)).toBeNull();
    h.detail = detail({ needsReview: null, tosViolation: true });
    expect(await asViewer(9)).toBeNull();
  });

  it('never sends the cover review fields to the client, even to its owner', async () => {
    h.detail = detail({ needsReview: 'minor', tosViolation: true });
    const own = await asViewer(OWNER);
    expect(own?.image).toMatchObject({ id: 10, url: 'cover' });
    expect(own?.image).not.toHaveProperty('needsReview');
    expect(own?.image).not.toHaveProperty('tosViolation');

    h.detail = detail({ needsReview: null, tosViolation: false });
    const other = await asViewer(9);
    expect(other?.image).toMatchObject({ id: 10, url: 'cover' });
    expect(other?.image).not.toHaveProperty('needsReview');
    for (const flag of ['blockedFor', 'minor', 'acceptableMinor', 'poi'])
      expect(other?.image).not.toHaveProperty(flag);
  });

  it('hides a crucible whose cover is unrated from everyone but its owner and moderators', async () => {
    h.detail = detail({ needsReview: null, tosViolation: false, nsfwLevel: 0 });
    expect(await asViewer(9)).toBeNull();
    expect((await asViewer(OWNER))?.id).toBe(1);
    expect((await asViewer(9, true))?.id).toBe(1);
  });

  it('falls back to the cover when the background image is unrated, except for its owner', async () => {
    const hero = { ...HERO, nsfwLevel: 0 };
    h.detail = { ...detail({ needsReview: null, tosViolation: false }), heroImage: hero };
    expect((await asViewer(9))?.heroImage).toBeNull();
    h.detail = { ...detail({ needsReview: null, tosViolation: false }), heroImage: hero };
    expect((await asViewer(OWNER))?.heroImage).toMatchObject({ id: 11 });
  });

  it('withholds an unrated background image on green too, where adult text is cut', async () => {
    const hero = { ...HERO, nsfwLevel: 0 };
    h.detail = {
      ...detail({ needsReview: null, tosViolation: false }),
      textNsfw: true,
      heroImage: hero,
    };
    const onGreen = await getCrucibleByIdHandler({
      input: { id: 1 },
      ctx: { user: { id: 9, isModerator: false }, features: { isGreen: true } } as never,
    });
    expect(onGreen?.name).toBe('Crucible');
    expect(onGreen?.heroImage).toBeNull();
  });

  it('falls back to the cover when the background image is held for review, except for its owner', async () => {
    const held = { ...HERO, needsReview: 'minor' };
    h.detail = { ...detail({ needsReview: null, tosViolation: false }), heroImage: held };
    expect((await asViewer(9))?.heroImage).toBeNull();
    h.detail = { ...detail({ needsReview: null, tosViolation: false }), heroImage: held };
    const own = await asViewer(OWNER);
    expect(own?.heroImage).toMatchObject({ id: 11 });
    expect(own?.heroImage).not.toHaveProperty('needsReview');
  });

  it('serves a scanned, rated background image not held for review (control)', async () => {
    const clean = HERO;
    h.detail = { ...detail({ needsReview: null, tosViolation: false }), heroImage: clean };
    const other = await asViewer(9);
    expect(other?.heroImage).toMatchObject({ id: 11, url: 'hero' });
    for (const field of [
      'needsReview',
      'tosViolation',
      'blockedFor',
      'minor',
      'acceptableMinor',
      'poi',
    ])
      expect(other?.heroImage).not.toHaveProperty(field);
  });
});

describe('getCrucibleByIdHandler and a cover the list surfaces would not show', () => {
  const clean = { needsReview: null, tosViolation: false };
  it.each([
    ['minor-flagged at R', { minor: true, nsfwLevel: 4 }],
    ['poi', { poi: true }],
    ['a block reason', { blockedFor: 'reason' }],
    ['acceptable-minor', { acceptableMinor: true }],
  ])(
    'serves the crucible without a cover that is %s, except to its owner and moderators',
    async (_, flag) => {
      h.detail = detail({ ...clean, ...flag });
      const other = await asViewer(9);
      expect(other?.id).toBe(1);
      expect(other?.image).toBeNull();
      expect(other?.imageId).toBeNull();
      h.detail = detail({ ...clean, ...flag });
      expect((await asViewer(OWNER))?.image).toMatchObject({ id: 10 });
      h.detail = detail({ ...clean, ...flag });
      expect((await asViewer(9, true))?.image).toMatchObject({ id: 10 });
    }
  );

  it('serves a minor-flagged cover at PG, as the image feed does (control)', async () => {
    h.detail = detail({ ...clean, minor: true });
    expect((await asViewer(9))?.image).toMatchObject({ id: 10, url: 'cover' });
  });
});

describe('getCrucibleByIdHandler and a background image the list surfaces would not show as a cover', () => {
  const clean = { needsReview: null, tosViolation: false };
  it.each([
    ['minor-flagged at R', { minor: true, nsfwLevel: 4 }],
    ['poi', { poi: true }],
    ['a block reason', { blockedFor: 'reason' }],
    ['acceptable-minor', { acceptableMinor: true }],
    ['a ToS violation', { tosViolation: true }],
  ])(
    'withholds a background image that is %s, except from its owner and moderators',
    async (_, flag) => {
      h.detail = { ...detail(clean), heroImage: { ...HERO, ...flag } };
      const other = await asViewer(9);
      expect(other?.id).toBe(1);
      expect(other?.heroImage).toBeNull();
      h.detail = { ...detail(clean), heroImage: { ...HERO, ...flag } };
      expect((await asViewer(OWNER))?.heroImage).toMatchObject({ id: 11 });
      h.detail = { ...detail(clean), heroImage: { ...HERO, ...flag } };
      expect((await asViewer(9, true))?.heroImage).toMatchObject({ id: 11 });
    }
  );

  it('withholds one image serving as both cover and background in both places', async () => {
    const shared = { ...HERO, id: 10, url: 'cover', acceptableMinor: true };
    h.detail = { ...detail({ ...clean, acceptableMinor: true }), heroImage: shared };
    const other = await asViewer(9);
    expect(other?.image).toBeNull();
    expect(other?.heroImage).toBeNull();
  });
});
