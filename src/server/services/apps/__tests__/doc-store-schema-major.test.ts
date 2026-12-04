import { describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type { ApprovedManifest } from '~/server/services/apps/storage-schema-majors';
import {
  approvedAsOf,
  createCollectionMajorsResolver,
  enforcedManifestOf,
  resolveSchemaMajor,
  resolveServedChain,
} from '~/server/services/apps/doc-store-schema-major';

/** The stamp half of the production resolver (`collectionMajors.schemaMajor`). */
const stampResolver = (deps: Parameters<typeof createCollectionMajorsResolver>[0]) =>
  createCollectionMajorsResolver(deps).schemaMajor;

/**
 * The store-side major resolver: which major a production write is stamped with, when it reads
 * the history again, and that a failure never refuses the write. (That it agrees with the registry
 * adapter is `storage-schema-majors.agreement.test.ts`.)
 */

type ReadApproved = Parameters<typeof createCollectionMajorsResolver>[0]['readApproved'];

const APP = 'ab_MAJOR_6101';
const OTHER_APP = 'ab_MAJOR_6202';
const obj = (properties: Record<string, unknown>) => ({ type: 'object', properties });
const S1 = obj({ title: { type: 'string', maxLength: 80 } });
const S2 = obj({ title: { type: 'string', maxLength: 300 } });
const manifest = (schema: unknown) => ({
  blockId: 'fern-board',
  storage: {
    collections: { cards: { visibility: 'private', schema }, notes: { visibility: 'private' } },
  },
});
const approved = (id: string, schema: unknown, day: number): ApprovedManifest => ({
  id,
  manifest: manifest(schema),
  reviewedAt: new Date(Date.UTC(2026, 9, day)),
});

/** A row revision (`app_blocks.updated_at`, as `enforcedManifestOf` gives it): noon of `day`. */
const rev = (day: number) => new Date(Date.UTC(2026, 9, day, 12)).toISOString();

/** The enforced manifest at a row revision. Default: after every approval these tests make. */
const head = (schema: unknown, revision: string | null = rev(20)) => ({
  manifest: manifest(schema),
  revision,
});

describe('createCollectionMajorsResolver: the write stamp', () => {
  it('is the collection’s current major; an undeclared collection has none', async () => {
    const resolve = stampResolver({
      readApproved: async () => [approved('pubreq_a', S1, 1), approved('pubreq_b', S2, 2)],
    });
    const h2 = head(S2);
    expect(await resolve({ appBlockId: APP, head: h2, collection: 'cards' })).toBe(2);
    expect(await resolve({ appBlockId: APP, head: h2, collection: 'notes' })).toBe(1);
    expect(await resolve({ appBlockId: APP, head: h2, collection: 'missing' })).toBeNull();
  });

  it('no enforced manifest: no major, and no history read', async () => {
    const readApproved = vi.fn(async () => [approved('pubreq_a', S1, 1)]);
    const resolve = stampResolver({ readApproved });
    expect(await resolve({ appBlockId: APP, head: undefined, collection: 'cards' })).toBeNull();
    expect(readApproved).not.toHaveBeenCalled();
  });

  it('reads the history once per revision, and again when the revision changes (a rollback included)', async () => {
    let history = [approved('pubreq_a', S1, 1)];
    const readApproved = vi.fn(async () => history);
    const resolve = stampResolver({ readApproved });

    expect(await resolve({ appBlockId: APP, head: head(S1, rev(1)), collection: 'cards' })).toBe(1);
    expect(await resolve({ appBlockId: APP, head: head(S1, rev(1)), collection: 'cards' })).toBe(1);
    expect(readApproved).toHaveBeenCalledTimes(1);

    // An approve: new history, new enforced manifest, new row revision.
    history = [...history, approved('pubreq_b', S2, 2)];
    expect(await resolve({ appBlockId: APP, head: head(S2, rev(2)), collection: 'cards' })).toBe(2);
    // Rolled back to S1: the manifest equals the first one again, but the revision is new: @v3.
    history = [...history, approved('pubreq_c', S1, 3)];
    expect(await resolve({ appBlockId: APP, head: head(S1, rev(3)), collection: 'cards' })).toBe(3);
    expect(readApproved).toHaveBeenCalledTimes(3);
  });

  it('the key is the revision, never the manifest content: an unchanged revision is a hit', async () => {
    const readApproved = vi.fn(async () => [approved('pubreq_a', S1, 1)]);
    const resolve = stampResolver({ readApproved });
    expect(await resolve({ appBlockId: APP, head: head(S1, rev(9)), collection: 'cards' })).toBe(1);
    // A different manifest object under the same revision (as each request reads a new copy).
    expect(await resolve({ appBlockId: APP, head: head(S2, rev(9)), collection: 'cards' })).toBe(1);
    expect(readApproved).toHaveBeenCalledTimes(1);
  });

  it('🔴 an approval reviewed after the revision is not in its history (a manifest read just before an approve)', async () => {
    // The enforced manifest was read at S2 (day 2); the history, read a moment later, already
    // holds the next approval (day 3). Counted, it reads S2 → S1 → S2: two mints that never were.
    const resolve = stampResolver({
      readApproved: async () => [
        approved('pubreq_a', S1, 1),
        approved('pubreq_b', S2, 2),
        approved('pubreq_c', S1, 3),
      ],
    });
    expect(await resolve({ appBlockId: APP, head: head(S2, rev(2)), collection: 'cards' })).toBe(2);
  });

  it('an unknown revision is never cached: every call derives', async () => {
    const readApproved = vi.fn(async () => [approved('pubreq_a', S1, 1)]);
    const resolve = stampResolver({ readApproved });
    await resolve({ appBlockId: APP, head: head(S1, null), collection: 'cards' });
    await resolve({ appBlockId: APP, head: head(S1, null), collection: 'cards' });
    expect(readApproved).toHaveBeenCalledTimes(2);
  });

  it('concurrent misses for one revision share a single history read', async () => {
    let release: (rows: ApprovedManifest[]) => void = () => undefined;
    const readApproved = vi.fn(
      () => new Promise<ApprovedManifest[]>((resolve) => (release = resolve))
    );
    const resolve = stampResolver({ readApproved });
    const calls = [1, 2, 3].map(() =>
      resolve({ appBlockId: APP, head: head(S2, rev(4)), collection: 'cards' })
    );
    await Promise.resolve();
    release([approved('pubreq_a', S1, 1), approved('pubreq_b', S2, 2)]);
    expect(await Promise.all(calls)).toEqual([2, 2, 2]);
    expect(readApproved).toHaveBeenCalledTimes(1);
  });

  it('keeps each app apart', async () => {
    const readApproved = vi.fn(async (appBlockId: string) =>
      appBlockId === APP ? [approved('pubreq_a', S1, 1), approved('pubreq_b', S2, 2)] : []
    );
    const resolve = stampResolver({ readApproved });
    expect(await resolve({ appBlockId: APP, head: head(S2), collection: 'cards' })).toBe(2);
    expect(await resolve({ appBlockId: OTHER_APP, head: head(S2), collection: 'cards' })).toBe(1);
    expect(readApproved.mock.calls.map(([id]) => id)).toEqual([APP, OTHER_APP]);
  });

  it('a failed history read is null (not known) and reported, never thrown or kept; the next call retries', async () => {
    const onError = vi.fn();
    const readApproved = vi
      .fn<ReadApproved>()
      .mockRejectedValueOnce(new Error('replica blip'))
      .mockResolvedValueOnce([approved('pubreq_a', S1, 1)]);
    const resolve = stampResolver({ readApproved, onError });
    expect(await resolve({ appBlockId: APP, head: head(S1), collection: 'cards' })).toBeNull();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'replica blip' }), APP);
    expect(await resolve({ appBlockId: APP, head: head(S1), collection: 'cards' })).toBe(1);
    expect(readApproved).toHaveBeenCalledTimes(2);
  });
});

