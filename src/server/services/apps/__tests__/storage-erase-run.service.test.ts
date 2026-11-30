import { describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

/** Serve time, read fail-closed by the purge before every page: off unless a case sets it. */
const serveFlag = vi.hoisted(() => ({ value: false as boolean | null }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  readFliptBoolean: async (flag: string) =>
    flag === 'app-blocks-storage-serve-time' ? serveFlag.value : null,
}));
import type { MigrateDocumentsResult, MigrationDocStamp } from '~/server/services/apps/doc-store';
import type { DocCollection } from '~/server/services/apps/doc-store.types';
import {
  DocStoreError,
  DocStoreMigrationPendingError,
} from '~/server/services/apps/doc-store.types';
import type {
  EraseSkipCode,
  EraseTarget,
  StorageEraseRun,
} from '~/server/services/apps/storage-erase-run.service';
import {
  advanceStorageEraseRun,
  assertStorageEraseAllowed,
  eraseFromDocument,
  erasePlansOf,
  eraseTargetOf,
  pathStableSince,
} from '~/server/services/apps/storage-erase-run.service';
import type { CollectionMajors } from '~/server/services/apps/storage-schema-majors';
import { parseManifestStorage } from '~/shared/constants/block-storage.constants';

/**
 * App Storage ERASE: which stored documents lose an erased field (`eraseFromDocument`), the
 * target a run pages (`eraseTargetOf`), the run loop over a scripted store
 * (`advanceStorageEraseRun`), and the submit/approve gate (`assertStorageEraseAllowed`). The SQL
 * of the run table is exercised on a real database in `storage-erase-run.sql.test.ts`, and the
 * store's stamped paging in `doc-store.schema-major.pglite.test.ts`.
 *
 * Majors, stamps and times are pairwise distinct literals.
 */

const RECORDED_AT = new Date('2026-12-01T10:00:00.000Z');
const BEFORE = new Date('2026-11-20T08:00:00.000Z');
const AFTER = new Date('2026-12-03T12:00:00.000Z');

/** @v1 → @v2 renames `/old` to `/bio`; @v3 (the erasing major) erases `/bio`. */
const RENAMED_THEN_ERASED: CollectionMajors['migrations'] = [
  null,
  [{ op: 'rename', from: '/old', to: '/bio' }],
  [{ op: 'remove', path: '/bio' }],
];
/** @v1 → @v2 fills `/status`; @v3 erases `/bio`. Nothing before @v3 touches `/bio`. */
const DEFAULTED_THEN_ERASED: CollectionMajors['migrations'] = [
  null,
  [{ op: 'default', path: '/status', value: 'draft' }],
  [{ op: 'remove', path: '/bio' }],
];

function decide(
  data: Record<string, unknown>,
  stamp: { schemaMajor: number | null; updatedAt: Date },
  migrations: CollectionMajors['migrations'],
  paths: string[] = ['/bio']
) {
  const skips: EraseSkipCode[] = [];
  const out = eraseFromDocument({
    data,
    stamp,
    paths,
    migrations,
    erasingMajor: 3,
    recordedAt: RECORDED_AT,
    onSkip: (code) => skips.push(code),
  });
  return { out, skips };
}

