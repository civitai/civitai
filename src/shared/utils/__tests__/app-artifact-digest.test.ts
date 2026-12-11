import { describe, expect, it } from 'vitest';

import {
  appendBuildDigest,
  BUILD_DIGESTS_MAX,
  carriedBuildDigests,
  compareArtifactDigests,
  isNondeterministicBuild,
  parseArtifactDigest,
  shortArtifactDigest,
  type BuildDigestEntry,
} from '~/shared/utils/app-artifact-digest';

// Pairwise-distinct digests and commits, none equal to any constant the module names.
const D1 = `sha256:${'1'.repeat(64)}`;
const D2 = `sha256:${'2'.repeat(64)}`;
const D3 = `sha256:${'3'.repeat(64)}`;
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const entry = (sha: string, digest: string, at = '2026-12-10T00:00:00.000Z'): BuildDigestEntry => ({
  sha,
  digest,
  at,
});

describe('parseArtifactDigest: a malformed value reads as "no digest", never an error', () => {
  it('accepts exactly sha256: + 64 lowercase hex', () => {
    expect(parseArtifactDigest(D1)).toBe(D1);
  });
  it.each([
    ['uppercase hex', `sha256:${'A'.repeat(64)}`],
    ['63 hex', `sha256:${'1'.repeat(63)}`],
    ['65 hex', `sha256:${'1'.repeat(65)}`],
    ['no prefix', '1'.repeat(64)],
    ['another algorithm', `sha512:${'1'.repeat(64)}`],
    ['trailing newline', `${D1}\n`],
    ['a number', 42],
    ['null', null],
    ['an object', { digest: D1 }],
  ])('rejects %s', (_label, value) => {
    expect(parseArtifactDigest(value)).toBeNull();
  });
});

describe('isNondeterministicBuild', () => {
  it('flags two builds of the SAME commit with DIFFERENT digests', () => {
    expect(isNondeterministicBuild([entry(SHA_A, D1), entry(SHA_A, D2)])).toBe(true);
  });
  it('does NOT flag different commits with different digests', () => {
    expect(isNondeterministicBuild([entry(SHA_A, D1), entry(SHA_B, D2)])).toBe(false);
  });
  it('does NOT flag a rebuild that reproduced the same digest', () => {
    expect(isNondeterministicBuild([entry(SHA_A, D1), entry(SHA_A, D1)])).toBe(false);
  });
  it('finds a pair that is not adjacent', () => {
    expect(isNondeterministicBuild([entry(SHA_A, D1), entry(SHA_B, D2), entry(SHA_A, D3)])).toBe(
      true
    );
  });
});

describe('appendBuildDigest', () => {
  it('keeps the newest BUILD_DIGESTS_MAX (5) entries, oldest dropped', () => {
    expect(BUILD_DIGESTS_MAX).toBe(5);
    let detail: { buildDigests?: unknown; nondeterministicBuild?: unknown } = {};
    const shas = ['1', '2', '3', '4', '5', '6', '7'].map((c) => c.repeat(40));
    for (const sha of shas) detail = appendBuildDigest(detail, entry(sha, D1));
    expect((detail.buildDigests as BuildDigestEntry[]).map((e) => e.sha)).toEqual(shas.slice(2));
  });

  it('sets nondeterministicBuild on a second, different digest of one commit', () => {
    const first = appendBuildDigest({}, entry(SHA_A, D1));
    expect(first).toEqual({ buildDigests: [entry(SHA_A, D1)] });
    const second = appendBuildDigest(first, entry(SHA_A, D2));
    expect(second.nondeterministicBuild).toBe(true);
  });

  it('does not set it for a different commit', () => {
    const next = appendBuildDigest(appendBuildDigest({}, entry(SHA_A, D1)), entry(SHA_B, D2));
    expect(next).not.toHaveProperty('nondeterministicBuild');
  });

  it('keeps the warning once the differing entry has rotated out (sticky)', () => {
    let detail = appendBuildDigest(appendBuildDigest({}, entry(SHA_A, D1)), entry(SHA_A, D2));
    for (const c of ['3', '4', '5', '6', '7'])
      detail = appendBuildDigest(detail, entry(c.repeat(40), D3));
    expect((detail.buildDigests as BuildDigestEntry[]).some((e) => e.sha === SHA_A)).toBe(false);
    expect(detail.nondeterministicBuild).toBe(true);
  });

  it('compares with the stored pair when the detail lost its history (a teardown reset it)', () => {
    expect(appendBuildDigest({}, entry(SHA_A, D2), { sha: SHA_A, digest: D1 })).toMatchObject({
      nondeterministicBuild: true,
    });
    expect(appendBuildDigest({}, entry(SHA_A, D2), { sha: SHA_B, digest: D1 })).not.toHaveProperty(
      'nondeterministicBuild'
    );
    expect(appendBuildDigest({}, entry(SHA_A, D1), { sha: SHA_A, digest: D1 })).not.toHaveProperty(
      'nondeterministicBuild'
    );
  });

  it('drops malformed stored entries', () => {
    const next = appendBuildDigest(
      { buildDigests: [{ sha: 'nope', digest: D1, at: 'x' }, 'junk', entry(SHA_B, D3)] },
      entry(SHA_A, D1)
    );
    expect(next.buildDigests).toEqual([entry(SHA_B, D3), entry(SHA_A, D1)]);
  });
});

describe('carriedBuildDigests', () => {
  it('adds nothing for a detail without digest keys, so it is carried unchanged', () => {
    expect(carriedBuildDigests({ verifiedSha: SHA_A })).toEqual({});
  });
  it('carries the history and the warning', () => {
    expect(
      carriedBuildDigests({ buildDigests: [entry(SHA_A, D1)], nondeterministicBuild: true })
    ).toEqual({ buildDigests: [entry(SHA_A, D1)], nondeterministicBuild: true });
  });
});

describe('compareArtifactDigests (the shadow comparator)', () => {
  it('match when the live digest equals the approved one', () => {
    expect(compareArtifactDigests(D1, D1)).toBe('match');
  });
  it('mismatch when they differ in one hex digit', () => {
    const almost = `sha256:${'1'.repeat(63)}2`;
    expect(compareArtifactDigests(D1, almost)).toBe('mismatch');
  });
  it('mismatch when they share a long prefix (no prefix compare)', () => {
    const a = `sha256:${'1'.repeat(32)}${'2'.repeat(32)}`;
    const b = `sha256:${'1'.repeat(32)}${'3'.repeat(32)}`;
    expect(compareArtifactDigests(a, b)).toBe('mismatch');
  });
  it('no_reviewed_digest when nothing was approved, or the stored value is malformed', () => {
    expect(compareArtifactDigests(null, D1)).toBe('no_reviewed_digest');
    expect(compareArtifactDigests(undefined, D1)).toBe('no_reviewed_digest');
    expect(compareArtifactDigests('sha256:zz', D1)).toBe('no_reviewed_digest');
  });
});

describe('shortArtifactDigest', () => {
  it('shows the first 6 and last 4 hex', () => {
    expect(shortArtifactDigest(`sha256:abcdef${'0'.repeat(54)}1234`)).toBe('sha256:abcdef…1234');
  });
});
