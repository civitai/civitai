import { readFileSync } from 'fs';
import path from 'path';
import { Registry } from 'prom-client';
import { describe, expect, it } from 'vitest';
import { resolveFromCatalog } from '~/server/registry-adapter/doc-streams';
import type { CatalogApp } from '~/server/registry-adapter/entities';
import { createReadHookedMetrics } from '~/server/registry-adapter/read-hooked';
import {
  APP_STORAGE_ALL_FEATURES_ON,
  APP_STORAGE_ENABLED_FEATURES,
  manifestDeclaresReadHook,
  parseManifestStorage,
} from '~/shared/constants/block-storage.constants';

/**
 * THE READ-HOOKED RULE (`manifestDeclaresReadHook`) every reader off the site shares, the adapter's
 * counter, the registry export's second guard, and the seam: which feeds `main.ts` hands the counter.
 * The feeds' own ends are pinned in their suites (`private-feed.test.ts`, `level-feed.test.ts`,
 * `viewer-feed.test.ts`).
 */

const READ_HOOK = { file: 'hooks/tally-view.js', sha256: '3a'.repeat(32) };
const manifest = (collections: Record<string, unknown>) => ({
  blockId: 'tally-desk-19',
  storage: { collections },
});

describe('manifestDeclaresReadHook', () => {
  it('names the collection whose declaration carries a readHook, and no other', () => {
    const m = manifest({
      ledger: { visibility: 'private' },
      board: { visibility: 'shared', write: 'own', readHook: READ_HOOK },
    });
    expect(manifestDeclaresReadHook(m, 'board')).toBe(true);
    expect(manifestDeclaresReadHook(m, 'ledger')).toBe(false);
    expect(manifestDeclaresReadHook(m, 'missing')).toBe(false);
    // Any collection: true when one of them is hooked, whichever position it holds.
    expect(manifestDeclaresReadHook(m)).toBe(true);
  });

  it('a write hook is not a read hook', () => {
    const m = manifest({ board: { visibility: 'shared', write: 'own', hook: READ_HOOK } });
    expect(manifestDeclaresReadHook(m, 'board')).toBe(false);
    expect(manifestDeclaresReadHook(m)).toBe(false);
  });

  it('🔴 reads the RAW key: a readHook the parser drops (registry beside it, a bad value, the switch off) still counts', () => {
    const withRegistry = manifest({
      board: { visibility: 'shared', write: 'own', registry: 'public', readHook: READ_HOOK },
    });
    // The parser refuses it, so its declaration reads as unhooked (all-or-nothing: no collections).
    expect(parseManifestStorage(withRegistry, APP_STORAGE_ALL_FEATURES_ON).errors).not.toEqual([]);
    expect(manifestDeclaresReadHook(withRegistry, 'board')).toBe(true);
    const badValue = manifest({ board: { visibility: 'private', readHook: 'not-an-object' } });
    expect(manifestDeclaresReadHook(badValue, 'board')).toBe(true);
    const valid = manifest({ board: { visibility: 'private', readHook: READ_HOOK } });
    expect(APP_STORAGE_ENABLED_FEATURES.readHooks).toBe(false);
    expect(parseManifestStorage(valid).errors).not.toEqual([]);
    expect(manifestDeclaresReadHook(valid, 'board')).toBe(true);
  });

  it('no storage, no collections, or not a manifest: nothing is hooked', () => {
    for (const m of [null, undefined, 'x', [], {}, { storage: null }, { storage: {} }]) {
      expect(manifestDeclaresReadHook(m)).toBe(false);
      expect(manifestDeclaresReadHook(m, 'board')).toBe(false);
    }
    expect(manifestDeclaresReadHook({ storage: { collections: [] } }, '0')).toBe(false);
  });

  it('an inherited property is not a declared collection', () => {
    const m = manifest({ board: { visibility: 'private' } });
    expect(manifestDeclaresReadHook(m, 'toString')).toBe(false);
    expect(manifestDeclaresReadHook(m, '__proto__')).toBe(false);
  });
});