describe('eraseFromDocument', () => {
  it('🔴 a value an earlier major renamed INTO the erased field, still stored under its older path, is reported moved_by_chain, never kept silently', () => {
    expect(
      decide(
        { old: 'secret', title: 'Reed' },
        { schemaMajor: 1, updatedAt: AFTER },
        RENAMED_THEN_ERASED
      )
    ).toEqual({ out: null, skips: ['moved_by_chain'] });
    // Unstamped and written before the run was recorded: the same.
    expect(
      decide({ old: 'secret' }, { schemaMajor: null, updatedAt: BEFORE }, RENAMED_THEN_ERASED)
    ).toEqual({ out: null, skips: ['moved_by_chain'] });
  });

  it('control: a body holding neither path, or one the rename does not reach, loses nothing and reports nothing', () => {
    expect(
      decide({ title: 'Reed' }, { schemaMajor: 1, updatedAt: AFTER }, RENAMED_THEN_ERASED)
    ).toEqual({ out: null, skips: [] });
    // Stamped at major 2 the rename is behind it: `old` is not the erased field there.
    expect(
      decide({ old: 'kept' }, { schemaMajor: 2, updatedAt: AFTER }, RENAMED_THEN_ERASED)
    ).toEqual({ out: null, skips: [] });
    // A default fills the erased path with the author's value, never a stored one.
    expect(
      decide({ title: 'Reed' }, { schemaMajor: 1, updatedAt: AFTER }, [
        null,
        [{ op: 'default', path: '/bio', value: 'x' }],
        [{ op: 'remove', path: '/bio' }],
      ])
    ).toEqual({ out: null, skips: [] });
  });

  it('🔴 deletes the erased field from a body stamped just below the erasing major, whatever its value', () => {
    expect(
      decide(
        { title: 'Reed', bio: 'Short' },
        { schemaMajor: 2, updatedAt: AFTER },
        RENAMED_THEN_ERASED
      )
    ).toEqual({ out: { title: 'Reed' }, skips: [] });
  });

  it('🔴 never deletes from a body stamped at or after the erasing major, and reports one still holding the field', () => {
    // A re-stamp by the in-place run and a new-schema write look alike: both are reported.
    for (const schemaMajor of [3, 4]) {
      expect(
        decide(
          { title: 'Reed', bio: 'Short' },
          { schemaMajor, updatedAt: BEFORE },
          RENAMED_THEN_ERASED
        )
      ).toEqual({ out: null, skips: ['restamped_holding'] });
    }
  });

  it('a body stamped at or after the erasing major without the field is unchanged and not a skip', () => {
    expect(
      decide({ title: 'Reed' }, { schemaMajor: 3, updatedAt: BEFORE }, RENAMED_THEN_ERASED)
    ).toEqual({ out: null, skips: [] });
  });

  it('🔴 skips a body stamped before a step that moved the erased path, rather than delete a wrong field', () => {
    // Stored under @v1, `bio` is not the field @v3 erases: @v2's rename would put `old` there.
    expect(
      decide(
        { old: 'Long', bio: 'Other' },
        { schemaMajor: 1, updatedAt: BEFORE },
        RENAMED_THEN_ERASED
      )
    ).toEqual({ out: null, skips: ['moved_by_chain'] });
  });

  it('🔴 an unstamped body last written before the run was recorded is erased when no step moved the path', () => {
    expect(
      decide(
        { bio: 'Short', title: 'Reed' },
        { schemaMajor: null, updatedAt: BEFORE },
        DEFAULTED_THEN_ERASED
      )
    ).toEqual({ out: { title: 'Reed' }, skips: [] });
    // At the recording instant itself: still before the approve's manifest write.
    expect(
      decide({ bio: 'Short' }, { schemaMajor: null, updatedAt: RECORDED_AT }, DEFAULTED_THEN_ERASED)
    ).toEqual({ out: {}, skips: [] });
  });

  it('🔴 an unstamped body written after the run was recorded has an unknown major: skipped', () => {
    expect(
      decide({ bio: 'Short' }, { schemaMajor: null, updatedAt: AFTER }, DEFAULTED_THEN_ERASED)
    ).toEqual({ out: null, skips: ['unknown_major'] });
  });

  it('an unstamped body is checked against every major from @v2: a move anywhere skips it', () => {
    expect(
      decide({ bio: 'Short' }, { schemaMajor: null, updatedAt: BEFORE }, RENAMED_THEN_ERASED)
    ).toEqual({ out: null, skips: ['moved_by_chain'] });
  });

  it('a body without the field is unchanged and not a skip', () => {
    expect(
      decide({ title: 'Reed' }, { schemaMajor: 1, updatedAt: AFTER }, RENAMED_THEN_ERASED)
    ).toEqual({
      out: null,
      skips: [],
    });
  });

  it('erases the fields it can place and skips only the one it cannot', () => {
    const migrations: CollectionMajors['migrations'] = [
      null,
      [{ op: 'rename', from: '/old', to: '/bio' }],
      [
        { op: 'remove', path: '/bio' },
        { op: 'remove', path: '/email' },
      ],
    ];
    expect(
      decide(
        { bio: 'Short', email: 'a@b.c', title: 'Reed' },
        { schemaMajor: 1, updatedAt: BEFORE },
        migrations,
        ['/bio', '/email']
      )
    ).toEqual({ out: { bio: 'Short', title: 'Reed' }, skips: ['moved_by_chain'] });
  });
});

