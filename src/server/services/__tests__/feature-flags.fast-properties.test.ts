import v8 from 'node:v8';
import type { NextApiRequest } from 'next';
import { describe, expect, it, vi } from 'vitest';
import type * as FliptClientModule from '~/server/flipt/client';

/**
 * Both whole-registry caches hand out a spread copy of the object they store, on every hit.
 * Built by one keyed store per flag, an object past about a dozen properties is a dictionary
 * unless V8 already holds the map chain for that exact key sequence, which a spread copy of the
 * same keys builds. So the dictionary appears on a COLD build, and a stored one is spread for as
 * long as it is kept; spreading a dictionary is the slow path, many times the cost of copying a
 * fast-properties object of the same keys.
 *
 * Its own file on purpose: under `forks` + `isolate`, a file runs in a fresh process, and the
 * check below must be the first flag object this process builds. In a file that read flags
 * earlier it passes whether or not the stored object is normalised.
 */

// Flipt answers nothing, so every flag takes its static rule: no connection, the same keys each run.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClientModule>()),
  isFliptSync: () => null,
  ensureFliptInitialized: async () => undefined,
}));

import { computeFeatureFlagsForTests } from '../feature-flags.service';

describe('the stored whole-registry result', () => {
  it('is a fast-properties object on a cold build, so each hit copies it cheaply', () => {
    v8.setFlagsFromString('--allow-natives-syntax');
    const hasFastProperties = new Function('o', 'return %HasFastProperties(o)') as (
      o: object
    ) => boolean;

    // FIRST: nothing in this process has built these keys yet.
    const req = {
      headers: { host: 'civitai.com', 'cf-ipcountry': 'US' },
    } as unknown as NextApiRequest;
    const stored = computeFeatureFlagsForTests({ req });

    // Control: the probe tells a keyed-store dictionary from its spread copy.
    const dictionary: Record<string, boolean> = {};
    for (let i = 0; i < 64; i++) dictionary[`control${i}`] = true;
    expect(hasFastProperties(dictionary)).toBe(false);
    expect(hasFastProperties({ ...dictionary })).toBe(true);

    // Enough flags that a cold keyed-store build has left fast mode.
    expect(Object.keys(stored).length).toBeGreaterThan(20);
    expect(hasFastProperties(stored)).toBe(true);
  });
});
