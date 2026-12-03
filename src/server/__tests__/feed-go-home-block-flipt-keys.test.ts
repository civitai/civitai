import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async () => false),
  isFliptSync: vi.fn(() => null),
  getFliptClientSync: vi.fn(() => null),
  ensureFliptInitialized: vi.fn(async () => undefined),
}));

import type * as FliptClient from '~/server/flipt/client';
import { featureFlagKeys, getFeatureFliptKey } from '~/server/services/feature-flags.service';

/**
 * feed-go decides a home block's `featureFlag` (canViewHomeBlock) with its own copy of
 * getFeatureFliptKey over featureFlagKeys: apps/feed-go/internal/homeblock/flipt_keys.json, written from
 * this registry by apps/feed-go/testdata/golden/gen-home-block-viewer.mjs. A flag added, renamed or
 * re-keyed here without regenerating it would make feed-go hand back (an unknown name) or, worse,
 * evaluate a stale key, so the copy must equal the registry.
 */
describe('feed-go home-block Flipt key table', () => {
  const copy = JSON.parse(
    readFileSync(join(process.cwd(), 'apps/feed-go/internal/homeblock/flipt_keys.json'), 'utf8')
  ) as Record<string, string>;

  it('equals featureFlags[key].fliptKey for every key that has one', () => {
    const registry: Record<string, string> = {};
    for (const k of featureFlagKeys) {
      const f = getFeatureFliptKey(k);
      if (f) registry[k] = f;
    }
    // Positive control: the registry has Flipt keys to compare.
    expect(Object.keys(registry).length).toBeGreaterThan(100);
    expect(copy).toEqual(registry);
  });
});
