/**
 * The App Storage writes cutover decision (`app-data-writes-routing.ts`): `appData` is present only
 * when every condition holds, and each one flipped ALONE makes the key absent. Driven through
 * `resolveAppDataInit` with the URL and the flag passed in.
 *
 * Fixture values are pairwise distinct, and the flag answers `true` only for the exact entity and
 * blockId, so a transposed argument reads as off.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  isAppDataWritesViaServiceOn,
  resolveAppDataInit,
  type AppDataInitInput,
} from '~/server/services/apps/app-data-writes-routing';

const URL_OK = 'https://records.example.test/v2';
const APP_BLOCK_ID = 'apb_marigold_4410';
const BLOCK_ID = 'kestrel-notes';

/** An approved manifest with storage and a WRITE hook, but no read hook. */
const UNHOOKED_MANIFEST = {
  scopes: ['apps:storage'],
  storage: {
    collections: {
      notes: { visibility: 'private' },
      board: {
        visibility: 'shared',
        write: 'own',
        hook: { file: 'hooks/board-write.js', sha256: 'e1'.repeat(32) },
      },
    },
  },
};
/** The same manifest with a `readHook` on one collection (`board`, not the first declared). */
const READ_HOOKED_MANIFEST = {
  ...UNHOOKED_MANIFEST,
  storage: {
    collections: {
      ...UNHOOKED_MANIFEST.storage.collections,
      board: {
        ...UNHOOKED_MANIFEST.storage.collections.board,
        readHook: { file: 'hooks/board-read.js', sha256: 'f2'.repeat(32) },
      },
    },
  },
};

const ALL_HOLD: AppDataInitInput = {
  entityType: 'none',
  devTunnel: false,
  tokenKind: 'block',
  appBlockId: APP_BLOCK_ID,
  blockId: BLOCK_ID,
  manifest: UNHOOKED_MANIFEST,
};

function deps(over: { url?: string | undefined; flag?: boolean } = {}) {
  const url = 'url' in over ? over.url : URL_OK;
  const flagOn = over.flag ?? true;
  const enabled = vi.fn(
    async (appBlockId: string, blockId: string) =>
      flagOn && appBlockId === APP_BLOCK_ID && blockId === BLOCK_ID
  );
  const sourceManifests = vi.fn(async (): Promise<ReadonlyMap<string, unknown>> => new Map());
  return { url: () => url, enabled, sourceManifests };
}

describe('resolveAppDataInit', () => {
  it('every condition holds: exactly { appData: { url, slug: blockId } }', async () => {
    const d = deps();
    expect(await resolveAppDataInit(ALL_HOLD, d)).toEqual({
      appData: { url: URL_OK, slug: BLOCK_ID },
    });
    expect(d.enabled).toHaveBeenCalledWith(APP_BLOCK_ID, BLOCK_ID);
  });

  it('the answer carries the URL it was given, not a constant', async () => {
    const other = 'https://elsewhere.example.test';
    expect(await resolveAppDataInit(ALL_HOLD, deps({ url: other }))).toEqual({
      appData: { url: other, slug: BLOCK_ID },
    });
  });

  const flippedAlone: [string, AppDataInitInput, ReturnType<typeof deps>][] = [
    ['flag off for the app', ALL_HOLD, deps({ flag: false })],
    ['URL unset', ALL_HOLD, deps({ url: undefined })],
    ['a dev-tunnel token', { ...ALL_HOLD, devTunnel: true }, deps()],
    ['the model-slot path (not a page run)', { ...ALL_HOLD, entityType: 'model' }, deps()],
    ['an OAuth token', { ...ALL_HOLD, tokenKind: 'oauth' }, deps()],
    [
      '🔴 the approved manifest declares a readHook',
      { ...ALL_HOLD, manifest: READ_HOOKED_MANIFEST },
      deps(),
    ],
    [
      '🔴 the approved manifest declares a keyedBy "author" collection (the service has no author keys)',
      {
        ...ALL_HOLD,
        manifest: {
          ...UNHOOKED_MANIFEST,
          storage: {
            collections: {
              ...UNHOOKED_MANIFEST.storage.collections,
              clips: { visibility: 'shared', write: 'own', keyedBy: 'author', showAuthor: true },
            },
          },
        },
      },
      deps(),
    ],
  ];
  it.each(flippedAlone)('%s: the key is ABSENT', async (_name, input, d) => {
    const out = await resolveAppDataInit(input, d);
    expect(out).toEqual({});
    expect(Object.keys(out)).toEqual([]);
  });

  it('a condition other than the flag fails: the flag is never read', async () => {
    for (const input of [
      { ...ALL_HOLD, devTunnel: true },
      { ...ALL_HOLD, entityType: 'model' as const },
      { ...ALL_HOLD, tokenKind: 'oauth' as const },
      { ...ALL_HOLD, manifest: READ_HOOKED_MANIFEST },
    ]) {
      const d = deps();
      await resolveAppDataInit(input, d);
      expect(d.enabled).not.toHaveBeenCalled();
    }
    const unset = deps({ url: undefined });
    await resolveAppDataInit(ALL_HOLD, unset);
    expect(unset.enabled).not.toHaveBeenCalled();
  });

  it.each([
    'http://records.example.test/v2',
    'https://user:pw@records.example.test/v2',
    'https://records.example.test/v2?x=1',
    'https://records.example.test/v2?',
    'https://records.example.test/v2#frag',
    'not a url',
    '',
  ])('an invalid URL (%s): the key is absent', async (url) => {
    expect(await resolveAppDataInit(ALL_HOLD, deps({ url }))).toEqual({});
  });

  it.each(['Kestrel-Notes', '-kestrel', 'kestrel-', 'a'.repeat(65), 'kestrel_notes'])(
    'a blockId outside the service slug grammar (%s): the key is absent',
    async (blockId) => {
      const d = { ...deps(), enabled: async () => true };
      expect(await resolveAppDataInit({ ...ALL_HOLD, blockId }, d)).toEqual({});
    }
  );
});

