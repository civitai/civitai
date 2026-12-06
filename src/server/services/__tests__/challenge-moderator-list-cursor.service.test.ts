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

  it('keeps the page-boundary row: the cursor row sorts at or after its own position', () => {
    // Rows in ORDER BY startsAt DESC, id DESC order; the page ends before row id 9.
    const rows = [
      { id: 5, startsAt: new Date('2026-03-02T00:00:00.000Z') },
      { id: 9, startsAt: new Date('2026-03-01T00:00:00.000Z') },
      { id: 3, startsAt: new Date('2026-03-01T00:00:00.000Z') },
      { id: 20, startsAt: new Date('2026-02-01T00:00:00.000Z') },
    ];
    const cursor = parseModeratorChallengeCursor(buildModeratorChallengeCursor(rows[1]))!;
    // Same predicate as the service: startsAt < cursor OR (startsAt = cursor AND id <= cursor.id)
    const next = rows.filter(
      (r) =>
        r.startsAt < cursor.startsAt ||
        (r.startsAt.getTime() === cursor.startsAt.getTime() && r.id <= cursor.id)
    );
    expect(next.map((r) => r.id)).toEqual([9, 3, 20]);
  });
});
