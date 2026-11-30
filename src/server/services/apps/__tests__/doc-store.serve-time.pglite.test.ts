import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createDocStore,
  createDocStoreMaintenance,
  type DocStore,
} from '~/server/services/apps/doc-store';
import type { DocCollection, DocServe } from '~/server/services/apps/doc-store.types';
import { DocStoreMigrationPendingError } from '~/server/services/apps/doc-store.types';
import { createPgliteHarness, type Harness } from './doc-store.harness';
import { BOARD, ctx, decl, freshApp, NS_PROD, PREFS } from './doc-store.functional';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

/**
 * SERVE TIME in the store (`DocCollection.serve`): a served read selects each document's
 * `schema_major` with its body and returns `serve.body(data, stamp)` in its place; without the
 * column it serves every body as stored. An unchanged put given a major is unchanged only at that
 * stamp. Real migrations on PGlite, row-level security ON, as `appdata_rw`; the harness's
 * isolation recorder checks every statement. The serve here is a recorder that adds the stamp it
 * was handed, so a body shows which stamp reached it. Stamps are literals pairwise distinct and
 * distinct from every version number a fixture produces (1, 2).
 */

const ALICE = 5101;
const BOB = 5202;

const RECORDER: DocServe = { body: (data, stamp) => ({ ...data, servedFrom: stamp }) };
const served = (coll: DocCollection): DocCollection => ({ ...coll, serve: RECORDER });
const at = (coll: DocCollection, schemaMajor: number | null | undefined): DocCollection =>
  schemaMajor === undefined ? coll : { ...coll, schemaMajor };