/**
 * Imports: an app that IMPORTS a read-hooked collection must stay on the site's path too, since
 * the service refuses every keyed and shared read of it (`503 read_hooked`). The gate reads each
 * imported source's APPROVED manifest, by blockId, for a `readHook` on an imported collection.
 */
describe('resolveAppDataInit: imported source collections', () => {
  const SOURCE = 'osprey-ledger';
  const OTHER_SOURCE = 'plover-cards';
  const importing = (imports: unknown): AppDataInitInput => ({
    ...ALL_HOLD,
    manifest: {
      ...UNHOOKED_MANIFEST,
      scopes: ['apps:storage', 'apps:storage:import'],
      storage: { ...UNHOOKED_MANIFEST.storage, imports },
    },
  });
  /** Each source's approved manifest, keyed by blockId; a source not in the map has no row. */
  function depsWith(sources: Record<string, unknown>) {
    const d = deps();
    const sourceManifests = vi.fn(async (blockIds: readonly string[]) => {
      const out = new Map<string, unknown>();
      for (const id of blockIds) if (id in sources) out.set(id, sources[id]);
      return out;
    });
    return { ...d, sourceManifests };
  }

  it('🔴 an imported collection whose source declares a readHook: the key is ABSENT', async () => {
    const d = depsWith({ [SOURCE]: READ_HOOKED_MANIFEST });
    const out = await resolveAppDataInit(
      importing([{ from: SOURCE, collections: ['board'], access: 'read' }]),
      d
    );
    expect(out).toEqual({});
    expect(d.sourceManifests).toHaveBeenCalledWith([SOURCE]);
  });

  it('🔴 the hooked source is the SECOND import: the key is ABSENT', async () => {
    const d = depsWith({ [OTHER_SOURCE]: UNHOOKED_MANIFEST, [SOURCE]: READ_HOOKED_MANIFEST });
    const out = await resolveAppDataInit(
      importing([
        { from: OTHER_SOURCE, collections: ['notes'], access: 'read' },
        { from: SOURCE, collections: ['notes', 'board'], access: 'readwrite' },
      ]),
      d
    );
    expect(out).toEqual({});
  });

  const AUTHOR_SOURCE = {
    ...UNHOOKED_MANIFEST,
    storage: {
      collections: {
        ...UNHOOKED_MANIFEST.storage.collections,
        clips: { visibility: 'shared', write: 'own', keyedBy: 'author', showAuthor: true },
      },
    },
  };

  it('🔴 an imported collection that is keyedBy "author" in its source: the key is ABSENT', async () => {
    const d = depsWith({ [SOURCE]: AUTHOR_SOURCE });
    expect(
      await resolveAppDataInit(
        importing([{ from: SOURCE, collections: ['clips'], access: 'readwrite' }]),
        d
      )
    ).toEqual({});
  });

  it('an author-keyed source collection that is NOT imported: { url, slug }', async () => {
    const d = depsWith({ [SOURCE]: AUTHOR_SOURCE });
    expect(
      await resolveAppDataInit(
        importing([{ from: SOURCE, collections: ['notes'], access: 'read' }]),
        d
      )
    ).toEqual({ appData: { url: URL_OK, slug: BLOCK_ID } });
  });

  it('a hooked source whose hooked collection is NOT imported: { url, slug }', async () => {
    const d = depsWith({ [SOURCE]: READ_HOOKED_MANIFEST });
    expect(
      await resolveAppDataInit(
        importing([{ from: SOURCE, collections: ['notes'], access: 'read' }]),
        d
      )
    ).toEqual({ appData: { url: URL_OK, slug: BLOCK_ID } });
  });

  it('imports of unhooked sources, or of a source with no row: { url, slug }', async () => {
    const d = depsWith({ [SOURCE]: UNHOOKED_MANIFEST });
    expect(
      await resolveAppDataInit(
        importing([
          { from: SOURCE, collections: ['board'], access: 'read' },
          { from: OTHER_SOURCE, collections: ['board'], access: 'read' },
        ]),
        d
      )
    ).toEqual({ appData: { url: URL_OK, slug: BLOCK_ID } });
  });

  it('the source lookup fails: the key is ABSENT (fail closed: the site path serves everything)', async () => {
    const d = {
      ...deps(),
      sourceManifests: vi.fn(async () => {
        throw new Error('database unavailable');
      }),
    };
    expect(
      await resolveAppDataInit(
        importing([{ from: SOURCE, collections: ['board'], access: 'read' }]),
        d
      )
    ).toEqual({});
  });

  it('an import entry whose collections are not a list: any readHook of that source counts', async () => {
    const d = depsWith({ [SOURCE]: READ_HOOKED_MANIFEST });
    expect(await resolveAppDataInit(importing([{ from: SOURCE, access: 'read' }]), d)).toEqual({});
  });

  it('🔴 an import entry whose collections are not a list: an author-keyed source counts', async () => {
    const d = depsWith({ [SOURCE]: AUTHOR_SOURCE });
    expect(await resolveAppDataInit(importing([{ from: SOURCE, access: 'read' }]), d)).toEqual({});
  });

  it('no imports: the source lookup is never made', async () => {
    const d = depsWith({});
    expect(await resolveAppDataInit(ALL_HOLD, d)).toEqual({
      appData: { url: URL_OK, slug: BLOCK_ID },
    });
    expect(d.sourceManifests).not.toHaveBeenCalled();
  });

  it('flag off: the source lookup is never made (the database is read only for a flagged app)', async () => {
    const d = {
      ...depsWith({ [SOURCE]: READ_HOOKED_MANIFEST }),
      enabled: vi.fn(async () => false),
    };
    expect(
      await resolveAppDataInit(
        importing([{ from: SOURCE, collections: ['board'], access: 'read' }]),
        d
      )
    ).toEqual({});
    expect(d.sourceManifests).not.toHaveBeenCalled();
  });
});