describe('createCollectionMajorsResolver: the served chain', () => {
  // cards @v1 {name, keep} (closed) → @v2 {title, keep} by a rename.
  const R1 = { ...obj({ name: { type: 'string' }, keep: {} }), additionalProperties: false };
  const R2 = { ...obj({ title: { type: 'string' }, keep: {} }), additionalProperties: false };
  const renamed = (schema: unknown, migrations?: unknown[]) => ({
    blockId: 'fern-board',
    storage: {
      collections: {
        cards: { visibility: 'private', schema, ...(migrations ? { migrations } : {}) },
        notes: { visibility: 'private' },
      },
    },
  });
  const HEAD = {
    manifest: renamed(R2, [{ op: 'rename', from: '/name', to: '/title' }]),
    revision: rev(20),
  };
  const history = (): ApprovedManifest[] => [
    { id: 'pubreq_r1', manifest: renamed(R1), reviewedAt: new Date(Date.UTC(2026, 9, 3)) },
  ];

  it('🔴 is the stamp’s own derivation: the current major, every major’s schema and its steps, from ONE history read', async () => {
    const readApproved = vi.fn(async () => history());
    const majors = createCollectionMajorsResolver({ readApproved });
    const args = { appBlockId: APP, head: HEAD, collection: 'cards' };
    expect(await majors.servedChain(args)).toEqual({
      current: 2,
      majors: [R1, R2],
      migrations: [null, [{ op: 'rename', from: '/name', to: '/title' }]],
    });
    expect(await majors.schemaMajor(args)).toBe(2);
    expect(await majors.servedChain({ ...args, collection: 'notes' })).toEqual({
      current: 1,
      majors: [undefined],
      migrations: [null],
    });
    expect(readApproved).toHaveBeenCalledTimes(1);
  });

  it('🔴 the whole derivation (the record export) comes from the same cached read', async () => {
    const readApproved = vi.fn(async () => history());
    const majors = createCollectionMajorsResolver({ readApproved });
    expect(await majors.schemaMajor({ appBlockId: APP, head: HEAD, collection: 'cards' })).toBe(2);
    const d = await majors.derivation({ appBlockId: APP, head: HEAD });
    expect(d.collections.get('cards')?.majors).toEqual([R1, R2]);
    expect(d.stepMajors.get('pubreq_r1')).toEqual(
      new Map([
        ['cards', 1],
        ['notes', 1],
      ])
    );
    expect(readApproved).toHaveBeenCalledTimes(1);
  });

  it('the whole derivation rejects when the history cannot be read (the export fails loudly)', async () => {
    const majors = createCollectionMajorsResolver({
      readApproved: vi.fn<ReadApproved>().mockRejectedValue(new Error('primary blip')),
    });
    await expect(majors.derivation({ appBlockId: APP, head: HEAD })).rejects.toThrow(
      'primary blip'
    );
  });

  it('an undeclared collection, no head and a failed read have no chain (served as stored)', async () => {
    const onError = vi.fn();
    const majors = createCollectionMajorsResolver({
      readApproved: vi
        .fn<ReadApproved>()
        .mockResolvedValueOnce(history())
        .mockRejectedValueOnce(new Error('primary blip')),
      onError,
    });
    expect(
      await majors.servedChain({ appBlockId: APP, head: HEAD, collection: 'missing' })
    ).toBeNull();
    expect(
      await majors.servedChain({ appBlockId: APP, head: undefined, collection: 'cards' })
    ).toBeNull();
    expect(
      await majors.servedChain({ appBlockId: OTHER_APP, head: HEAD, collection: 'cards' })
    ).toBeNull();
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'primary blip' }),
      OTHER_APP
    );
  });
});

