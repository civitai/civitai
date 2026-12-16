import { describe, expect, it } from 'vitest';
import {
  disputableOutputs,
  generationDisputeRevocation,
  isDisputableBlockedReason,
  isGenerationDisputeRevoked,
  withinDisputeWindow,
} from '../generation-dispute';

const out = (id: string, blockedReason: string | null) => ({ id, blockedReason });

describe('what a dispute may cover', () => {
  it('takes only rating-driven blocks', () => {
    for (const code of [
      'MatureContent',
      'NsfwLevel',
      'siteRestricted',
      'canUpgrade',
      'nsfwCapped',
      'privateGen',
    ])
      expect(isDisputableBlockedReason(code)).toBe(true);
    for (const code of [
      'tos',
      'membershipRequired',
      'pendingRating',
      'ChildReference',
      'SomethingNew',
      null,
    ])
      expect(isDisputableBlockedReason(code)).toBe(false);
  });

  it('refuses a whole request with any child-safety block, even beside a disputable one', () => {
    expect(
      disputableOutputs([out('a', 'MatureContent'), out('b', 'Child Sexual - Anime')])
    ).toEqual({
      ok: false,
      reason: 'childSafety',
    });
    expect(disputableOutputs([out('a', 'tos'), out('b', null)])).toEqual({
      ok: false,
      reason: 'nothingDisputable',
    });
    expect(
      disputableOutputs([out('a', 'siteRestricted'), out('b', 'tos'), out('c', null)])
    ).toEqual({
      ok: true,
      outputs: [out('a', 'siteRestricted')],
    });
  });
});

describe('the dispute window', () => {
  const now = new Date('2026-12-16T00:00:00Z');
  it('is open for six months from the request, and closed after', () => {
    expect(withinDisputeWindow('2026-07-01T00:00:00Z', now)).toBe(true);
    expect(withinDisputeWindow('2026-06-01T00:00:00Z', now)).toBe(false);
    expect(withinDisputeWindow('not a date', now)).toBe(false);
  });
});

describe("a user's revoked disputes", () => {
  const now = new Date('2026-12-16T00:00:00Z');
  const meta = (revokedUntil: string) => ({
    generationDisputes: { revokedUntil, revokedById: 1, revokedAt: '2026-12-01T00:00:00Z' },
  });
  it('holds until revokedUntil, then lapses on its own', () => {
    expect(isGenerationDisputeRevoked(meta('2026-12-20T00:00:00Z'), now)).toBe(true);
    expect(isGenerationDisputeRevoked(meta('2026-12-15T00:00:00Z'), now)).toBe(false);
    expect(generationDisputeRevocation({}, now)).toBeNull();
    expect(generationDisputeRevocation(null, now)).toBeNull();
  });
});