describe('with the schema_major column applied', () => {
  let h: Harness;
  let store: DocStore;

  beforeAll(async () => {
    h = await createPgliteHarness({ rls: true, schemaMajor: true, docLevels: true });
    store = createDocStore({ db: h.db });
  });
  afterAll(async () => {
    expect(h.violations).toEqual([]);
    await h?.close();
  });

  async function seed(app: string) {
    const c = ctx(app, NS_PROD, ALICE);
    await store.put(c, at(PREFS, 3), 'k3', { theme: 'moss' });
    await store.put(c, at(PREFS, 7), 'k7', { theme: 'fern' });
    // No major passed: the row is inserted unstamped (NULL).
    await store.put(c, PREFS, 'knull', { theme: 'ivy' });
    return c;
  }

  it('🔴 get and getMany serve each body through `serve` with its own stamp', async () => {
    const c = await seed(freshApp('SERVEGET'));
    expect((await store.get(c, served(PREFS), 'k3'))?.data).toEqual({
      theme: 'moss',
      servedFrom: 3,
    });
    const many = await store.getMany(c, served(PREFS), ['k7', 'missing', 'knull']);
    expect(many.map((d) => d?.data ?? null)).toEqual([
      { theme: 'fern', servedFrom: 7 },
      null,
      { theme: 'ivy', servedFrom: null },
    ]);
  });

  it('🔴 list serves each body through `serve` with its own stamp', async () => {
    const c = await seed(freshApp('SERVELIST'));
    const page = await store.list(c, served(PREFS), {});
    expect(page.items.map((d) => [d.key, d.data])).toEqual([
      ['k3', { theme: 'moss', servedFrom: 3 }],
      ['k7', { theme: 'fern', servedFrom: 7 }],
      ['knull', { theme: 'ivy', servedFrom: null }],
    ]);
  });

  it('🔴 the levels read is served too', async () => {
    const app = freshApp('SERVELEVELS');
    const c = ctx(app, NS_PROD, BOB);
    await store.put(c, at(BOARD, 11), 'b11', { title: 'own' });
    // The author reads their own pending document through the levels twin.
    const leveled = { ...c, levels: { viewerLevel: 1, domainLevel: 1 } };
    expect((await store.get(leveled, served(BOARD), 'b11'))?.data).toEqual({
      title: 'own',
      servedFrom: 11,
    });
    expect((await store.list(leveled, served(BOARD), {})).items.map((d) => d.data)).toEqual([
      { title: 'own', servedFrom: 11 },
    ]);
  });

  it('control: without `serve` every read is the stored body, and serving never rewrites it', async () => {
    const app = freshApp('SERVERAW');
    const c = await seed(app);
    await store.list(c, served(PREFS), {});
    expect((await store.get(c, PREFS, 'k3'))?.data).toEqual({ theme: 'moss' });
    expect((await store.list(c, PREFS, {})).items.map((d) => d.data)).toEqual([
      { theme: 'moss' },
      { theme: 'fern' },
      { theme: 'ivy' },
    ]);
    const rows = await h.raw(
      `SELECT d.key, d.data, d.version FROM appdata.doc d WHERE d.app_id = $1 ORDER BY d.key`,
      [app]
    );
    expect(rows).toEqual([
      { key: 'k3', data: { theme: 'moss' }, version: 1 },
      { key: 'k7', data: { theme: 'fern' }, version: 1 },
      { key: 'knull', data: { theme: 'ivy' }, version: 1 },
    ]);
  });

  it('🔴 a served reindex derives index rows from the served body, and rewrites nothing', async () => {
    const app = freshApp('SERVEREINDEX');
    const c = ctx(app, NS_PROD, ALICE);
    // Stored @3 as {name}; served at the current major as {title} (a rename of an indexed field).
    const CARDS: DocCollection = {
      name: 'cards',
      config: decl({ visibility: 'private', indexes: { title: 'string' } }),
    };
    await store.put(c, at(CARDS, 3), 'old', { name: 'Sage' });
    await store.put(c, at(CARDS, 7), 'new', { title: 'Fern' });
    const RENAME: DocServe = {
      body: (data, stamp) => {
        if (stamp !== 3) return data;
        const { name, ...rest } = data;
        return { ...rest, title: name };
      },
    };
    const byTitle = async (title: string) =>
      (await store.list(c, CARDS, { where: { title } })).items.map((d) => d.key);
    // Control: the stored body has no `title`, so the filter misses the old-shape document.
    expect(await byTitle('Sage')).toEqual([]);

    const result = await createDocStoreMaintenance({ db: h.db }).migrateDocuments(
      app,
      CARDS,
      () => null,
      { reindex: true, served: RENAME, limit: 10 }
    );
    expect(result).toMatchObject({ scanned: 2, migrated: 0, unchanged: 2, failed: 0 });
    expect(await byTitle('Sage')).toEqual(['old']);
    expect(await byTitle('Fern')).toEqual(['new']);
    const rows = await h.raw(
      `SELECT d.key, d.data, d.version, d.schema_major FROM appdata.doc d WHERE d.app_id = $1 ORDER BY d.key`,
      [app]
    );
    expect(rows).toEqual([
      { key: 'new', data: { title: 'Fern' }, version: 1, schema_major: 7 },
      { key: 'old', data: { name: 'Sage' }, version: 1, schema_major: 3 },
    ]);
  });

  it('🔴 a served reindex counts invalid against the served body, not the stored shape', async () => {
    const app = freshApp('SERVEINVALID');
    const c = ctx(app, NS_PROD, ALICE);
    const OPEN: DocCollection = { name: 'cards', config: decl({ visibility: 'private' }) };
    // The current schema: closed, `title` only. The stored @3 body has `name`, which it refuses.
    const CLOSED: DocCollection = {
      name: 'cards',
      config: decl({
        visibility: 'private',
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { title: { type: 'string' } },
        },
      }),
    };
    await store.put(c, at(OPEN, 3), 'old', { name: 'Sage' });
    const RENAME: DocServe = {
      body: (data, stamp) => {
        if (stamp !== 3) return data;
        const { name, ...rest } = data;
        return { ...rest, title: name };
      },
    };
    const maint = createDocStoreMaintenance({ db: h.db });
    expect(
      await maint.migrateDocuments(app, CLOSED, () => null, {
        reindex: true,
        served: RENAME,
        limit: 10,
      })
    ).toMatchObject({ scanned: 1, unchanged: 1, invalid: 0 });
    // Control: the same body reindexed unserved is invalid.
    expect(
      await maint.migrateDocuments(app, CLOSED, () => null, { reindex: true, limit: 10 })
    ).toMatchObject({ scanned: 1, unchanged: 1, invalid: 1 });
  });

  it('🔴 a served purge of an UNSTAMPED document builds its index rows at the major the restamp gives it', async () => {
    const app = freshApp('SERVEPURGERESTAMP');
    const c = ctx(app, NS_PROD, ALICE);
    const CARDS: DocCollection = {
      name: 'cards',
      config: decl({ visibility: 'private', indexes: { title: 'string' } }),
    };
    // Stored UNSTAMPED as {name, bio}; @3 serves `name` as `title`, and the restamp infers @3.
    await store.put(c, CARDS, 'old', { name: 'Sage', bio: 'erase me' });
    const RENAME: DocServe = {
      body: (data, stamp) => {
        if (stamp !== 3) return data;
        const { name, ...rest } = data;
        return { ...rest, title: name };
      },
    };
    const purge = (data: Record<string, unknown>) => {
      if (!('bio' in data)) return null;
      const { bio: _bio, ...rest } = data;
      return rest;
    };
    const result = await createDocStoreMaintenance({ db: h.db }).migrateDocuments(
      app,
      CARDS,
      purge,
      { stamped: true, served: RENAME, restamp: () => 3, limit: 10 }
    );
    expect(result).toMatchObject({ scanned: 1, migrated: 1, failed: 0 });
    expect(
      await h.raw(`SELECT d.data, d.schema_major FROM appdata.doc d WHERE d.app_id = $1`, [app])
    ).toEqual([{ data: { name: 'Sage' }, schema_major: 3 }]);
    // Read at @3 it is {title: 'Sage'}; its index row agrees.
    expect(
      (await store.list(c, CARDS, { where: { title: 'Sage' } })).items.map((d) => d.key)
    ).toEqual(['old']);
  });

  it('🔴 a served rewrite (the erase purge) keeps the index rows of the served body', async () => {
    const app = freshApp('SERVEPURGE');
    const c = ctx(app, NS_PROD, ALICE);
    const CARDS: DocCollection = {
      name: 'cards',
      config: decl({ visibility: 'private', indexes: { title: 'string' } }),
    };
    // Stored @3 as {name, bio}; served at the current major with `name` renamed to `title`.
    await store.put(c, at(CARDS, 3), 'old', { name: 'Sage', bio: 'erase me' });
    const RENAME: DocServe = {
      body: (data, stamp) => {
        if (stamp !== 3) return data;
        const { name, ...rest } = data;
        return { ...rest, title: name };
      },
    };
    const maint = createDocStoreMaintenance({ db: h.db });
    await maint.migrateDocuments(app, CARDS, () => null, {
      reindex: true,
      served: RENAME,
      limit: 10,
    });
    const byTitle = async () =>
      (await store.list(c, CARDS, { where: { title: 'Sage' } })).items.map((d) => d.key);
    expect(await byTitle()).toEqual(['old']);

    // The purge deletes `bio` from the stored body and keeps the stamp; served, the `title` row stays.
    const purge = (data: Record<string, unknown>) => {
      if (!('bio' in data)) return null;
      const { bio: _bio, ...rest } = data;
      return rest;
    };
    const result = await maint.migrateDocuments(app, CARDS, purge, {
      stamped: true,
      served: RENAME,
      limit: 10,
    });
    expect(result).toMatchObject({ scanned: 1, migrated: 1, failed: 0, invalid: 0 });
    expect(await byTitle()).toEqual(['old']);
    expect(
      await h.raw(`SELECT d.data, d.schema_major FROM appdata.doc d WHERE d.app_id = $1`, [app])
    ).toEqual([{ data: { name: 'Sage' }, schema_major: 3 }]);
  });

  it('🔴 an unchanged put given a major is unchanged only when the document carries that stamp', async () => {
    const app = freshApp('SERVEUNCHANGED');
    const c = ctx(app, NS_PROD, BOB);
    await store.put(c, at(BOARD, 13), 'b13', { title: 'same' });
    // Stamped 13, put at 17: an ordinary write would re-stamp it, so it is not unchanged.
    expect(await store.putIfUnchanged(c, at(BOARD, 17), 'b13', { title: 'same' })).toBeNull();
    // At its own stamp, and with no major given (as before serve time), it is unchanged.
    expect((await store.putIfUnchanged(c, at(BOARD, 13), 'b13', { title: 'same' }))?.version).toBe(
      1
    );
    expect((await store.putIfUnchanged(c, BOARD, 'b13', { title: 'same' }))?.version).toBe(1);
    // A NULL stamp is not major 13 either.
    await store.put(c, BOARD, 'bnull', { title: 'same' });
    expect(await store.putIfUnchanged(c, at(BOARD, 13), 'bnull', { title: 'same' })).toBeNull();
    expect(
      (await store.putIfUnchanged(c, at(BOARD, null), 'bnull', { title: 'same' }))?.version
    ).toBe(1);
  });

  describe('the stamp backfill and the unstamped check', () => {
    const DEV = 'dev:5101';
    async function seeded(tag: string) {
      const app = freshApp(tag);
      const c = ctx(app, NS_PROD, ALICE);
      await store.put(c, at(PREFS, 41), 'stamped', { theme: 'moss' });
      await store.put(c, PREFS, 'old-1', { theme: 'fern' });
      await store.put(c, PREFS, 'old-2', { theme: 'ivy' });
      await store.put(c, PREFS, 'skip-me', { theme: 'oak' });
      await store.put(ctx(app, DEV, ALICE), PREFS, 'dev-doc', { theme: 'elm' });
      return app;
    }
    const rows = (app: string) =>
      h.raw(
        `SELECT d.ns, d.key, d.schema_major, d.version, d.data FROM appdata.doc d WHERE d.app_id = $1 ORDER BY d.ns, d.key`,
        [app]
      );

    it('🔴 stamps only unstamped production documents with the decided major; a skip stays NULL; nothing else moves', async () => {
      const app = await seeded('STAMPFILL');
      const maint = createDocStoreMaintenance({ db: h.db });
      expect(await maint.hasUnstampedDocuments(app, 'prefs')).toBe(true);
      const seen: string[] = [];
      const result = await maint.stampUnstampedDocuments(
        app,
        'prefs',
        (doc) => {
          seen.push(doc.key);
          return doc.key === 'skip-me' ? { skip: 'approval_window' } : { major: 43 };
        },
        { limit: 10 }
      );
      expect(seen).toEqual(['old-1', 'old-2', 'skip-me']);
      expect(result).toMatchObject({ scanned: 3, stamped: 2, skipped: 1, raced: 0, next: null });
      expect(result.failures).toEqual([
        { scopeUid: ALICE, key: 'skip-me', code: 'approval_window' },
      ]);
      expect(await rows(app)).toEqual([
        { ns: DEV, key: 'dev-doc', schema_major: null, version: 1, data: { theme: 'elm' } },
        { ns: NS_PROD, key: 'old-1', schema_major: 43, version: 1, data: { theme: 'fern' } },
        { ns: NS_PROD, key: 'old-2', schema_major: 43, version: 1, data: { theme: 'ivy' } },
        { ns: NS_PROD, key: 'skip-me', schema_major: null, version: 1, data: { theme: 'oak' } },
        { ns: NS_PROD, key: 'stamped', schema_major: 41, version: 1, data: { theme: 'moss' } },
      ]);
      expect(await maint.hasUnstampedDocuments(app, 'prefs')).toBe(true);
      await h.raw(
        `UPDATE appdata.doc d SET schema_major = 47 WHERE d.app_id = $1 AND d.key = 'skip-me'`,
        [app]
      );
      expect(await maint.hasUnstampedDocuments(app, 'prefs')).toBe(false);
    });

    it('🔴 a document written between the page read and its stamp is not stamped (raced)', async () => {
      const app = await seeded('STAMPRACE');
      const maint = createDocStoreMaintenance({ db: h.db });
      const c = ctx(app, NS_PROD, ALICE);
      const result = await maint.stampUnstampedDocuments(
        app,
        'prefs',
        async (doc) => {
          // A write after the page read and before the stamp, itself unstamped.
          if (doc.key === 'old-1') await store.put(c, PREFS, 'old-1', { theme: 'rewritten' });
          return { major: 53 };
        },
        { limit: 10 }
      );
      expect(result).toMatchObject({ scanned: 3, stamped: 2, raced: 1 });
      expect(
        (await rows(app)).filter((r) => r.ns === NS_PROD).map((r) => [r.key, r.schema_major])
      ).toEqual([
        ['old-1', null],
        ['old-2', 53],
        ['skip-me', 53],
        ['stamped', 41],
      ]);
    });

    it('🔴 a purge rewrite stamps an UNSTAMPED document from its pre-rewrite write, and leaves a stamped one as it was', async () => {
      const app = await seeded('STAMPPURGE');
      const maint = createDocStoreMaintenance({ db: h.db });
      const seen: string[] = [];
      const result = await maint.migrateDocuments(
        app,
        PREFS,
        (data) => ({ ...data, purged: true }),
        {
          stamped: true,
          limit: 10,
          restamp: (stamp, before) => {
            seen.push(`${stamp.key}:${String(before.theme)}`);
            return 59;
          },
        }
      );
      expect(result).toMatchObject({ scanned: 4, migrated: 4, failed: 0 });
      expect(seen).toEqual(['old-1:fern', 'old-2:ivy', 'skip-me:oak']);
      expect(
        (await rows(app)).filter((r) => r.ns === NS_PROD).map((r) => [r.key, r.schema_major])
      ).toEqual([
        ['old-1', 59],
        ['old-2', 59],
        ['skip-me', 59],
        ['stamped', 41],
      ]);
    });

    it('an empty collection holds no unstamped document', async () => {
      const maint = createDocStoreMaintenance({ db: h.db });
      expect(await maint.hasUnstampedDocuments(freshApp('STAMPEMPTY'), 'prefs')).toBe(false);
    });
  });
});

