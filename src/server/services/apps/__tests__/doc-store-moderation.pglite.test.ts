import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createDocStore,
  createDocStoreMaintenance,
  createDocStoreModeration,
} from '~/server/services/apps/doc-store';
import type { DocStore, DocStoreDb, DocStoreModeration } from '~/server/services/apps/doc-store';
import type { DocCollection } from '~/server/services/apps/doc-store.types';
import { createPgliteHarness } from './doc-store.harness';
import type { Harness } from './doc-store.harness';
import {
  assertUsageConsistent,
  BOARD,
  ctx,
  expectCode,
  freshApp,
  NS_DEV,
  NS_PROD,
  POSTS,
  PREFS,
  VIEWER_1,
  VIEWER_2,
} from './doc-store.functional';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

/**
 * The document store's MODERATOR operations (`mod.*`) on the embedded Postgres,
 * as the least-privilege role, twice: with RLS disabled on the tables (the module's own
 * `$1`/`$2` predicates alone) and with it on (both layers). Every effect is checked through
 * the REAL viewer reads, and usage against a recompute from the documents.
 *
 * Expected values are literals chosen by hand; ids are pairwise distinct and distinct from
 * every count the assertions name.
 */

const MOD = 9001;
const R1 = 3101;
const R2 = 3202;
const R3 = 3303;
const R4 = 3404;

const harnesses: Harness[] = [];

/** `{"score": 5, "status": "open"}` — the jsonb text of `{ status: 'open', score: 5 }`. */
const OPEN5_BYTES = Buffer.byteLength('{"score": 5, "status": "open"}', 'utf8');

