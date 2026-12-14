import { afterEach, describe, expect, it, vi } from 'vitest';

import { nextBuildId } from '~/shared/utils/next-build-id.mjs';

/**
 * `next build` derives its build id from the commit (`SOURCE_COMMIT`) and the public env, so two
 * runs over the same inputs (two image variants, or a rebuild that reuses some cached layers) agree
 * on the `/_next/static/<id>/` manifest paths. Without a commit it must fall back to Next's random
 * id (`null`).
 *
 * The expected ids are literals computed outside the implementation:
 * `printf 'NEXT_PUBLIC_A=1\nNEXT_PUBLIC_B=2\n' | sha256sum | cut -c1-12` and so on, with every `a`
 * written as `x`.
 */

const COMMIT = '032071bbfa100ed311dc6c9e339194b05f366128';

describe('nextBuildId', () => {
  it('is the commit plus a digest of the NEXT_PUBLIC_* env, sorted by key', () => {
    expect(
      nextBuildId({
        SOURCE_COMMIT: COMMIT,
        NEXT_PUBLIC_B: '2',
        NEXT_PUBLIC_A: '1',
        SERVER_ONLY: 's',
      })
    ).toBe('032071bbfx100ed311dc6c9e339194b05f366128-2e9d7f0b1f46');
  });

  it('changes when a public value changes', () => {
    // Digest 2a7595f220a2 also checks that the `a` -> `x` mapping covers the digest, not just the commit.
    expect(nextBuildId({ SOURCE_COMMIT: COMMIT, NEXT_PUBLIC_A: '1', NEXT_PUBLIC_B: '3' })).toBe(
      '032071bbfx100ed311dc6c9e339194b05f366128-2x7595f220x2'
    );
  });

  it('ignores server-only env', () => {
    const a = nextBuildId({ SOURCE_COMMIT: COMMIT, SECRET: 'one' });
    const b = nextBuildId({ SOURCE_COMMIT: COMMIT, SECRET: 'two' });
    expect(a).toBe('032071bbfx100ed311dc6c9e339194b05f366128-e3b0c44298fc');
    expect(b).toBe(a);
  });

  it('never contains "ad" (Next re-rolls its own ids for ad blockers, not custom ones)', () => {
    const commit = 'ad0123456789abcdefad0123456789abcdefad01';
    const id = nextBuildId({ SOURCE_COMMIT: commit });
    expect(id).toBe('xd0123456789xbcdefxd0123456789xbcdefxd01-e3b0c44298fc');
    expect(id).not.toMatch(/ad/i);
  });

  it.each([undefined, '', '032071b', 'not-a-sha', `${COMMIT}0`])(
    'falls back to Next (null) for SOURCE_COMMIT=%j',
    (value) => {
      expect(nextBuildId({ SOURCE_COMMIT: value })).toBeNull();
    }
  );

  it('accepts an upper-case or padded commit as the same commit', () => {
    expect(nextBuildId({ SOURCE_COMMIT: ` ${COMMIT.toUpperCase()}\n` })).toBe(
      '032071bbfx100ed311dc6c9e339194b05f366128-e3b0c44298fc'
    );
  });
});

/**
 * The real `next.config.mjs` export, re-evaluated per case: a text scan would pass on a function
 * that never reaches the exported object (for example dropped by a config wrapper).
 */
describe('next.config.mjs generateBuildId', () => {
  async function loadBuildId(env: Record<string, string | undefined>) {
    vi.resetModules();
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) {
        vi.stubEnv(key, '');
        delete process.env[key];
      } else vi.stubEnv(key, value);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const config = (await import('../../next.config.mjs')).default as any;
    expect(typeof config.generateBuildId).toBe('function');
    return config.generateBuildId();
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is Next's random id (null) without a commit", async () => {
    expect(await loadBuildId({ SOURCE_COMMIT: undefined })).toBeNull();
  });

  it('is derived from the commit when one is passed', async () => {
    expect(await loadBuildId({ SOURCE_COMMIT: COMMIT })).toMatch(
      /^032071bbfx100ed311dc6c9e339194b05f366128-[0-9b-fx]{12}$/
    );
  });

  it('covers the public env the config itself inlines (AUTH_JWT_ISSUER -> NEXT_PUBLIC_AUTH_HUB_URL)', async () => {
    const base = { SOURCE_COMMIT: COMMIT, NEXT_PUBLIC_AUTH_HUB_URL: undefined };
    const one = await loadBuildId({ ...base, AUTH_JWT_ISSUER: 'https://one.example' });
    const two = await loadBuildId({ ...base, AUTH_JWT_ISSUER: 'https://two.example' });
    expect(one).not.toBeNull();
    expect(two).not.toBe(one);
  });
});
