import { describe, it, expect } from 'vitest';
import {
  buildModeratorChallengeCursor,
  parseModeratorChallengeCursor,
} from '~/server/services/challenge-moderator-cursor';

// The moderator list is ordered by startsAt DESC, id DESC, so its cursor carries both values.
describe('moderator challenge cursor', () => {
  const first = { id: 9, startsAt: new Date('2026-03-01T00:00:00.000Z') };

  it('round-trips startsAt and id', () => {
    const cursor = buildModeratorChallengeCursor(first);
    expect(cursor).toBe('2026-03-01T00:00:00.000Z:9');
    expect(parseModeratorChallengeCursor(cursor)).toEqual(first);
  });

  it('ignores a missing or malformed cursor', () => {
    expect(parseModeratorChallengeCursor(undefined)).toBeNull();
    expect(parseModeratorChallengeCursor('12345')).toBeNull();
    expect(parseModeratorChallengeCursor('not-a-date:9')).toBeNull();
    expect(parseModeratorChallengeCursor('2026-03-01T00:00:00.000Z:abc')).toBeNull();
  });
});