describe('with the unstamped-documents index applied', () => {
  let h: Harness;
  let store: DocStore;

  beforeAll(async () => {
    h = await createPgliteHarness({ rls: true, schemaMajor: true, unstampedIndex: true });
    store = createDocStore({ db: h.db });
  });
  afterAll(async () => {
    expect(h.violations).toEqual([]);
    await h?.close();
  });

  it('control: the partial index exists, on (app_id, ns, coll) where schema_major is null', async () => {
    const rows = await h.raw(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'appdata' AND indexname = 'doc_unstamped_idx'`
    );
    expect(rows).toEqual([
      {
        indexdef:
          'CREATE INDEX doc_unstamped_idx ON appdata.doc USING btree (app_id, ns, coll) WHERE (schema_major IS NULL)',
      },
    ]);
  });

  it('the unstamped check and the sweep read the same with it', async () => {
    const app = freshApp('STAMPIDX');
    const c = ctx(app, NS_PROD, ALICE);
    await store.put(c, at(PREFS, 41), 'stamped', { theme: 'moss' });
    await store.put(c, PREFS, 'old', { theme: 'fern' });
    const maint = createDocStoreMaintenance({ db: h.db });
    expect(await maint.hasUnstampedDocuments(app, 'prefs')).toBe(true);
    expect(
      await maint.stampUnstampedDocuments(app, 'prefs', () => ({ major: 43 }), { limit: 10 })
    ).toMatchObject({ scanned: 1, stamped: 1, next: null });
    expect(await maint.hasUnstampedDocuments(app, 'prefs')).toBe(false);
  });
});

describe('without the schema_major column', () => {
  let h: Harness;
  let store: DocStore;

  beforeAll(async () => {
    h = await createPgliteHarness({ rls: true });
    store = createDocStore({ db: h.db });
  });
  afterAll(async () => {
    expect(h.violations).toEqual([]);
    await h?.close();
  });

  it('without the column every document counts as unstamped, and the backfill refuses', async () => {
    const app = freshApp('STAMPNOCOL');
    await store.put(ctx(app, NS_PROD, ALICE), PREFS, 'k1', { theme: 'oak' });
    const maint = createDocStoreMaintenance({ db: h.db });
    expect(await maint.hasUnstampedDocuments(app, 'prefs')).toBe(true);
    expect(await maint.hasUnstampedDocuments(freshApp('STAMPNOCOLEMPTY'), 'prefs')).toBe(false);
    await expect(
      maint.stampUnstampedDocuments(app, 'prefs', () => ({ major: 1 }))
    ).rejects.toBeInstanceOf(DocStoreMigrationPendingError);
  });

  it('invariant guard: a served read serves every body as stored, and never fails', async () => {
    const app = freshApp('SERVENOCOL');
    const c = ctx(app, NS_PROD, ALICE);
    await store.put(c, at(PREFS, 19), 'k1', { theme: 'oak' });
    expect((await store.get(c, served(PREFS), 'k1'))?.data).toEqual({ theme: 'oak' });
    expect((await store.list(c, served(PREFS), {})).items.map((d) => d.data)).toEqual([
      { theme: 'oak' },
    ]);
    expect(
      (await store.putIfUnchanged(ctx(app, NS_PROD, BOB), at(BOARD, 23), 'none', { t: 1 })) ??
        'no document'
    ).toBe('no document');
  });
});