describe('approvedAsOf', () => {
  const at = (iso: string) => new Date(iso);
  const rows: ApprovedManifest[] = [
    { id: 'pubreq_before', manifest: 'B', reviewedAt: at('2026-11-06T10:11:12.344Z') },
    { id: 'pubreq_same', manifest: 'S', reviewedAt: at('2026-11-06T10:11:12.345Z') },
    { id: 'pubreq_after', manifest: 'A', reviewedAt: at('2026-11-06T10:11:12.346Z') },
    { id: 'pubreq_unstamped', manifest: 'U', reviewedAt: null },
  ];

  it('keeps the approvals reviewed at or before the revision, and those never stamped', () => {
    expect(approvedAsOf(rows, '2026-11-06T10:11:12.345Z').map((r) => r.id)).toEqual([
      'pubreq_before',
      'pubreq_same',
      'pubreq_unstamped',
    ]);
  });

  it('an unknown or unparseable revision keeps every approval', () => {
    const all = ['pubreq_before', 'pubreq_same', 'pubreq_after', 'pubreq_unstamped'];
    expect(approvedAsOf(rows, null).map((r) => r.id)).toEqual(all);
    expect(approvedAsOf(rows, 'rev-1').map((r) => r.id)).toEqual(all);
  });
});

describe('resolveSchemaMajor', () => {
  it('🔴 reads the approved history from the primary, never the replica', async () => {
    const app = 'ab_MAJOR_PRIMARY_7303';
    dbMock.dbWrite.appBlockPublishRequest.findMany.mockResolvedValueOnce([
      approved('pubreq_a', S1, 1),
      approved('pubreq_b', S2, 2),
    ]);
    // A replica that has not seen pubreq_b: read from it, cards would be @v1.
    dbMock.dbRead.appBlockPublishRequest.findMany.mockResolvedValueOnce([
      approved('pubreq_a', S1, 1),
    ]);
    expect(await resolveSchemaMajor({ appBlockId: app, head: head(S2), collection: 'cards' })).toBe(
      2
    );
    expect(dbMock.dbWrite.appBlockPublishRequest.findMany).toHaveBeenCalledWith({
      where: { appBlockId: app, status: 'approved' },
      select: { id: true, manifest: true, reviewedAt: true },
    });
    expect(dbMock.dbRead.appBlockPublishRequest.findMany).not.toHaveBeenCalled();
  });
});

