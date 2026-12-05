import { describe, expect, it } from 'vitest';
import { hideForBannedOwner } from '~/shared/utils/banned-profile';

// banned-profile policy: a banned account's profile text and announcements are hidden from everyone but the owner and moderators; their media stays.
describe('hideForBannedOwner', () => {
  const bannedAt = new Date('2026-01-01');

  it('hides a banned user’s text from other visitors', () => {
    expect(hideForBannedOwner({ bannedAt, isOwner: false })).toBe(true);
    expect(hideForBannedOwner({ bannedAt, isOwner: false, isModerator: false })).toBe(true);
  });

  it('shows it to the user themself and to moderators', () => {
    expect(hideForBannedOwner({ bannedAt, isOwner: true })).toBe(false);
    expect(hideForBannedOwner({ bannedAt, isOwner: false, isModerator: true })).toBe(false);
  });

  it('hides nothing for a user who is not banned', () => {
    expect(hideForBannedOwner({ bannedAt: null, isOwner: false })).toBe(false);
    expect(hideForBannedOwner({ isOwner: false })).toBe(false);
  });
});