describe('registry_adapter_read_hooked_ends_total', () => {
  it('one series per feed from the start, counted by the feed told', async () => {
    const registry = new Registry();
    const { onReadHooked } = createReadHookedMetrics(registry);
    onReadHooked('import');
    onReadHooked('import');
    onReadHooked('level');
    const [metric] = (await registry.getMetricsAsJSON()).filter(
      (m) => m.name === 'registry_adapter_read_hooked_ends_total'
    );
    expect(Object.fromEntries(metric.values.map((v) => [String(v.labels.feed), v.value]))).toEqual({
      private: 0,
      import: 2,
      level: 1,
      viewer: 0,
    });
  });
});

describe('the registry export resolves no read-hooked collection', () => {
  const app = (collections: Record<string, unknown>): CatalogApp => ({
    listing: {
      slug: 'tally-desk-19',
      kind: 'onsite',
      name: 'Tally Desk',
      tagline: null,
      category: null,
      contentRating: 'pg',
      iconUrl: null,
      creatorUsername: null,
      externalUrl: null,
      sourceRepoUrl: null,
      forkOf: null,
    },
    block: {
      id: 'ab_tally_64',
      blockId: 'tally-desk-19',
      version: '1.0.0',
      status: 'approved',
      contentRating: 'pg',
      manifest: manifest(collections),
    },
    approved: [],
  });
  const resolve = (a: CatalogApp) =>
    resolveFromCatalog(
      async () => [a],
      { ...APP_STORAGE_ENABLED_FEATURES, registryExport: true },
      { requireDocLevels: false }
    )('urn:schema:apps.civitai.com:tally-desk-19/board@v1');
  const exported = { visibility: 'shared', write: 'own', registry: 'public' };

  it('positive control: the exported collection without a hook resolves', async () => {
    expect((await resolve(app({ board: exported })))?.collection).toBe('board');
  });

  // INVARIANT GUARD, not regression coverage: submit and the parser already refuse readHook beside
  // registry (the parse is all-or-nothing, so such a manifest exports nothing), so this stays null
  // with or without the export's own `manifestDeclaresReadHook` check. It pins the outcome.
  it('INVARIANT GUARD: an exported collection declaring a readHook resolves to nothing', async () => {
    expect(await resolve(app({ board: { ...exported, readHook: READ_HOOK } }))).toBeNull();
  });
});

/**
 * The seam: each feed that can end a stream `read_hooked` is handed the counter in `main.ts`. A
 * ledger: a feed added or dropped fails.
 */
describe('main.ts hands the read-hooked counter to every document feed that ends one', () => {
  const main = readFileSync(path.resolve(__dirname, '../main.ts'), 'utf8');

  it('🔴 exactly the private, level and per-viewer feeds', () => {
    // Each feed's options object: from its call to the first `})` (none of them nests one).
    const calls = [...main.matchAll(/\b(create\w+Feed)\(\{/g)].map((m) => ({
      feed: m[1],
      options: main.slice(m.index ?? 0, main.indexOf('})', m.index ?? 0)),
    }));
    expect(calls.map((c) => c.feed).sort()).toEqual([
      'createDocFeed',
      'createLevelFeed',
      'createPrivateDocFeed',
      'createViewerFeed',
    ]);
    const fed = calls
      .filter((c) => /^\s+onReadHooked,$/m.test(c.options))
      .map((c) => c.feed)
      .sort();
    expect(fed).toEqual(['createLevelFeed', 'createPrivateDocFeed', 'createViewerFeed']);
    expect([...main.matchAll(/^\s+onReadHooked,$/gm)]).toHaveLength(3);
    expect(main).toMatch(/const \{ onReadHooked \} = createReadHookedMetrics\(metricsRegistry\);/);
  });
});