describe('pathStableSince', () => {
  it('🔴 a step touching a parent of the path, or a field inside it, moves it too', () => {
    const parent: CollectionMajors['migrations'] = [
      null,
      [{ op: 'rename', from: '/meta', to: '/info' }],
    ];
    expect(pathStableSince(parent, '/meta/secret', 1, 3)).toBe(false);
    const inside: CollectionMajors['migrations'] = [
      null,
      [{ op: 'default', path: '/meta/x', value: 1 }],
    ];
    expect(pathStableSince(inside, '/meta', 1, 3)).toBe(false);
    // A sibling is not the path.
    const sibling: CollectionMajors['migrations'] = [null, [{ op: 'remove', path: '/metadata' }]];
    expect(pathStableSince(sibling, '/meta', 1, 3)).toBe(true);
  });
});

describe('erasePlansOf', () => {
  it('keeps each collection’s erase paths only', () => {
    const plans = new Map([
      [
        'cards',
        [
          { op: 'erase' as const, path: '/bio' },
          { op: 'remove' as const, path: '/legacy' },
          { op: 'erase' as const, path: '/email' },
        ],
      ],
      ['notes', [{ op: 'remove' as const, path: '/old' }]],
    ]);
    expect([...erasePlansOf(plans)]).toEqual([['cards', ['/bio', '/email']]]);
  });
});

