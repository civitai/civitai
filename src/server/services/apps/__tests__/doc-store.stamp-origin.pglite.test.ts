import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DocStore } from '~/server/services/apps/doc-store';
import { createDocStore } from '~/server/services/apps/doc-store';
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
  });

  it('refuses a body that is not an object', async () => {
    await expectCode(store.put(as('red'), CLIPS, 'k5', ['not', 'an', 'object']), 'invalid_request');
  });

  it('leaves a collection without stampOrigin untouched', async () => {
    await store.put(as('red'), BOARD, 'b1', { origin: 'com' });
    expect((await store.get(as('com', VIEWER_2), BOARD, 'b1'))?.data).toEqual({ origin: 'com' });
  });
});
