import { describe, expect, test } from 'vitest';
import { modPictureIdOf } from '~/components/UserAvatar/mod-picture-link';

const mod = { isModerator: true };
const user = { deletedAt: null, profilePicture: { id: 10 } };

describe('modPictureIdOf', () => {
  test('a moderator on an opted-in avatar opens the picture', () => {
    expect(modPictureIdOf({ modPictureLink: true, viewer: mod, user })).toBe(10);
  });

  test.each([
    ['a non-moderator', { modPictureLink: true, viewer: { isModerator: false }, user }],
    ['a signed-out viewer', { modPictureLink: true, viewer: null, user }],
    ['a surface that did not opt in', { modPictureLink: false, viewer: mod, user }],
    [
      'a user with no picture',
      { modPictureLink: true, viewer: mod, user: { deletedAt: null, profilePicture: null } },
    ],
    [
      'a deleted user',
      { modPictureLink: true, viewer: mod, user: { ...user, deletedAt: new Date() } },
    ],
  ])('%s keeps the profile link', (_, args) => {
    expect(modPictureIdOf(args)).toBeUndefined();
  });
});
