import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DocStore } from '~/server/services/apps/doc-store';
import { createDocStore, createDocStoreMaintenance } from '~/server/services/apps/doc-store';
import type { DocCollection, DocStoreContext } from '~/server/services/apps/doc-store.types';
import { createPgliteHarness, type Harness } from './doc-store.harness';
import {
  BOARD,
  decl,
  expectCode,
  freshApp,
  NS_PROD,
  VIEWER_1,
  VIEWER_2,
} from './doc-store.functional';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const CLIPS: DocCollection = {
  name: 'clips',
  config: { ...decl({ visibility: 'shared', write: 'own' }), stampOrigin: 'origin' },
};

describe('stampOrigin: the host sets the origin field on every write', () => {
  let h: Harness;
  let store: DocStore;
  let app: string;
  const as = (writerOrigin: 'com' | 'red' | undefined, viewerUid = VIEWER_1): DocStoreContext => ({
    appId: app,
    ns: NS_PROD,
    viewerUid,
    writerOrigin,
  });
  const stored = async (key: string) => (await store.get(as('com', VIEWER_2), CLIPS, key))?.data;

  beforeAll(async () => {
    h = await createPgliteHarness({ rls: true });
    store = createDocStore({ db: h.db });
    app = freshApp('stamp');
  });
  afterAll(async () => {
    await h?.close();
  });

  it('🔴 a client sending "com" from a .red token is stored as "red"', async () => {
    await store.put(as('red'), CLIPS, 'k1', { url: 'u', origin: 'com' });
    expect(await stored('k1')).toEqual({ url: 'u', origin: 'red' });
  });

  it('a client sending "red" from a .com token keeps "red" (the client may only narrow)', async () => {
    await store.put(as('com'), CLIPS, 'k2', { url: 'u', origin: 'red' });
    expect(await stored('k2')).toEqual({ url: 'u', origin: 'red' });
  });

  it.each([
    ['"com"', 'k3a', { url: 'u', origin: 'com' }],
    ['nothing', 'k3b', { url: 'u' }],
    ['a forged value', 'k3c', { url: 'u', origin: 'anywhere' }],
  ])('a client sending %s from a .com token is stored as "com"', async (_label, key, body) => {
    await store.put(as('com'), CLIPS, key, body);
    expect(await stored(key)).toEqual({ url: 'u', origin: 'com' });
  });

  it('a write with no token origin is stamped "com" unless the client narrows it', async () => {
    await store.put(as(undefined), CLIPS, 'k4', { url: 'u', origin: 'com' });
    expect(await stored('k4')).toEqual({ url: 'u', origin: 'com' });
    await store.put(as(undefined), CLIPS, 'k4r', { url: 'u', origin: 'red' });
    expect(await stored('k4r')).toEqual({ url: 'u', origin: 'red' });
  });

  it('🔴 re-stamps an overwrite: the same author writing the same body from .red stores "red"', async () => {
    await store.put(as('com'), CLIPS, 'k6', { url: 'u', origin: 'com' });
    expect(
      await store.putIfUnchanged(as('red'), CLIPS, 'k6', { url: 'u', origin: 'com' })
    ).toBeNull();
    await store.put(as('red'), CLIPS, 'k6', { url: 'u', origin: 'com' });
    expect(await stored('k6')).toEqual({ url: 'u', origin: 'red' });
  });

  it('an unchanged re-put from the same site is still answered as unchanged', async () => {
    await store.put(as('com'), CLIPS, 'k7', { url: 'u' });
    expect(await store.putIfUnchanged(as('com'), CLIPS, 'k7', { url: 'u' })).not.toBeNull();
  });

  it('stamps a create too', async () => {
    await store.create(as('red'), CLIPS, { url: 'u', origin: 'com' }, { key: 'k8' });
    expect(await stored('k8')).toEqual({ url: 'u', origin: 'red' });
  });

  it('refuses a body that is not an object', async () => {
    await expectCode(
      store.put(as('red'), CLIPS, 'k5', ['not', 'an', 'object'] as unknown as Record<
        string,
        unknown
      >),
      'invalid_request'
    );
  });

  it('🔴 a migration keeps each stamp as stored, and an unstamped document stays unstamped', async () => {
    const UNSTAMPED: DocCollection = { name: 'clips', config: { ...CLIPS.config } };
    delete (UNSTAMPED.config as { stampOrigin?: string }).stampOrigin;
    await store.put(as('red'), CLIPS, 'm1', { url: 'u' });
    await store.put(as('com'), CLIPS, 'm2', { url: 'u' });
    // Written before the collection declared stampOrigin.
    await store.put(as('red'), UNSTAMPED, 'm3', { url: 'u' });
    const maint = createDocStoreMaintenance({ db: h.db });
    let next: Awaited<ReturnType<typeof maint.migrateDocuments>>['next'] = null;
    do {
      const page = await maint.migrateDocuments(
        app,
        CLIPS,
        (data) => (data.seen ? null : { ...data, seen: true, origin: 'com' }),
        { after: next, limit: 1000 }
      );
      expect(page.failed).toBe(0);
      next = page.next;
    } while (next);
    expect(await stored('m1')).toEqual({ url: 'u', seen: true, origin: 'red' });
    expect(await stored('m2')).toEqual({ url: 'u', seen: true, origin: 'com' });
    expect(await stored('m3')).toEqual({ url: 'u', seen: true });
  });

  it('leaves a collection without stampOrigin untouched', async () => {
    await store.put(as('red'), BOARD, 'b1', { origin: 'com' });
    expect((await store.get(as('com', VIEWER_2), BOARD, 'b1'))?.data).toEqual({ origin: 'com' });
  });
});