describe('assertStorageEraseAllowed', () => {
  const ERASING = {
    storage: {
      collections: {
        cards: { visibility: 'private', migrations: [{ op: 'erase', path: '/bio' }] },
      },
    },
  };

  it('🔴 refuses a manifest that erases while erase is off for the app, naming each erased field', async () => {
    const isOn = vi.fn(async () => false);
    await expect(
      assertStorageEraseAllowed({ appBlockId: 'ab_ERASE_7', manifest: ERASING, isOn })
    ).rejects.toThrow(
      '"erase" migration ops are not available for this app yet: storage.collections.cards ("/bio"). Use "remove" instead, which covers the same changes and keeps the stored values unserved.'
    );
    expect(isOn).toHaveBeenCalledWith('ab_ERASE_7');
  });

  it('passes a manifest that erases once erase is on for the app', async () => {
    await expect(
      assertStorageEraseAllowed({
        appBlockId: 'ab_ERASE_7',
        manifest: ERASING,
        isOn: async () => true,
      })
    ).resolves.toBeUndefined();
  });

  it('🔴 refuses an erase that covers no breaking change too: the manifest would still carry it', async () => {
    // No earlier version, so the erase covers nothing and is in no plan; it is still declared.
    const manifest = {
      storage: {
        collections: {
          cards: { visibility: 'private', migrations: [{ op: 'erase', path: '/bio' }] },
          notes: { visibility: 'private', migrations: [{ op: 'remove', path: '/old' }] },
        },
      },
    };
    await expect(
      assertStorageEraseAllowed({
        appBlockId: 'ab_ERASE_7',
        manifest,
        isOn: async () => false,
      })
    ).rejects.toThrow(
      '"erase" migration ops are not available for this app yet: storage.collections.cards ("/bio"). Use "remove" instead, which covers the same changes and keeps the stored values unserved.'
    );
  });

  it('a manifest without an erase never reads the flag', async () => {
    const isOn = vi.fn(async () => false);
    await assertStorageEraseAllowed({
      appBlockId: 'ab_ERASE_7',
      manifest: {
        storage: {
          collections: {
            cards: { visibility: 'private', migrations: [{ op: 'remove', path: '/bio' }] },
          },
        },
      },
      isOn,
    });
    expect(isOn).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------

const cards = (schema: Record<string, unknown>, migrations?: unknown[]) => ({
  storage: {
    collections: {
      cards: { visibility: 'private', schema, ...(migrations ? { migrations } : {}) },
    },
  },
});
const V1 = cards({
  type: 'object',
  properties: { title: { type: 'string' }, bio: { type: 'string', maxLength: 500 } },
});
/** Narrows `bio` (500 → 100) and erases it. */
const V2 = cards(
  {
    type: 'object',
    properties: { title: { type: 'string' }, bio: { type: 'string', maxLength: 100 } },
  },
  [{ op: 'erase', path: '/bio' }]
);
const HISTORY = [
  { id: 'pubreq_E1', manifest: V1, reviewedAt: new Date('2026-10-01T00:00:00.000Z') },
  { id: 'pubreq_E2', manifest: V2, reviewedAt: new Date('2026-10-09T00:00:00.000Z') },
];

describe('eraseTargetOf', () => {
  it('🔴 the erasing major is the one its request minted, its remove step is there, and the collection carries no major', () => {
    const target = eraseTargetOf(
      { publishRequestId: 'pubreq_E2', collection: 'cards', paths: ['/bio'] },
      HISTORY,
      { manifest: V2, revision: null }
    );
    expect(target.kind).toBe('ready');
    const ready = target as Extract<EraseTarget, { kind: 'ready' }>;
    expect(ready.erasingMajor).toBe(2);
    expect(ready.majors.migrations).toEqual([null, [{ op: 'remove', path: '/bio' }]]);
    expect(ready.collection).toEqual({
      name: 'cards',
      config: parseManifestStorage(V2).collections.get('cards'),
    });
    expect(Object.hasOwn(ready.collection, 'schemaMajor')).toBe(false);
  });

  it('🔴 the history is cut at the enforced manifest’s revision (manifestHistoryAsOf)', () => {
    // E3 was approved after the head was read: counted, V2 → V1 → V2 reads as two extra mints.
    const later = [
      ...HISTORY,
      { id: 'pubreq_E3', manifest: V1, reviewedAt: new Date('2026-10-20T00:00:00.000Z') },
    ];
    const target = eraseTargetOf(
      { publishRequestId: 'pubreq_E2', collection: 'cards', paths: ['/bio'] },
      later,
      { manifest: V2, revision: '2026-10-10T00:00:00.000Z' }
    );
    expect(target.kind).toBe('ready');
    const ready = target as Extract<EraseTarget, { kind: 'ready' }>;
    expect(ready.majors.migrations).toEqual([null, [{ op: 'remove', path: '/bio' }]]);
  });

  it('🔴 fails closed when the erasing major carries no remove step for an erased path', () => {
    expect(
      eraseTargetOf(
        { publishRequestId: 'pubreq_E2', collection: 'cards', paths: ['/email'] },
        HISTORY,
        { manifest: V2, revision: null }
      )
    ).toEqual({
      kind: 'failed',
      reason: 'major 2 of collection cards carries no remove step for /email: nothing was erased',
    });
  });

  it('fails closed for a request the history does not declare the collection at', () => {
    expect(
      eraseTargetOf(
        { publishRequestId: 'pubreq_GONE', collection: 'cards', paths: ['/bio'] },
        HISTORY,
        { manifest: V2, revision: null }
      )
    ).toEqual({
      kind: 'failed',
      reason:
        'the approved history does not declare collection cards at publish request pubreq_GONE',
    });
  });
});

// ---------------------------------------------------------------------------------------------

const COLLECTION: DocCollection = {
  name: 'cards',
  config: parseManifestStorage(V2).collections.get('cards')!,
};
const READY: EraseTarget = {
  kind: 'ready',
  collection: COLLECTION,
  majors: {
    declared: true,
    majors: [undefined, undefined],
    migrations: [null, [{ op: 'remove', path: '/bio' }]],
  },
  erasingMajor: 2,
};

const run = (over: Partial<StorageEraseRun> = {}): StorageEraseRun => ({
  publishRequestId: 'pubreq_E2',
  collection: 'cards',
  appBlockId: 'ab_ERASE_7',
  paths: ['/bio'],
  createdAt: RECORDED_AT,
  status: 'running',
  cursor: null,
  scanned: 0,
  erased: 0,
  unchanged: 0,
  skipped: 0,
  failed: 0,
  failures: [],
  lastError: null,
  attempts: 0,
  claimToken: 'claim-9',
  ...over,
});

/** Erase on for the app (the run reads the flag before every page). */
const on = async () => true;
/** The cases that read the run as returned, not as persisted. */
const noPersist = async () => undefined;

type Doc = {
  key: string;
  data: Record<string, unknown>;
  stamp: Omit<MigrationDocStamp, 'key' | 'scopeUid'>;
  /** What the retry re-reads under its lock, when it differs from the first read. */
  retryData?: Record<string, unknown>;
};

/** A store that hands each document to the transform (one of them twice, as a lock-timeout retry). */
function scriptedStore(docs: Doc[], retryKey?: string) {
  const calls: unknown[][] = [];
  const store = {
    migrateDocuments: vi.fn(
      async (
        appId: string,
        coll: DocCollection,
        transform: (
          d: Record<string, unknown>,
          s?: MigrationDocStamp
        ) => Record<string, unknown> | null,
        opts: { stamped?: boolean } = {}
      ): Promise<MigrateDocumentsResult> => {
        calls.push([appId, coll, opts]);
        const result: MigrateDocumentsResult = {
          scanned: 0,
          migrated: 0,
          unchanged: 0,
          failed: 0,
          invalid: 0,
          failures: [],
          next: null,
        };
        for (const doc of docs) {
          const stamp = opts.stamped ? { ...doc.stamp, key: doc.key, scopeUid: 0 } : undefined;
          if (doc.key === retryKey) transform(doc.data, stamp);
          const next = transform(
            doc.key === retryKey ? doc.retryData ?? doc.data : doc.data,
            stamp
          );
          result.scanned += 1;
          if (next === null) result.unchanged += 1;
          else result.migrated += 1;
        }
        return result;
      }
    ),
  };
  return { store, calls };
}

describe('advanceStorageEraseRun', () => {
  it('🔴 a purged document with no stamp is stamped from its write BEFORE the purge (the backfill rule), never left to look newer', async () => {
    const { store, calls } = scriptedStore([
      { key: 'k1', data: { bio: 'Long' }, stamp: { schemaMajor: null, updatedAt: BEFORE } },
    ]);
    const restampFor = vi.fn(
      async () => (stamp: { updatedAt: Date }, before: object) =>
        stamp.updatedAt.getTime() === BEFORE.getTime() && 'bio' in before ? 61 : null
    );
    await advanceStorageEraseRun(run(), {
      store,
      load: async () => READY,
      isOn: on,
      restampFor,
      persist: noPersist,
    });
    expect(restampFor).toHaveBeenCalledWith('ab_ERASE_7', 'cards');
    const opts = calls[0][2] as {
      restamp: (s: { updatedAt: Date }, b: object) => number | null;
    };
    expect(opts.restamp({ updatedAt: BEFORE }, { bio: 'Long' })).toBe(61);
  });

  it('🔴 serve time on: the purge derives index rows from the served body at the current major', async () => {
    serveFlag.value = true;
    try {
      const { store, calls } = scriptedStore([
        { key: 'k1', data: { bio: 'Long' }, stamp: { schemaMajor: 1, updatedAt: BEFORE } },
      ]);
      await advanceStorageEraseRun(run(), {
        store,
        load: async () => ({ ...READY, currentMajor: 2 }),
        isOn: on,
        persist: noPersist,
      });
      const opts = calls[0][2] as { served?: { body: (d: object, s: number) => object } };
      expect(Object.keys(opts).sort()).toEqual(['after', 'limit', 'restamp', 'served', 'stamped']);
      // At major 2 the chain removes `bio`: the served body is what the index rows come from.
      expect(opts.served?.body({ bio: 'x', title: 'Reed' }, 1)).toEqual({ title: 'Reed' });
    } finally {
      serveFlag.value = false;
    }
  });

  it('🔴 serve time unreadable: the purge pauses before the page, pending, no attempt', async () => {
    serveFlag.value = null;
    try {
      const { store, calls } = scriptedStore([]);
      const left = await advanceStorageEraseRun(run(), {
        store,
        load: async () => READY,
        isOn: on,
        persist: noPersist,
      });
      expect(calls).toEqual([]);
      expect(left).toMatchObject({
        status: 'pending',
        lastError: 'paused: app-blocks-storage-serve-time could not be read',
        attempts: 0,
      });
    } finally {
      serveFlag.value = false;
    }
  });

  it('🔴 pages stamped, under a collection with no major, and counts each skipped document once', async () => {
    const { store, calls } = scriptedStore(
      [
        { key: 'k1', data: { bio: 'Long' }, stamp: { schemaMajor: 1, updatedAt: BEFORE } },
        { key: 'k2', data: { bio: 'New' }, stamp: { schemaMajor: null, updatedAt: AFTER } },
        { key: 'k3', data: { title: 'Reed' }, stamp: { schemaMajor: 1, updatedAt: BEFORE } },
      ],
      'k2'
    );
    const persisted: Array<[StorageEraseRun, boolean]> = [];
    const left = await advanceStorageEraseRun(run(), {
      store,
      load: async () => READY,
      isOn: on,
      persist: async (r, done) => void persisted.push([{ ...r }, done]),
    });
    expect(calls).toEqual([
      [
        'ab_ERASE_7',
        COLLECTION,
        { after: null, limit: 100, stamped: true, restamp: expect.any(Function) },
      ],
    ]);
    expect(persisted).toHaveLength(1);
    expect(persisted[0][1]).toBe(true);
    expect(left).toMatchObject({
      status: 'completed_with_failures',
      scanned: 3,
      erased: 1,
      unchanged: 2,
      skipped: 1,
      failed: 0,
      failures: [{ scopeUid: 0, key: 'k2', code: 'unknown_major' }],
      cursor: null,
      lastError: null,
    });
  });

  it('🔴 a skip the retried read no longer has is not counted', async () => {
    const { store } = scriptedStore(
      [
        {
          key: 'k2',
          data: { bio: 'New' },
          retryData: { title: 'Reed' },
          stamp: { schemaMajor: null, updatedAt: AFTER },
        },
      ],
      'k2'
    );
    const left = await advanceStorageEraseRun(run(), {
      store,
      load: async () => READY,
      isOn: on,
      persist: noPersist,
    });
    expect(left).toMatchObject({ status: 'completed', unchanged: 1, skipped: 0, failures: [] });
  });

  it('🔴 turning the flag off stops a claimed run before its next page, where it stopped', async () => {
    const flag = [true, false];
    const isOn = vi.fn(async () => flag.shift() ?? false);
    const store = {
      migrateDocuments: vi.fn(
        async (): Promise<MigrateDocumentsResult> => ({
          scanned: 100,
          migrated: 6,
          unchanged: 94,
          failed: 0,
          invalid: 0,
          failures: [],
          next: { scopeUid: 0, key: 'k100' },
        })
      ),
    };
    const left = await advanceStorageEraseRun(run(), {
      store,
      load: async () => READY,
      isOn,
      persist: noPersist,
    });
    expect(store.migrateDocuments).toHaveBeenCalledTimes(1);
    expect(isOn).toHaveBeenCalledTimes(2);
    expect(left).toMatchObject({
      status: 'pending',
      erased: 6,
      cursor: { scopeUid: 0, key: 'k100' },
      lastError: 'paused: erase is off for this app (app-blocks-storage-erase)',
    });
  });

  it('loads its target once per claim, however many pages it runs', async () => {
    const pages: MigrateDocumentsResult[] = [
      {
        scanned: 100,
        migrated: 1,
        unchanged: 99,
        failed: 0,
        invalid: 0,
        failures: [],
        next: { scopeUid: 0, key: 'k100' },
      },
      { scanned: 3, migrated: 2, unchanged: 1, failed: 0, invalid: 0, failures: [], next: null },
    ];
    const store = { migrateDocuments: vi.fn(async () => pages.shift()!) };
    const load = vi.fn(async () => READY);
    const left = await advanceStorageEraseRun(run(), { store, load, isOn: on, persist: noPersist });
    expect(store.migrateDocuments).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledTimes(1);
    expect(left).toMatchObject({ status: 'completed', scanned: 103, erased: 3 });
  });

  it('🔴 a re-stamped document still holding the field ends the run completed_with_failures, not completed', async () => {
    const { store } = scriptedStore([
      { key: 'k1', data: { bio: 'Long' }, stamp: { schemaMajor: 1, updatedAt: BEFORE } },
      { key: 'k9', data: { bio: 'Kept' }, stamp: { schemaMajor: 2, updatedAt: AFTER } },
    ]);
    const left = await advanceStorageEraseRun(run(), {
      store,
      load: async () => READY,
      isOn: on,
      persist: noPersist,
    });
    expect(left).toMatchObject({
      status: 'completed_with_failures',
      erased: 1,
      unchanged: 1,
      skipped: 1,
      failures: [{ scopeUid: 0, key: 'k9', code: 'restamped_holding' }],
    });
  });

  it('a run that erased everything it found completes', async () => {
    const { store } = scriptedStore([
      { key: 'k1', data: { bio: 'Long' }, stamp: { schemaMajor: 1, updatedAt: BEFORE } },
    ]);
    const left = await advanceStorageEraseRun(run(), {
      store,
      load: async () => READY,
      isOn: on,
      persist: noPersist,
    });
    expect(left).toMatchObject({ status: 'completed', erased: 1, skipped: 0 });
  });

  it('🔴 the schema_major column not applied, or the store off, waits without an attempt', async () => {
    for (const err of [
      new DocStoreMigrationPendingError('20261106130000_appdata_doc_schema_major.sql', 'no column'),
      new DocStoreError('storage_disabled', 'off'),
    ]) {
      const store = { migrateDocuments: vi.fn(async () => Promise.reject(err)) };
      const left = await advanceStorageEraseRun(run({ attempts: 2 }), {
        store,
        load: async () => READY,
        isOn: on,
        persist: noPersist,
      });
      expect(left).toMatchObject({ status: 'pending', attempts: 2 });
    }
  });

  it('any other page failure counts an attempt; the fifth leaves the run failed', async () => {
    const store = { migrateDocuments: vi.fn(async () => Promise.reject(new Error('boom'))) };
    await expect(
      advanceStorageEraseRun(run({ attempts: 1 }), {
        store,
        load: async () => READY,
        isOn: on,
        persist: noPersist,
      })
    ).rejects.toThrow('boom');
    const left = await advanceStorageEraseRun(run({ attempts: 4 }), {
      store,
      load: async () => READY,
      isOn: on,
      persist: noPersist,
    });
    expect(left).toMatchObject({
      status: 'failed',
      attempts: 5,
      lastError: 'gave up after 5 failed attempts: boom',
    });
  });

  it('a request not approved supersedes the run, a pending one waits, a failed target fails it, all without paging', async () => {
    const store = { migrateDocuments: vi.fn() };
    const cases: Array<[EraseTarget, string, string | null]> = [
      [{ kind: 'superseded' }, 'superseded', 'the publish request was not approved'],
      [{ kind: 'awaiting_approval' }, 'pending', null],
      [{ kind: 'failed', reason: 'no major' }, 'failed', 'no major'],
    ];
    for (const [target, status, lastError] of cases) {
      const left = await advanceStorageEraseRun(run(), {
        store,
        load: async () => target,
        isOn: on,
        persist: noPersist,
      });
      expect([left.status, left.lastError]).toEqual([status, lastError]);
    }
    expect(store.migrateDocuments).not.toHaveBeenCalled();
  });
});
