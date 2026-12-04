import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DocCollection } from '~/server/services/apps/doc-store.types';
import type { DocStore, DocStoreFeed } from '~/server/services/apps/doc-store';
import type { DocStorePrivateFeed } from '~/server/services/apps/doc-store';
import {
  createDocStore,
  createDocStoreFeed,
  createDocStorePrivateFeed,
  reviewNamespace,
} from '~/server/services/apps/doc-store';
import { sharedMediaRedactionCounter } from '~/server/prom/shared-media-redaction.metrics';
import { createPgliteHarness } from './doc-store.harness';
import type { Harness } from './doc-store.harness';
import { ctx, decl, freshApp, NS_PROD, VIEWER_1, VIEWER_2 } from './doc-store.functional';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const BLOB = 'https://orchestration.civitai.com/v2/consumer/blobs/AbC123.jpeg?sig=x&exp=y';
const PUBLIC = 'https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/abc/width=450/1.jpeg';

const NOTES: DocCollection = { name: 'notes', config: decl({ visibility: 'private' }) };
const GALLERY: DocCollection = {
  name: 'gallery',
  config: decl({ visibility: 'shared', write: 'own', indexes: { link: 'string' } }),
};

/** One document with a link in a nested string, an array, an object key, and an index field. */
const body = () => ({
  title: 'plain text',
  pub: PUBLIC,
  nested: { pic: BLOB, list: [BLOB, 'keep'] },
  byUrl: { [BLOB]: 1, ok: 2 },
});
const redacted = {
  title: 'plain text',
  pub: PUBLIC,
  nested: { pic: '', list: ['', 'keep'] },
  byUrl: { ok: 2 },
};

async function countFor(appId: string) {
  const { values } = await sharedMediaRedactionCounter.get();
  return values.find((v) => v.labels.app_id === appId)?.value ?? 0;
}

