import { describe, expect, it } from 'vitest';
import { applySearchProfilePictures } from '~/components/Search/searchAvatarHydration';

/**
 * The deferred avatars are swapped onto the hits after they render. Flag off, the store is empty
 * and the hits must come back as the SAME array (nothing re-renders); flag on, only a hit whose
 * avatar actually differs becomes a new object.
 */

const USER_A = 3319;
const USER_B = 8801;
const STALE = { id: 111, url: 'stale-url' };
const CURRENT = { id: 999, url: 'current-url' };

const hit = (userId: number, profilePicture: unknown = STALE) => ({
  id: userId * 10,
  user: { id: userId, profilePicture },
});

describe('applySearchProfilePictures', () => {
  it('returns the same array when the store is empty (flag off)', () => {
    const hits = [hit(USER_A), hit(USER_B)];
    expect(applySearchProfilePictures(hits, {})).toBe(hits);
  });

  it('swaps in the current avatar and keeps every other hit by identity', () => {
    const hits = [hit(USER_A), hit(USER_B)];
    const next = applySearchProfilePictures(hits, { [USER_A]: CURRENT });

    expect(next).not.toBe(hits);
    expect(next[0].user.profilePicture).toBe(CURRENT);
    expect(next[0].id).toBe(USER_A * 10);
    expect(next[1]).toBe(hits[1]);
    // The source hit is not mutated: InstantSearch keeps it in its own cache.
    expect(hits[0].user.profilePicture).toBe(STALE);
  });

  it('applies a removed (null) avatar rather than treating it as no answer', () => {
    const next = applySearchProfilePictures([hit(USER_A)], { [USER_A]: null });
    expect(next[0].user.profilePicture).toBeNull();
  });

  // The search document's avatar and the lookup's are parsed from two different responses, so an
  // unchanged avatar is EQUAL but never the same object. Identity comparison would re-clone every
  // hit by a known user on each recompute and re-render cards whose avatar did not move.
  it('keeps the hit when the avatar is equal but a distinct object', () => {
    const fromDocument = { id: 999, url: 'current-url', nsfwLevel: 1 };
    const fromLookup = { id: 999, url: 'current-url', nsfwLevel: 1 };
    const hits = [hit(USER_A, fromDocument), hit(USER_B)];

    const next = applySearchProfilePictures(hits, { [USER_A]: fromLookup });

    expect(next).toBe(hits);
    expect(next[0]).toBe(hits[0]);
  });

  it('treats a missing and a removed (null) avatar as the same answer', () => {
    const hits = [hit(USER_A, null)];
    expect(applySearchProfilePictures(hits, { [USER_A]: undefined })).toBe(hits);
  });

  it('swaps an avatar whose url moved under the same id', () => {
    const next = applySearchProfilePictures([hit(USER_A, { id: 999, url: 'old' })], {
      [USER_A]: { id: 999, url: 'new' },
    });
    expect(next[0].user.profilePicture).toEqual({ id: 999, url: 'new' });
  });

  // nsfwLevel decides whether the avatar is blurred, so a re-rated avatar is a different one.
  it('swaps an avatar whose nsfwLevel changed under the same id and url', () => {
    const next = applySearchProfilePictures(
      [hit(USER_A, { id: 999, url: 'same-url', nsfwLevel: 1 })],
      { [USER_A]: { id: 999, url: 'same-url', nsfwLevel: 4 } }
    );
    expect(next[0].user.profilePicture).toEqual({ id: 999, url: 'same-url', nsfwLevel: 4 });
  });

  // Only documents that carry a stored avatar are hydrated: a hit whose user has no
  // `profilePicture` key (e.g. an index that does not denormalize it) is left alone.
  it('leaves a hit whose user carries no profilePicture key', () => {
    const hits = [{ id: 1, user: { id: USER_A } }];
    expect(applySearchProfilePictures(hits, { [USER_A]: CURRENT })).toBe(hits);
  });

  it('returns the same array when every known avatar already matches', () => {
    const hits = [hit(USER_A, CURRENT), { id: 1 }, { id: 2, user: null }];
    expect(applySearchProfilePictures(hits, { [USER_A]: CURRENT })).toBe(hits);
  });
});
