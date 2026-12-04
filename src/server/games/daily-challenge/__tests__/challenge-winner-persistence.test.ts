import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
const mockDbReadQueryRaw = dbMock.dbRead.$queryRaw;
const mockDbWriteQueryRaw = dbMock.dbWrite.$queryRaw;

// `getExistingWinnersForRetry` must read the PRIMARY (P0-a). An empty result routes the completion
// into a fresh, non-deterministic LLM re-pick rather than aborting, so a replica that had not yet
// caught up would hand back "no winners" for a challenge that already has (already paid) winners.
// Conflict resolution on the winner insert (P0-b) is covered against real SQL in
// challenge-completion-recovery.pglite.test.ts.

const { getExistingWinnersForRetry } = await import(
  '~/server/games/daily-challenge/challenge-helpers'
);

beforeEach(() => {
  vi.clearAllMocks();
  mockDbReadQueryRaw.mockResolvedValue([]);
  mockDbWriteQueryRaw.mockResolvedValue([]);
});

describe('getExistingWinnersForRetry (P0-a)', () => {
  it('reads the primary, not a replica', async () => {
    const rows = [
      { userId: 100, imageId: 1, place: 1, buzzAwarded: 500, pointsAwarded: 10, reason: 'r' },
    ];
    mockDbWriteQueryRaw.mockResolvedValue(rows);

    await expect(getExistingWinnersForRetry(69)).resolves.toEqual(rows);

    expect(mockDbWriteQueryRaw).toHaveBeenCalledTimes(1);
    // A replica read here is the failure mode: stale "no winners" routes into a fresh re-pick.
    expect(mockDbReadQueryRaw).not.toHaveBeenCalled();
  });

  it('passes the challengeId to the query', async () => {
    await getExistingWinnersForRetry(1234);
    // Tagged-template call: (strings, ...values) — the challengeId is the only interpolated value.
    expect(mockDbWriteQueryRaw.mock.calls[0][1]).toBe(1234);
  });
});