describe('isAppDataWritesViaServiceOn: fail-closed and silent', () => {
  const FLAG = 'app-data-writes-via-service';

  it('reads the flag per app: entity = the app block id, context { blockId }', async () => {
    const read = vi.fn(async () => true);
    expect(
      await isAppDataWritesViaServiceOn(APP_BLOCK_ID, BLOCK_ID, { override: () => undefined, read })
    ).toBe(true);
    expect(read).toHaveBeenCalledWith(FLAG, APP_BLOCK_ID, { blockId: BLOCK_ID });
  });

  it('a read that throws is off, not an error', async () => {
    const read = vi.fn(async () => {
      throw new Error('Flag not found');
    });
    expect(
      await isAppDataWritesViaServiceOn(APP_BLOCK_ID, BLOCK_ID, { override: () => undefined, read })
    ).toBe(false);
  });

  it('a read answering false is off', async () => {
    expect(
      await isAppDataWritesViaServiceOn(APP_BLOCK_ID, BLOCK_ID, {
        override: () => undefined,
        read: async () => false,
      })
    ).toBe(false);
  });

  it('a local override wins, and the flag is not read', async () => {
    const read = vi.fn(async () => false);
    const override = (flag: string) => (flag === FLAG ? 'on' : undefined);
    expect(await isAppDataWritesViaServiceOn(APP_BLOCK_ID, BLOCK_ID, { override, read })).toBe(
      true
    );
    expect(read).not.toHaveBeenCalled();
    expect(
      await isAppDataWritesViaServiceOn(APP_BLOCK_ID, BLOCK_ID, {
        override: () => 'off',
        read: async () => true,
      })
    ).toBe(false);
  });
});

describe('the flag key', () => {
  it('is the registered FLIPT_FEATURE_FLAGS key', async () => {
    const { FLIPT_FEATURE_FLAGS } = await import('~/server/flipt/client');
    const { APP_DATA_WRITES_VIA_SERVICE_FLAG } = await import(
      '~/server/services/apps/app-data-writes-routing'
    );
    expect(FLIPT_FEATURE_FLAGS.APP_DATA_WRITES_VIA_SERVICE).toBe('app-data-writes-via-service');
    expect(APP_DATA_WRITES_VIA_SERVICE_FLAG).toBe(FLIPT_FEATURE_FLAGS.APP_DATA_WRITES_VIA_SERVICE);
  });
});