function defineModerationSuite(rls: boolean) {
  let h: Harness;
  let store: DocStore;
  let mod: DocStoreModeration;
  beforeAll(async () => {
    h = await createPgliteHarness({ rls });
    harnesses.push(h);
    store = createDocStore({ db: h.db });
    mod = createDocStoreModeration({ db: h.db });
  });
  afterAll(async () => {
    await h?.close();
  });

  const report = async (app: string, coll: DocCollection, key: string, ...users: number[]) => {
    for (const u of users) await store.report(ctx(app, NS_PROD, u), coll, key);
  };
  const queue = async (
    app: string,
    opts: Partial<Parameters<DocStoreModeration['listReported']>[2]> = {}
  ) =>
    (await mod.listReported(app, NS_PROD, { status: 'all', limit: 50, ...opts })).map(
      (r) => `${r.collection}/${r.key}:${r.reports}`
    );

  /**
   * Seed: five reported shared docs with report counts 3, 1, 2, 2, 2; two unreported. Among the three with 2 reports, `board/b1` was updated last (so it
   * comes first although `board` < `posts`), and `posts/p6` / `posts/p3` share an update time
   * (so only the key orders them).
   */
  async function seedQueue(app: string) {
    const v1 = ctx(app, NS_PROD, VIEWER_1);
    for (const k of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'])
      await store.put(v1, POSTS, k, { status: 'open' });
    await store.put(v1, BOARD, 'b1', { text: 'hi' });
    await report(app, POSTS, 'p1', R1, R2, R3);
    await report(app, POSTS, 'p2', R1);
    await report(app, POSTS, 'p3', R2, R3);
    await report(app, POSTS, 'p6', R1, R3);
    await report(app, BOARD, 'b1', R1, R3);
    await h.raw(`UPDATE appdata.doc SET updated_at = '2026-02-01T00:00:00Z' WHERE app_id = $1`, [
      app,
    ]);
    await h.raw(
      `UPDATE appdata.doc SET updated_at = '2026-02-05T00:00:00Z' WHERE app_id = $1 AND key = 'b1'`,
      [app]
    );
  }

  describe('report queue (one app)', () => {
    it('lists only reported shared docs: most reports, then latest update, then collection and key', async () => {
      const app = freshApp('modq');
      await seedQueue(app);
      expect(await queue(app)).toEqual([
        'posts/p1:3',
        'board/b1:2',
        'posts/p6:2',
        'posts/p3:2',
        'posts/p2:1',
      ]);
    });

    it('stops at the limit, keeping the head of the order', async () => {
      const app = freshApp('modlim');
      await seedQueue(app);
      expect(await queue(app, { limit: 3 })).toEqual(['posts/p1:3', 'board/b1:2', 'posts/p6:2']);
      await expectCode(
        mod.listReported(app, NS_PROD, { status: 'all', limit: 0 }),
        'invalid_request'
      );
    });

    it('carries the author, timestamps, revision and hidden state for moderators', async () => {
      const app = freshApp('modrow');
      await seedQueue(app);
      const [top] = await mod.listReported(app, NS_PROD, { status: 'all', limit: 1 });
      expect(top).toMatchObject({
        collection: 'posts',
        key: 'p1',
        reports: 3,
        authorKind: 'user',
        authorUid: VIEWER_1,
        hiddenAt: null,
        hiddenBy: null,
        updatedAt: new Date('2026-02-01T00:00:00Z'),
        revision: (await mod.get(app, NS_PROD, 'posts', 'p1'))!.revision,
      });
    });

    it('status filters open / hidden / all', async () => {
      const app = freshApp('modstat');
      await seedQueue(app);
      await mod.setHidden(app, NS_PROD, 'posts', 'p1', true, MOD);
      expect(await queue(app, { status: 'open' })).toEqual([
        'board/b1:2',
        'posts/p6:2',
        'posts/p3:2',
        'posts/p2:1',
      ]);
      expect(await queue(app, { status: 'hidden' })).toEqual(['posts/p1:3']);
      expect(await queue(app, { status: 'all' })).toHaveLength(5);
      const [hidden] = await mod.listReported(app, NS_PROD, {
        status: 'hidden',
        limit: 5,
      });
      expect(hidden.hiddenBy).toBe(MOD);
      expect(hidden.hiddenAt).toBeInstanceOf(Date);
    });
  });

  describe('review namespaces', () => {
    it('every moderator operation refuses a rev: namespace cleanly (invalid_request), touching nothing', async () => {
      const app = freshApp('modrev');
      const rev = 'rev:pubreq_MODREV:9001';
      await expectCode(mod.listReported(app, rev, { status: 'all', limit: 5 }), 'invalid_request');
      await expectCode(mod.get(app, rev, 'posts', 'k'), 'invalid_request');
      await expectCode(mod.setHidden(app, rev, 'posts', 'k', true, MOD), 'invalid_request');
      await expectCode(mod.dismissReports(app, rev, 'posts', 'k'), 'invalid_request');
      await expectCode(mod.delete(app, rev, 'posts', 'k', MOD), 'invalid_request');
    });
  });

  describe('get', () => {
    it('returns a shared doc with its data and its report counts, hidden or not, and no tally', async () => {
      const app = freshApp('modget');
      const v1 = ctx(app, NS_PROD, VIEWER_1);
      await store.put(v1, POSTS, 'g', { status: 'open', score: 5 });
      await report(app, POSTS, 'g', R1, R2);
      await mod.setHidden(app, NS_PROD, 'posts', 'g', true, MOD);
      const doc = await mod.get(app, NS_PROD, 'posts', 'g');
      expect(doc).toMatchObject({
        collection: 'posts',
        key: 'g',
        data: { status: 'open', score: 5 },
        reports: 2,
        reportsTotal: 2,
        authorKind: 'user',
        authorUid: VIEWER_1,
        hiddenBy: MOD,
        sizeBytes: OPEN5_BYTES,
        version: 1,
      });
      expect(doc).not.toHaveProperty('counters');
      expect(doc).not.toHaveProperty('marks');
      expect(doc?.dataMd5).toMatch(/^[0-9a-f]{32}$/);
    });

    it('never reaches a private doc: scope is shared only', async () => {
      const app = freshApp('modpriv');
      await store.put(ctx(app, NS_PROD, VIEWER_1), PREFS, 'mine', { a: 1 });
      expect(await mod.get(app, NS_PROD, 'prefs', 'mine')).toBeNull();
      await expectCode(mod.setHidden(app, NS_PROD, 'prefs', 'mine', true, MOD), 'not_found');
      await expectCode(mod.delete(app, NS_PROD, 'prefs', 'mine', MOD), 'not_found');
      expect(await store.get(ctx(app, NS_PROD, VIEWER_1), PREFS, 'mine')).not.toBeNull();
    });
  });

  describe('hide / unhide, seen through every viewer read path', () => {
    const keysOf = (r: { items: { key: string }[] }) => r.items.map((d) => d.key);

    async function seedHidden() {
      const app = freshApp('modhide');
      const v1 = ctx(app, NS_PROD, VIEWER_1);
      for (const [k, score] of [
        ['h1', 5],
        ['v1', 6],
      ] as const) {
        await store.put(v1, POSTS, k, { status: 'open', score });
      }
      await report(app, POSTS, 'h1', R1);
      return { app, v1 };
    }

    it('a hidden doc is absent from get, getMany and every list shape; the visible control stays', async () => {
      const { app, v1 } = await seedHidden();
      expect(await mod.setHidden(app, NS_PROD, 'posts', 'h1', true, MOD)).toMatchObject({
        changed: true,
      });
      expect(await store.get(v1, POSTS, 'h1')).toBeNull();
      expect(await store.get(v1, POSTS, 'v1')).not.toBeNull();
      expect((await store.getMany(v1, POSTS, ['h1', 'v1'])).map((d) => d?.key ?? null)).toEqual([
        null,
        'v1',
      ]);
      const lists: [string, Parameters<DocStore['list']>[2]][] = [
        ['default', {}],
        ['-key', { sort: '-key' }],
        ['createdAt', { sort: 'createdAt' }],
        ['-updatedAt', { sort: '-updatedAt' }],
        ['index sort', { sort: 'score' }],
        ['index sort desc', { sort: '-score' }],
        ['index filter', { where: { status: 'open' } }],
        ['author=me', { author: 'me' }],
        ['keyPrefix', { keyPrefix: '' }],
      ];
      for (const [name, q] of lists) {
        expect({ name, keys: keysOf(await store.list(v1, POSTS, q)) }).toEqual({
          name,
          keys: ['v1'],
        });
      }
      // An anonymous viewer reads shared lists too.
      expect(keysOf(await store.list(ctx(app, NS_PROD, null), POSTS))).toEqual(['v1']);
    });

    it('writes to a hidden key are refused as not_found; delete reports nothing deleted', async () => {
      const { app, v1 } = await seedHidden();
      await mod.setHidden(app, NS_PROD, 'posts', 'h1', true, MOD);
      await expectCode(store.put(v1, POSTS, 'h1', { status: 'x' }), 'not_found');
      await expectCode(store.put(v1, POSTS, 'h1', { status: 'x' }, { ifVersion: 1 }), 'not_found');
      expect(await store.delete(v1, POSTS, 'h1')).toEqual({ deleted: false });
      await expectCode(store.report(ctx(app, NS_PROD, R2), POSTS, 'h1'), 'not_found');
      // Nothing changed underneath.
      const doc = await mod.get(app, NS_PROD, 'posts', 'h1');
      expect(doc).toMatchObject({
        version: 1,
        reportsTotal: 1,
      });
    });

    it('unhide restores the doc; hide/unhide move the feed seq; repeats change nothing', async () => {
      const { app, v1 } = await seedHidden();
      const lastSeq = async () =>
        Number(
          (await h.raw(`SELECT last_seq FROM appdata.usage_app WHERE app_id = $1`, [app]))[0]
            .last_seq
        );
      const before = await lastSeq();
      const hide = await mod.setHidden(app, NS_PROD, 'posts', 'h1', true, MOD);
      expect(hide).toEqual({ changed: true, seq: before + 1 });
      expect(await mod.setHidden(app, NS_PROD, 'posts', 'h1', true, MOD)).toEqual({
        changed: false,
        seq: null,
      });
      const tomb = await h.raw(`SELECT key, seq FROM appdata.doc_tomb WHERE app_id = $1`, [app]);
      expect(tomb.map((t) => [t.key, Number(t.seq)])).toEqual([['h1', before + 1]]);

      const unhide = await mod.setHidden(app, NS_PROD, 'posts', 'h1', false, MOD);
      expect(unhide).toEqual({ changed: true, seq: before + 2 });
      const [row] = await h.raw(
        `SELECT seq, hidden_at, hidden_by FROM appdata.doc WHERE app_id = $1 AND key = 'h1'`,
        [app]
      );
      expect({ seq: Number(row.seq), at: row.hidden_at, by: row.hidden_by }).toEqual({
        seq: before + 2,
        at: null,
        by: null,
      });
      const got = await store.get(v1, POSTS, 'h1');
      expect(got).toMatchObject({
        key: 'h1',
        version: 1,
        data: { status: 'open', score: 5 },
      });
      expect(keysOf(await store.list(v1, POSTS, { sort: '-score' }))).toEqual(['v1', 'h1']);
      expect(await mod.setHidden(app, NS_PROD, 'posts', 'h1', false, MOD)).toEqual({
        changed: false,
        seq: null,
      });
      await assertUsageConsistent(h, app, NS_PROD);
    });

    it('hiding keeps the quota charge (the data is still stored)', async () => {
      const { app, v1 } = await seedHidden();
      const before = await store.usage(v1);
      await mod.setHidden(app, NS_PROD, 'posts', 'h1', true, MOD);
      expect(await store.usage(v1)).toEqual(before);
    });

    it('an absent key is not_found', async () => {
      const app = freshApp('modabsent');
      await expectCode(mod.setHidden(app, NS_PROD, 'posts', 'nope', true, MOD), 'not_found');
    });
  });

  describe('dismissing reports', () => {
    // PGlite's clock ticks in milliseconds, so a report and a dismissal in the same tick would
    // share a timestamp; a real server ticks in microseconds. Step past a tick around each.
    const tick = () => new Promise((r) => setTimeout(r, 5));

    it("closes the open reports, keeps every reporter's own report row, and a NEW report re-opens it", async () => {
      const app = freshApp('moddis');
      await seedQueue(app);
      await tick();
      expect(await mod.dismissReports(app, NS_PROD, 'posts', 'p1')).toEqual({ dismissed: 3 });
      await tick();
      expect(await queue(app)).not.toContain('posts/p1:3');
      const doc = (await mod.get(app, NS_PROD, 'posts', 'p1'))!;
      expect({ open: doc.reports, total: doc.reportsTotal }).toEqual({ open: 0, total: 3 });
      expect(doc.reportsDismissedAt).toBeInstanceOf(Date);
      // The reporters' rows are kept; there is no withdrawal, and re-reporting is not a new
      // report — so a reporter cannot re-open what was dismissed.
      expect(
        Number(
          (
            await h.raw(
              `SELECT count(*)::int AS n FROM appdata.doc_mark WHERE app_id = $1 AND key = 'p1' AND name = 'report'`,
              [app]
            )
          )[0].n
        )
      ).toBe(3);
      expect(await store.report(ctx(app, NS_PROD, R1), POSTS, 'p1')).toEqual({ added: false });
      await tick();
      expect(await queue(app)).not.toContain('posts/p1:1');
      expect((await mod.get(app, NS_PROD, 'posts', 'p1'))!.reports).toBe(0);
      // A new reporter re-opens it with exactly the new report.
      await report(app, POSTS, 'p1', R4);
      expect(await queue(app)).toContain('posts/p1:1');
    });

    it('unhide does not re-surface dismissed reports', async () => {
      const app = freshApp('moddisun');
      await seedQueue(app);
      await tick();
      await mod.dismissReports(app, NS_PROD, 'posts', 'p1');
      await tick();
      await mod.setHidden(app, NS_PROD, 'posts', 'p1', true, MOD);
      await mod.setHidden(app, NS_PROD, 'posts', 'p1', false, MOD);
      expect(await queue(app, { status: 'open' })).not.toContain('posts/p1:3');
      expect((await mod.get(app, NS_PROD, 'posts', 'p1'))!.reports).toBe(0);
    });

    it('a hidden document is not dismissable, and stays listed in the hidden and all views', async () => {
      const app = freshApp('moddishid');
      await seedQueue(app);
      await tick();
      // Dismissed while visible, then hidden: zero open reports, yet still reachable.
      await mod.dismissReports(app, NS_PROD, 'posts', 'p1');
      await mod.setHidden(app, NS_PROD, 'posts', 'p1', true, MOD);
      // Never reported at all, hidden by a moderator.
      await mod.setHidden(app, NS_PROD, 'posts', 'p4', true, MOD);
      await expectCode(mod.dismissReports(app, NS_PROD, 'posts', 'p1'), 'invalid_request');
      expect(await queue(app, { status: 'hidden' })).toEqual(['posts/p4:0', 'posts/p1:0']);
      expect(await queue(app, { status: 'all' })).toEqual([
        'board/b1:2',
        'posts/p6:2',
        'posts/p3:2',
        'posts/p2:1',
        'posts/p4:0',
        'posts/p1:0',
      ]);
      expect(await queue(app, { status: 'open' })).not.toContain('posts/p1:0');
    });

    it('is bound to the revision, and refuses a missing document', async () => {
      const app = freshApp('moddisrev');
      await seedQueue(app);
      const seen = (await mod.get(app, NS_PROD, 'posts', 'p1'))!.revision;
      await store.put(ctx(app, NS_PROD, VIEWER_1), POSTS, 'p1', { status: 'edited' });
      await expectCode(
        mod.dismissReports(app, NS_PROD, 'posts', 'p1', { ifRevision: seen }),
        'version_conflict'
      );
      expect((await mod.get(app, NS_PROD, 'posts', 'p1'))!.reports).toBe(3);
      await expectCode(mod.dismissReports(app, NS_PROD, 'posts', 'nope'), 'not_found');
    });
  });

  describe('revision binding', () => {
    it('with ifRevision, hide and delete refuse a document that changed; nothing is written', async () => {
      const app = freshApp('modver');
      const v1 = ctx(app, NS_PROD, VIEWER_1);
      await store.put(v1, BOARD, 'x', { text: 'seen' });
      const seen = (await mod.get(app, NS_PROD, 'board', 'x'))!.revision;
      await store.put(v1, BOARD, 'x', { text: 'edited after the moderator looked' });
      await expectCode(
        mod.setHidden(app, NS_PROD, 'board', 'x', true, MOD, { ifRevision: seen }),
        'version_conflict'
      );
      await expectCode(
        mod.delete(app, NS_PROD, 'board', 'x', MOD, { ifRevision: seen }),
        'version_conflict'
      );
      expect(await store.get(v1, BOARD, 'x')).toMatchObject({ version: 2 });
      expect(await h.raw(`SELECT 1 FROM appdata.doc_tomb WHERE app_id = $1`, [app])).toEqual([]);
      // Positive control: the current revision is accepted.
      const current = (await mod.get(app, NS_PROD, 'board', 'x'))!.revision;
      expect(
        await mod.delete(app, NS_PROD, 'board', 'x', MOD, { ifRevision: current })
      ).toMatchObject({
        deleted: true,
      });
    });

    it('a key deleted and re-created by its author is a new revision, though its version is 1 again', async () => {
      const app = freshApp('modaba');
      const v1 = ctx(app, NS_PROD, VIEWER_1);
      await store.put(v1, BOARD, 'x', { text: 'reported content' });
      const seen = (await mod.get(app, NS_PROD, 'board', 'x'))!;
      await store.delete(v1, BOARD, 'x');
      await store.put(v1, BOARD, 'x', { text: 'new content nobody reviewed' });
      const now = (await mod.get(app, NS_PROD, 'board', 'x'))!;
      expect({ seen: seen.version, now: now.version }).toEqual({ seen: 1, now: 1 });
      expect(now.revision).not.toBe(seen.revision);
      await expectCode(
        mod.delete(app, NS_PROD, 'board', 'x', MOD, { ifRevision: seen.revision }),
        'version_conflict'
      );
      expect(await store.get(v1, BOARD, 'x')).toMatchObject({
        data: { text: 'new content nobody reviewed' },
      });
    });
  });

  describe('hard delete', () => {
    it('removes the doc, its index rows and reports; refunds the author; leaves a tombstone', async () => {
      const app = freshApp('moddel');
      const v1 = ctx(app, NS_PROD, VIEWER_1);
      const v2 = ctx(app, NS_PROD, VIEWER_2);
      await store.put(v1, POSTS, 'd1', { status: 'open', score: 5 });
      await store.put(v1, POSTS, 'k1', { status: 'keep', score: 1 });
      await store.put(v2, POSTS, 'k2', { status: 'keep', score: 2 });
      await report(app, POSTS, 'd1', R1, R2);
      const appBefore = (await store.usage(v1)).app;
      const v1Before = (await store.usage(v1)).viewer!;
      const v2Before = (await store.usage(v2)).viewer!;

      expect(await mod.delete(app, NS_PROD, 'posts', 'd1', MOD)).toMatchObject({
        deleted: true,
        sizeBytes: OPEN5_BYTES,
      });

      const count = async (table: string) =>
        Number(
          (
            await h.raw(
              `SELECT count(*)::int AS n FROM appdata.${table} WHERE app_id = $1 AND key = 'd1'`,
              [app]
            )
          )[0].n
        );
      expect({
        doc: await count('doc'),
        index: await count('doc_index'),
        mark: await count('doc_mark'),
        tomb: await count('doc_tomb'),
      }).toEqual({ doc: 0, index: 0, mark: 0, tomb: 1 });

      expect((await store.usage(v1)).app).toEqual({
        bytes: appBefore.bytes - OPEN5_BYTES,
        docs: appBefore.docs - 1,
      });
      expect((await store.usage(v1)).viewer).toEqual({
        bytes: v1Before.bytes - OPEN5_BYTES,
        docs: v1Before.docs - 1,
      });
      // Another author was not charged for d1 and is not refunded for it.
      expect((await store.usage(v2)).viewer).toEqual(v2Before);
      await assertUsageConsistent(h, app, NS_PROD);

      expect(await store.get(v1, POSTS, 'd1')).toBeNull();
      expect((await store.list(v1, POSTS)).items.map((d) => d.key)).toEqual(['k1', 'k2']);
      // Released, the key starts again from version 1, with no report.
      await mod.release(app, NS_PROD, 'posts', 'd1');
      const again = await store.put(v1, POSTS, 'd1', { status: 'open', score: 5 });
      expect(again).toMatchObject({ version: 1 });
      expect((await mod.get(app, NS_PROD, 'posts', 'd1'))?.reportsTotal).toBe(0);
      await expectCode(mod.delete(app, NS_PROD, 'posts', 'nope', MOD), 'not_found');
    });

    it('a hidden doc can be deleted; the tombstone takes the delete seq', async () => {
      const app = freshApp('moddelhid');
      await store.put(ctx(app, NS_PROD, VIEWER_1), BOARD, 'x', { text: 'bad' });
      await mod.setHidden(app, NS_PROD, 'board', 'x', true, MOD);
      const del = await mod.delete(app, NS_PROD, 'board', 'x', MOD);
      const tomb = await h.raw(`SELECT seq FROM appdata.doc_tomb WHERE app_id = $1 AND key = 'x'`, [
        app,
      ]);
      expect(tomb.map((t) => Number(t.seq))).toEqual([del.seq]);
      await assertUsageConsistent(h, app, NS_PROD);
    });
  });

  describe('a key a moderator deleted stays closed', () => {
    const closedRows = async (app: string) =>
      (
        await h.raw(
          `SELECT coll, key, closed_by, author_uid FROM appdata.doc_closed WHERE app_id = $1
           ORDER BY coll, key`,
          [app]
        )
      ).map((r) => ({ ...r, closed_by: Number(r.closed_by), author_uid: r.author_uid }));

    it('🔴 the author is told moderator_removed, anyone else not_found, on every way to create it', async () => {
      const app = freshApp('closed');
      const v1 = ctx(app, NS_PROD, VIEWER_1);
      const v2 = ctx(app, NS_PROD, VIEWER_2);
      await store.put(v1, POSTS, 'gone', { status: 'open', score: 5 });
      await store.put(v1, POSTS, 'kept', { status: 'open' });
      await report(app, POSTS, 'gone', R1);

      expect(await mod.delete(app, NS_PROD, 'posts', 'gone', MOD)).toMatchObject({ closed: true });
      expect(await closedRows(app)).toEqual([
        { coll: 'posts', key: 'gone', closed_by: MOD, author_uid: VIEWER_1 },
      ]);
      // Refunded once, by the delete.
      await assertUsageConsistent(h, app, NS_PROD);

      const body = { status: 'open', score: 5 };
      await expectCode(store.put(v1, POSTS, 'gone', body), 'moderator_removed');
      await expectCode(store.put(v1, POSTS, 'gone', body, { ifVersion: 0 }), 'moderator_removed');
      // Answered before the version check, so a wrong version learns nothing more.
      await expectCode(store.put(v1, POSTS, 'gone', body, { ifVersion: 3 }), 'moderator_removed');
      await expectCode(store.create(v1, POSTS, body, { key: 'gone' }), 'moderator_removed');
      await expectCode(store.put(v2, POSTS, 'gone', body), 'not_found');
      await expectCode(store.put(v2, POSTS, 'gone', body, { ifVersion: 0 }), 'not_found');
      expect(await store.get(v1, POSTS, 'gone')).toBeNull();

      // Only that key: another key, the same key in another collection and in another app write.
      expect(await store.put(v1, POSTS, 'kept', { status: 'edited' })).toMatchObject({
        version: 2,
      });
      expect(await store.put(v1, BOARD, 'gone', { text: 'other collection' })).toMatchObject({
        version: 1,
      });
      const other = freshApp('closedother');
      expect(await store.put(ctx(other, NS_PROD, VIEWER_1), POSTS, 'gone', body)).toMatchObject({
        version: 1,
      });
      await assertUsageConsistent(h, app, NS_PROD);
    });

    it.each(['before', 'after'] as const)(
      "🔴 a close landing %s the create's insert is still refused, and no document is left",
      async (when) => {
        const app = freshApp(`closedrace${when}`);
        // A moderator's close committing between the create's check and its insert, or while its
        // insert waits on the moderator's delete, played in the create's own transaction.
        const close = (c: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) =>
          c.query(
            `INSERT INTO appdata.doc_closed (app_id, ns, coll, key, closed_by, author_uid)
             VALUES ($1, $2, 'posts', 'late', $3, $4) ON CONFLICT DO NOTHING`,
            [app, NS_PROD, MOD, VIEWER_1]
          );
        const racing: DocStoreDb = {
          async connect() {
            const inner = await h.db.connect();
            return {
              async query(sql: string, params?: unknown[]) {
                const isInsert =
                  /^INSERT INTO appdata\.doc AS d\b/.test(sql) && params?.[4] === 'late';
                if (isInsert && when === 'before') await close(inner);
                const out = await inner.query(sql, params);
                if (isInsert && when === 'after') await close(inner);
                return out;
              },
              release: () => inner.release(),
            };
          },
        };
        await expectCode(
          createDocStore({ db: racing }).put(ctx(app, NS_PROD, VIEWER_1), POSTS, 'late', {
            status: 'open',
          }),
          'moderator_removed'
        );
        expect(await store.get(ctx(app, NS_PROD, VIEWER_1), POSTS, 'late')).toBeNull();
        await assertUsageConsistent(h, app, NS_PROD);
      }
    );

    it("🔴 an author's own delete leaves no record: the key can be written again", async () => {
      const app = freshApp('closedown');
      const v1 = ctx(app, NS_PROD, VIEWER_1);
      await store.put(v1, POSTS, 'mine', { status: 'open' });
      expect(await store.delete(v1, POSTS, 'mine')).toMatchObject({ deleted: true });
      expect(await closedRows(app)).toEqual([]);
      expect(await store.put(v1, POSTS, 'mine', { status: 'again' })).toMatchObject({ version: 1 });
    });

    it('🔴 release reopens the key for its author and everyone else, and is listed until then', async () => {
      const app = freshApp('closedrel');
      const v1 = ctx(app, NS_PROD, VIEWER_1);
      await store.put(v1, POSTS, 'r1', { status: 'open' });
      await store.put(v1, BOARD, 'r2', { text: 'x' });
      await mod.delete(app, NS_PROD, 'posts', 'r1', MOD);
      await mod.delete(app, NS_PROD, 'board', 'r2', MOD);
      expect(
        (await mod.listClosed(app, NS_PROD, { limit: 10 })).map((k) => [
          k.collection,
          k.key,
          k.closedBy,
          k.authorUid,
        ])
      ).toEqual(
        expect.arrayContaining([
          ['posts', 'r1', MOD, VIEWER_1],
          ['board', 'r2', MOD, VIEWER_1],
        ])
      );

      expect(await mod.release(app, NS_PROD, 'posts', 'r1')).toMatchObject({
        collection: 'posts',
        key: 'r1',
        closedBy: MOD,
        authorUid: VIEWER_1,
      });
      expect(await store.put(v1, POSTS, 'r1', { status: 'back' })).toMatchObject({ version: 1 });
      expect((await mod.listClosed(app, NS_PROD, { limit: 10 })).map((k) => k.key)).toEqual(['r2']);
      // The other key stays closed; releasing a key that is not closed is not_found.
      await expectCode(store.put(v1, BOARD, 'r2', { text: 'x' }), 'moderator_removed');
      await expectCode(mod.release(app, NS_PROD, 'posts', 'r1'), 'not_found');
      await expectCode(mod.release(app, `rev:${app}`, 'posts', 'r1'), 'invalid_request');
    });

    it("wiping the author's account keeps the key closed and forgets whose it was", async () => {
      const app = freshApp('closedwipe');
      const v1 = ctx(app, NS_PROD, VIEWER_1);
      await store.put(v1, POSTS, 'w1', { status: 'open' });
      await mod.delete(app, NS_PROD, 'posts', 'w1', MOD);
      await createDocStoreMaintenance({ db: h.db }).wipeAccount(VIEWER_1);
      expect(await closedRows(app)).toEqual([
        { coll: 'posts', key: 'w1', closed_by: MOD, author_uid: null },
      ]);
      await expectCode(
        store.put(ctx(app, NS_PROD, VIEWER_2), POSTS, 'w1', { status: 'x' }),
        'not_found'
      );
    });

    it("purging the app removes its closed keys and no other app's", async () => {
      const app = freshApp('closedpurge');
      const keep = freshApp('closedkeep');
      for (const a of [app, keep]) {
        await store.put(ctx(a, NS_PROD, VIEWER_1), POSTS, 'p', { status: 'open' });
        await mod.delete(a, NS_PROD, 'posts', 'p', MOD);
      }
      await createDocStoreMaintenance({ db: h.db }).purgeApp(app);
      expect(await closedRows(app)).toEqual([]);
      expect(await closedRows(keep)).toHaveLength(1);
    });
  });

  describe('cross-app isolation of moderator actions', () => {
    it('acting on app A never reads or changes app B, even for the same collection and key', async () => {
      const a = freshApp('modisoA');
      const b = freshApp('modisoB');
      for (const app of [a, b]) {
        await store.put(ctx(app, NS_PROD, VIEWER_1), POSTS, 'same', { status: 'open', score: 5 });
        await report(app, POSTS, 'same', R1);
      }
      await store.put(ctx(b, NS_PROD, VIEWER_1), POSTS, 'only_b', { status: 'open' });
      await report(b, POSTS, 'only_b', R1, R2);
      const bSnapshot = async () => ({
        doc: await mod.get(b, NS_PROD, 'posts', 'same'),
        usage: await store.usage(ctx(b, NS_PROD, VIEWER_1)),
        tombs: await h.raw(`SELECT key FROM appdata.doc_tomb WHERE app_id = $1`, [b]),
        queue: await queue(b),
      });
      const bBefore = await bSnapshot();
      expect(bBefore.queue).toEqual(['posts/only_b:2', 'posts/same:1']);

      expect(await queue(a)).toEqual(['posts/same:1']);
      await mod.setHidden(a, NS_PROD, 'posts', 'same', true, MOD);
      expect(await store.get(ctx(b, NS_PROD, VIEWER_1), POSTS, 'same')).not.toBeNull();
      await expectCode(mod.setHidden(a, NS_PROD, 'posts', 'only_b', true, MOD), 'not_found');
      await expectCode(mod.delete(a, NS_PROD, 'posts', 'only_b', MOD), 'not_found');
      await mod.delete(a, NS_PROD, 'posts', 'same', MOD);

      expect(await bSnapshot()).toEqual(bBefore);
      expect(await mod.get(a, NS_PROD, 'posts', 'same')).toBeNull();
      await assertUsageConsistent(h, a, NS_PROD);
      await assertUsageConsistent(h, b, NS_PROD);
    });
  });

  describe('per-app browse (listByApp)', () => {
    /**
     * App `a`, collection `posts`, shared docs by updated_at: p_old (V1) < p_mid (V2, hidden) <
     * p_rep (V1, 2 reports) < p_same1 (V1) < p_same2 (V2). The last two were updated in the SAME
     * millisecond, 1µs apart, so a cursor that dropped the microseconds would skip or repeat one.
     * Beside them, all of which must never be listed: a doc in `a`'s `board` collection updated
     * later than all of them, a private doc in `a`, a doc in `a`'s dev namespace, and in app `b`
     * a `posts` doc updated later than all of them with a key `a` also has.
     */
    const UPDATED: Record<string, string> = {
      p_old: '2026-01-01T08:00:00.000000Z',
      p_mid: '2026-01-02T09:30:00.000000Z',
      p_rep: '2026-01-03T10:45:00.000000Z',
      p_same1: '2026-01-04T11:15:00.123401Z',
      p_same2: '2026-01-04T11:15:00.123402Z',
    };
    const NEWEST_FIRST = ['p_same2', 'p_same1', 'p_rep', 'p_mid', 'p_old'];

    async function seedBrowse() {
      const a = freshApp('modbrA');
      const b = freshApp('modbrB');
      const v1 = ctx(a, NS_PROD, VIEWER_1);
      const v2 = ctx(a, NS_PROD, VIEWER_2);
      await store.put(v1, POSTS, 'p_old', { status: 'open' });
      await store.put(v2, POSTS, 'p_mid', { status: 'open' });
      await store.put(v1, POSTS, 'p_rep', { status: 'open' });
      await store.put(v1, POSTS, 'p_same1', { status: 'open' });
      await store.put(v2, POSTS, 'p_same2', { status: 'open' });
      await report(a, POSTS, 'p_rep', R1, R4);
      await mod.setHidden(a, NS_PROD, 'posts', 'p_mid', true, MOD);
      await store.put(v1, BOARD, 'b_other', { text: 'hi' });
      await store.put(v1, PREFS, 'mine', { a: 1 });
      await store.put(ctx(a, NS_DEV, VIEWER_1), POSTS, 'p_dev', { status: 'open' });
      await store.put(ctx(b, NS_PROD, VIEWER_1), POSTS, 'p_old', { status: 'open' });
      await store.put(ctx(b, NS_PROD, VIEWER_1), POSTS, 'p_b_newest', { status: 'open' });
      for (const [key, at] of Object.entries(UPDATED)) {
        await h.raw(
          `UPDATE appdata.doc SET updated_at = $3::timestamptz WHERE app_id = $1 AND ns = $2 AND key = $4`,
          [a, NS_PROD, at, key]
        );
      }
      await h.raw(
        `UPDATE appdata.doc SET updated_at = '2026-06-01T00:00:00Z' WHERE app_id = $1 OR ns = $2 OR key = 'b_other'`,
        [b, NS_DEV]
      );
      await h.raw(
        `UPDATE appdata.doc SET updated_at = '2026-06-02T00:00:00Z' WHERE app_id = $1 AND key = 'p_b_newest'`,
        [b]
      );
      return { a, b };
    }
    const browse = (
      app: string,
      opts: Partial<Parameters<DocStoreModeration['listByApp']>[2]> = {}
    ) => mod.listByApp(app, NS_PROD, { collection: 'posts', status: 'all', limit: 50, ...opts });
    const keysOf = (rows: { key: string }[]) => rows.map((r) => r.key);

    it('lists one collection of one app, most recently updated first, hidden included, with reports and hidden_by', async () => {
      const { a } = await seedBrowse();
      const rows = await browse(a);
      expect(keysOf(rows)).toEqual(NEWEST_FIRST);
      expect(rows.every((r) => r.collection === 'posts')).toBe(true);
      const byKey = new Map(rows.map((r) => [r.key, r]));
      expect(byKey.get('p_mid')).toMatchObject({ authorUid: VIEWER_2, hiddenBy: MOD });
      expect(byKey.get('p_mid')!.hiddenAt).toBeInstanceOf(Date);
      expect(byKey.get('p_rep')).toMatchObject({ reports: 2, hiddenAt: null });
      expect(byKey.get('p_old')).toMatchObject({ reports: 0, authorUid: VIEWER_1 });
    });

    it('never lists another app, another collection, another namespace, or a private doc; the named app’s shared docs DO list', async () => {
      const { a, b } = await seedBrowse();
      const keys = keysOf(await browse(a));
      expect(keys).not.toContain('p_b_newest');
      expect(keys).not.toContain('b_other');
      expect(keys).not.toContain('p_dev');
      expect(keys).not.toContain('mine');
      // A private collection's documents are per viewer (scope_uid = the viewer), never shared:
      // even naming that collection lists none, while the viewer's own read has it.
      expect(await browse(a, { collection: 'prefs' })).toEqual([]);
      expect(await store.get(ctx(a, NS_PROD, VIEWER_1), PREFS, 'mine')).not.toBeNull();
      // `b` holds a `p_old` too: `a` lists exactly one, and `b` lists only its own.
      expect(keys.filter((k) => k === 'p_old')).toHaveLength(1);
      // Positive controls: each excluded doc IS there for the read that names it.
      expect(keysOf(await browse(b))).toEqual(['p_b_newest', 'p_old']);
      expect(keysOf(await browse(a, { collection: 'board' }))).toEqual(['b_other']);
      expect(
        keysOf(await mod.listByApp(a, NS_DEV, { collection: 'posts', status: 'all', limit: 5 }))
      ).toEqual(['p_dev']);
    });

    it('pages by (updated_at, key) with no repeat and no skip, also within one millisecond', async () => {
      const { a } = await seedBrowse();
      const seen: string[] = [];
      let after: Parameters<DocStoreModeration['listByApp']>[2]['after'];
      for (let i = 0; i < 10; i += 1) {
        const page = await browse(a, { limit: 2, after });
        if (page.length === 0) break;
        seen.push(...keysOf(page));
        after = page[page.length - 1].cursor;
      }
      expect(seen).toEqual(NEWEST_FIRST);
      const [first] = await browse(a, { limit: 1 });
      expect(first.cursor).toEqual({ updatedAt: UPDATED.p_same2, key: 'p_same2' });
    });

    it('status hidden lists only hidden docs; visible only the others', async () => {
      const { a } = await seedBrowse();
      expect(keysOf(await browse(a, { status: 'hidden' }))).toEqual(['p_mid']);
      expect(keysOf(await browse(a, { status: 'visible' }))).toEqual(
        NEWEST_FIRST.filter((k) => k !== 'p_mid')
      );
    });

    it('filters by author', async () => {
      const { a } = await seedBrowse();
      expect(keysOf(await browse(a, { authorUid: VIEWER_2 }))).toEqual(['p_same2', 'p_mid']);
      expect(keysOf(await browse(a, { authorUid: VIEWER_1 }))).toEqual([
        'p_same1',
        'p_rep',
        'p_old',
      ]);
      expect(await browse(a, { authorUid: VIEWER_2, status: 'visible' })).toHaveLength(1);
    });

    it('refuses a missing or bad collection, a bad limit, cursor, author or status, and a rev: namespace', async () => {
      const { a } = await seedBrowse();
      await expectCode(browse(a, { collection: undefined as never }), 'invalid_request');
      await expectCode(browse(a, { collection: 'Bad-Name' }), 'invalid_request');
      await expectCode(browse(a, { limit: 0 }), 'invalid_request');
      await expectCode(browse(a, { limit: 102 }), 'invalid_request');
      await expectCode(browse(a, { authorUid: -3 }), 'invalid_request');
      await expectCode(browse(a, { status: 'open' as never }), 'invalid_request');
      await expectCode(
        browse(a, { after: { updatedAt: '2026-01-04T11:15:00.123Z', key: 'p' } }),
        'invalid_request'
      );
      await expectCode(
        mod.listByApp(a, 'rev:pubreq_MODBR:9001', { collection: 'posts', status: 'all', limit: 5 }),
        'invalid_request'
      );
    });
  });
}

describe('the queue reads what it lists, not the whole app (its own database, so its statistics are its own)', () => {
  let h: Harness;
  let mod: DocStoreModeration;
  beforeAll(async () => {
    h = await createPgliteHarness({ rls: true });
    harnesses.push(h);
    mod = createDocStoreModeration({ db: h.db });
  });
  afterAll(async () => {
    await h?.close();
  });
  const queue = async (app: string, status: 'open' | 'hidden' | 'all') =>
    (await mod.listReported(app, NS_PROD, { status, limit: 50 })).map(
      (r) => `${r.collection}/${r.key}:${r.reports}`
    );

  /** Rows read from `appdata.doc` and `appdata.doc_mark` by the queue statement, from its own executed plan. */
  async function docRowsRead(app: string, status: 'open' | 'hidden' | 'all') {
    const before = h.statements.length;
    await mod.listReported(app, NS_PROD, { status, limit: 51 });
    const st = h.statements.slice(before).find((x) => /ORDER BY q\.reports DESC/.test(x.sql));
    if (!st) throw new Error('queue statement not recorded');
    const [row] = await h.raw(`EXPLAIN (ANALYZE, FORMAT JSON) ${st.sql}`, st.params);
    const plan = (row['QUERY PLAN'] as { Plan: Record<string, unknown> }[])[0].Plan;
    const read = { doc: 0, doc_mark: 0 };
    const walk = (n: Record<string, unknown>) => {
      // Rows a scan of `doc` touched: those it returned AND those its filter threw away (a
      // filter pushed into the scan hides a full read behind a small "Actual Rows").
      const rel = n['Relation Name'];
      if (rel === 'doc' || rel === 'doc_mark') {
        const touched =
          Number(n['Actual Rows'] ?? 0) +
          Number(n['Rows Removed by Filter'] ?? 0) +
          Number(n['Rows Removed by Index Recheck'] ?? 0);
        read[rel] += touched * Number(n['Actual Loops'] ?? 1);
      }
      for (const c of (n.Plans as Record<string, unknown>[] | undefined) ?? []) walk(c);
    };
    walk(plan);
    return read;
  }

  it('with 5,000 shared documents, 3 reported and 5,000 other marks, each view reads a handful of rows', async () => {
    const app = 'ab_MODSCAN';
    // Bulk rows straight into the table: the queue's cost is the question, not the write path.
    await h.raw(
      `INSERT INTO appdata.doc (app_id, ns, coll, scope_uid, key, data, version, seq, author_uid, author_kind)
         SELECT $1, 'prod', 'posts', 0, 'k' || g, '{}', 1, g, 101, 'user' FROM generate_series(1, 5000) g`,
      [app]
    );
    // Many marks that are NOT reports: the queue must not read them.
    await h.raw(
      `INSERT INTO appdata.doc_mark (app_id, ns, coll, key, name, user_id)
         SELECT $1, 'prod', 'posts', 'k' || g, 'vote', 4242 FROM generate_series(1, 5000) g`,
      [app]
    );
    for (const k of ['k1', 'k2', 'k3']) {
      await h.raw(
        `INSERT INTO appdata.doc_mark (app_id, ns, coll, key, name, user_id) VALUES ($1, 'prod', 'posts', $2, 'report', 3101)`,
        [app, k]
      );
    }
    await h.raw(
      `UPDATE appdata.doc SET hidden_at = now(), hidden_by = 9 WHERE app_id = $1 AND key IN ('k3', 'k4')`,
      [app]
    );
    await h.raw(`ANALYZE appdata.doc`);
    await h.raw(`ANALYZE appdata.doc_mark`);
    // Positive control: the queue lists what it should (k4: hidden, never reported).
    expect(await queue(app, 'all')).toEqual([
      'posts/k3:1',
      'posts/k2:1',
      'posts/k1:1',
      'posts/k4:0',
    ]);
    const read = {
      open: await docRowsRead(app, 'open'),
      hidden: await docRowsRead(app, 'hidden'),
      all: await docRowsRead(app, 'all'),
    };
    // A scan of the app would read 5,000 documents or 5,000+ marks; the queue reads the
    // reported and hidden ones.
    expect(read).toEqual({
      open: { doc: expect.any(Number), doc_mark: expect.any(Number) },
      hidden: { doc: expect.any(Number), doc_mark: expect.any(Number) },
      all: { doc: expect.any(Number), doc_mark: expect.any(Number) },
    });
    for (const [view, r] of Object.entries(read)) {
      expect({ view, doc: r.doc <= 10, doc_mark: r.doc_mark <= 10 }).toEqual({
        view,
        doc: true,
        doc_mark: true,
      });
    }
    // Positive control: the reads were measured at all.
    expect(read.open.doc_mark).toBeGreaterThan(0);
  });
});

describe('doc-store moderation on PGlite — RLS disabled: the module predicates alone', () => {
  defineModerationSuite(false);
});

describe('a datastore without the closed-keys table behaves as before it', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createPgliteHarness({ rls: true, docClosed: false });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('a moderator delete closes nothing, the key can be written again, and purge still runs', async () => {
    const store = createDocStore({ db: h.db });
    const mod = createDocStoreModeration({ db: h.db });
    const app = freshApp('noclosed');
    const v1 = ctx(app, NS_PROD, VIEWER_1);
    await store.put(v1, POSTS, 'k', { status: 'open' });
    expect(await mod.delete(app, NS_PROD, 'posts', 'k', MOD)).toMatchObject({
      deleted: true,
      closed: false,
    });
    expect(await store.put(v1, POSTS, 'k', { status: 'again' })).toMatchObject({ version: 1 });
    expect(await mod.listClosed(app, NS_PROD, { limit: 10 })).toEqual([]);
    await expectCode(mod.release(app, NS_PROD, 'posts', 'k'), 'not_found');
    expect(await createDocStoreMaintenance({ db: h.db }).purgeApp(app)).toMatchObject({
      done: true,
    });
  });
});

describe('doc-store moderation on PGlite — RLS on: both layers', () => {
  defineModerationSuite(true);
});

describe('runtime isolation shape of every moderation statement', () => {
  it('every appdata statement carried the bound app id and namespace as $1/$2 and passed the shape scan', () => {
    const statements = harnesses.flatMap((x) => x.statements);
    // Positive control: the recorder saw the assembled moderation SQL itself.
    expect(statements.filter((s) => /SELECT q\.\* FROM \(/.test(s.sql)).length).toBeGreaterThan(10);
    expect(statements.filter((s) => /SET hidden_at = now\(\)/.test(s.sql)).length).toBeGreaterThan(
      5
    );
    expect(
      statements.filter((s) => /ORDER BY q\.reports DESC, q\.updated_at DESC/.test(s.sql)).length
    ).toBeGreaterThan(0);
    expect(harnesses.flatMap((x) => x.violations)).toEqual([]);
  });
});