describe('shared documents omit orchestrator media links for readers other than the author', () => {
  let h: Harness;
  let store: DocStore;
  let feed: DocStoreFeed;
  let privateFeed: DocStorePrivateFeed;
  let app: string;
  const author = () => ctx(app, NS_PROD, VIEWER_1);
  const other = () => ctx(app, NS_PROD, VIEWER_2);
  const anon = () => ctx(app, NS_PROD, null);

  beforeAll(async () => {
    h = await createPgliteHarness({ rls: true, docLevels: true });
    store = createDocStore({ db: h.db });
    feed = createDocStoreFeed({ db: h.db });
    privateFeed = createDocStorePrivateFeed({ db: h.db });
    app = freshApp('redact');
    await store.put(author(), GALLERY, 'd0', { ...body(), link: 'aaa' });
    await store.put(author(), GALLERY, 'd1', { ...body(), link: BLOB });
    await store.put(author(), GALLERY, 'd2', { ...body(), link: 'zzz' });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('get: another viewer and an anonymous one read the links as "" and lose the linked key', async () => {
    expect((await store.get(other(), GALLERY, 'd0'))?.data).toEqual({ ...redacted, link: 'aaa' });
    expect((await store.get(anon(), GALLERY, 'd1'))?.data).toEqual({ ...redacted, link: '' });
  });

  it('the redaction counter carries the app id and nothing else', async () => {
    const before = await countFor(app);
    await store.get(other(), GALLERY, 'd1');
    expect(await countFor(app)).toBe(before + 1);
    const { values } = await sharedMediaRedactionCounter.get();
    for (const v of values) expect(Object.keys(v.labels)).toEqual(['app_id']);
  });

  it('list: every item is redacted for another viewer', async () => {
    const page = await store.list(other(), GALLERY, {});
    expect(page.items.map((d) => d.data)).toEqual([
      { ...redacted, link: 'aaa' },
      { ...redacted, link: '' },
      { ...redacted, link: 'zzz' },
    ]);
  });

  it('getMany: redacted for another viewer, raw for the author', async () => {
    const [d1] = await store.getMany(other(), GALLERY, ['d1']);
    expect(d1?.data).toEqual({ ...redacted, link: '' });
    const [mine] = await store.getMany(author(), GALLERY, ['d1']);
    expect(mine?.data).toEqual({ ...body(), link: BLOB });
  });

  it('a private collection is its owner\u2019s own and reads raw', async () => {
    await store.put(author(), NOTES, 'n1', body());
    expect((await store.get(author(), NOTES, 'n1'))?.data).toEqual(body());
    expect((await store.list(author(), NOTES, {})).items.map((d) => d.data)).toEqual([body()]);
  });

  it('the author reads their own document raw, on get, list and the write echo', async () => {
    expect((await store.get(author(), GALLERY, 'd1'))?.data).toEqual({ ...body(), link: BLOB });
    const page = await store.list(author(), GALLERY, { author: 'me' });
    expect(page.items.find((d) => d.key === 'd1')?.data).toEqual({ ...body(), link: BLOB });
    const echo = await store.put(author(), GALLERY, 'd3', body());
    expect(echo.data).toEqual(body());
    await store.delete(author(), GALLERY, 'd3');
  });

  it('an app-authored document is redacted for every reader', async () => {
    await h.raw(
      `INSERT INTO appdata.doc (app_id, ns, coll, scope_uid, key, data, version, seq, author_kind)
       VALUES ($1, $2, 'gallery', 0, 'app-1', $3::jsonb, 1, 1, 'app')`,
      [app, NS_PROD, JSON.stringify(body())]
    );
    for (const reader of [author(), other(), anon()]) {
      expect((await store.get(reader, GALLERY, 'app-1'))?.data).toEqual(redacted);
    }
    await h.raw(`DELETE FROM appdata.doc WHERE app_id = $1 AND key = 'app-1'`, [app]);
  });

  it('a sort cursor never carries a linked sort value, and paging still reaches every item', async () => {
    const keys: string[] = [];
    const cursors: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await store.list(other(), GALLERY, { sort: 'link', limit: 1, cursor });
      keys.push(...page.items.map((d) => d.key));
      cursor = page.nextCursor ?? undefined;
      if (cursor) cursors.push(cursor);
    } while (cursor);
    expect(keys).toEqual(['d0', 'd1', 'd2']);
    const encoded = Buffer.from(BLOB, 'utf8').toString('base64url');
    for (const c of cursors) {
      expect(c).not.toContain(encoded);
      expect(Buffer.from(c.split('~')[1] ?? '', 'base64url').toString('utf8')).not.toContain(
        'orchestration'
      );
    }
    // Control: the plain value still travels in the cursor as before.
    expect(cursors[0]).toContain(Buffer.from('aaa', 'utf8').toString('base64url'));
  });

  it('a hand-made cursor whose sort value names orchestrator media is refused', async () => {
    const forged = `sa~${Buffer.from(BLOB.slice(0, 60), 'utf8').toString('base64url')}~d0`;
    await expect(store.list(other(), GALLERY, { sort: 'link', cursor: forged })).rejects.toThrow(
      'invalid cursor'
    );
    // Control: a plain hand-made bound still pages, as cursors always have.
    const plain = `sa~${Buffer.from('aaa', 'utf8').toString('base64url')}~d0`;
    const page = await store.list(other(), GALLERY, { sort: 'link', cursor: plain });
    expect(page.items.map((d) => d.key)).toEqual(['d1', 'd2']);
  });

  it('a by-key cursor naming a hidden document bounds nothing', async () => {
    await h.raw(`UPDATE appdata.doc SET hidden_at = now() WHERE app_id = $1 AND key = 'd1'`, [app]);
    try {
      const page = await store.list(other(), GALLERY, { sort: 'link', cursor: 'sa~.~d1' });
      expect(page.items).toEqual([]);
    } finally {
      await h.raw(`UPDATE appdata.doc SET hidden_at = NULL WHERE app_id = $1 AND key = 'd1'`, [
        app,
      ]);
    }
  });

  it('a descending sort pages through a linked value by key too', async () => {
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await store.list(other(), GALLERY, { sort: '-link', limit: 1, cursor });
      keys.push(...page.items.map((d) => d.key));
      cursor = page.nextCursor ?? undefined;
      if (cursor) expect(cursor).not.toContain(Buffer.from(BLOB).toString('base64url'));
    } while (cursor);
    expect(keys).toEqual(['d2', 'd1', 'd0']);
  });

  it('with content levels on, a by-key cursor naming a document the viewer cannot see bounds nothing', async () => {
    // d0 and d2 rated PG; d1 left unrated, so only its author sees it.
    await h.raw(
      `UPDATE appdata.doc SET level = 1, rated_version = version, rating_status = 'rated'
       WHERE app_id = $1 AND key IN ('d0', 'd2')`,
      [app]
    );
    const leveled = { ...other(), levels: { viewerLevel: 1, domainLevel: 1 } };
    try {
      const page = await store.list(leveled, GALLERY, { sort: 'link', cursor: 'sa~.~d1' });
      expect(page.items).toEqual([]);
      // Control: a plain bound at the same place serves d2.
      const plain = `sa~${Buffer.from('aaa', 'utf8').toString('base64url')}~d0`;
      const after = await store.list(leveled, GALLERY, { sort: 'link', cursor: plain });
      expect(after.items.map((d) => d.key)).toEqual(['d2']);
    } finally {
      await h.raw(
        `UPDATE appdata.doc SET level = NULL, rated_version = NULL, rating_status = NULL
         WHERE app_id = $1 AND key IN ('d0', 'd2')`,
        [app]
      );
    }
  });

  it('the registry feed serves the redacted copy', async () => {
    const head = await feed.feedHead(app);
    const docs = await feed.feedDocuments(app, 'gallery', '', head, 100);
    expect(docs.find((d) => d.key === 'd1')?.data).toEqual({ ...redacted, link: '' });
    const changes = await feed.feedChanges(app, 'gallery', 0, head, 100);
    expect(changes.docs.find((d) => d.key === 'd0')?.data).toEqual({ ...redacted, link: 'aaa' });
  });

  it('the level streams serve the redacted copy; a viewer\u2019s own stream is raw', async () => {
    const head = await feed.feedHead(app);
    const changes = await feed.levelChanges(app, 'gallery', 'none', 0, head, 100);
    expect(changes.docs.find((d) => d.key === 'd1')?.data).toEqual({ ...redacted, link: '' });
    const docs = await feed.levelDocuments(app, 'gallery', 'none', '', head, 100);
    expect(docs.find((d) => d.key === 'd1')?.data).toEqual({ ...redacted, link: '' });
    const own = await privateFeed.viewerDocuments(app, 'gallery', VIEWER_1, null, '', 100);
    expect(own.find((d) => d.key === 'd1')?.data).toEqual({ ...body(), link: BLOB });
  });

  it('a review namespace reads raw for its reviewing moderator', async () => {
    const reqId = freshApp('rev');
    const ns = reviewNamespace(reqId, VIEWER_2);
    await h.raw(
      `INSERT INTO appdata.doc (app_id, ns, coll, scope_uid, key, data, version, seq, author_kind)
       VALUES ($1, $2, 'gallery', 0, 'r1', $3::jsonb, 1, 1, 'app')`,
      [reqId, ns, JSON.stringify(body())]
    );
    expect((await store.get(ctx(reqId, ns, VIEWER_2), GALLERY, 'r1'))?.data).toEqual(body());
  });
});
