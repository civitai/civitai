import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as UserProfileService from '~/server/services/user-profile.service';

/**
 * `generationDataRequiresLogin` on the profile read: while it is on, a signed-out viewer gets the
 * profile's cover images without `meta` (prompt, settings). Off, or signed in, unchanged.
 */

const { mockGetUserWithProfile } = vi.hoisted(() => ({ mockGetUserWithProfile: vi.fn() }));

vi.mock('~/server/services/user-profile.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserProfileService>()),
  getUserWithProfile: mockGetUserWithProfile,
}));
vi.mock('~/server/events/showcase-hat', () => ({ getShowcaseHatForUser: async () => null }));
vi.mock('~/server/services/user.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  amIBlockedByUser: async () => false,
}));

import { getUserProfileHandler } from '../user-profile.controller';

const META = { prompt: 'a lighthouse at dusk', seed: 42 };
const cover = (id: number) => ({ id, url: `cover-${id}`, nsfwLevel: 1, meta: { ...META } });

beforeEach(() => {
  mockGetUserWithProfile.mockReset().mockImplementation(async () => ({
    id: 5,
    username: 'creator',
    profile: {
      userId: 5,
      coverImage: cover(1),
      defaultCoverImage: cover(1),
      sfwCoverImage: cover(2),
    },
  }));
});

const profileOf = async (user: { id: number } | undefined, flagOn: boolean) => {
  const result = await getUserProfileHandler({
    input: { username: 'creator' } as never,
    ctx: {
      user,
      features: flagOn ? { generationDataRequiresLogin: true } : {},
      req: { headers: {} },
    } as never,
  });
  return result.profile as unknown as Record<string, { meta: unknown; url: string } | null>;
};

describe('profile covers and generationDataRequiresLogin', () => {
  it('ON, signed out: no cover meta', async () => {
    const profile = await profileOf(undefined, true);
    for (const key of ['coverImage', 'defaultCoverImage', 'sfwCoverImage']) {
      expect(profile[key]?.meta).toBeNull();
      expect(profile[key]?.url).toMatch(/^cover-/);
    }
  });

  it.each([
    ['OFF, signed out', undefined, false],
    ['ON, signed in', { id: 9 }, true],
  ] as const)('%s: unchanged', async (_l, user, flagOn) => {
    const profile = await profileOf(user, flagOn);
    for (const key of ['coverImage', 'defaultCoverImage', 'sfwCoverImage'])
      expect(profile[key]?.meta).toEqual(META);
  });
});