describe('resolveServedChain', () => {
  it('🔴 reads the approved history from the primary, never the replica', async () => {
    const app = 'ab_MAJOR_SERVE_PRIMARY_7309';
    dbMock.dbWrite.appBlockPublishRequest.findMany.mockResolvedValueOnce([
      approved('pubreq_a', S1, 1),
      approved('pubreq_b', S2, 2),
    ]);
    dbMock.dbRead.appBlockPublishRequest.findMany.mockResolvedValueOnce([
      approved('pubreq_a', S1, 1),
    ]);
    const chain = await resolveServedChain({
      appBlockId: app,
      head: head(S2),
      collection: 'cards',
    });
    expect(chain?.current).toBe(2);
    expect(chain?.majors).toEqual([S1, S2]);
    expect(dbMock.dbRead.appBlockPublishRequest.findMany).not.toHaveBeenCalled();
  });
});

describe('enforcedManifestOf', () => {
  it('carries the row revision as an ISO string, null when the row has none, undefined for no row', () => {
    const m = manifest(S1);
    expect(
      enforcedManifestOf({ manifest: m, updatedAt: new Date('2026-11-06T10:11:12.345Z') })
    ).toEqual({
      manifest: m,
      revision: '2026-11-06T10:11:12.345Z',
    });
    expect(enforcedManifestOf({ manifest: m })).toEqual({ manifest: m, revision: null });
    expect(enforcedManifestOf(null)).toBeUndefined();
  });
});
