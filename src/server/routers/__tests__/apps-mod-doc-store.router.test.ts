import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocStore, DocStoreDb, DocStoreModeration } from '~/server/services/apps/doc-store';
import type * as SubListingService from '~/server/services/blocks/app-sub-listing.service';

/**
 * `apps.mod.docStore.*` end to end below the HTTP layer: the REAL router and its
 * `moderatorProcedure`, the REAL moderation service, and the REAL document store on the
 * embedded Postgres (real migration, least-privilege role, RLS on). Replaced at the
 * boundary only: the main-database rows (`AppBlock`, `User`, the audit table) through the
 * canonical db mock.
 *
 * Every effect is asserted through the store's own VIEWER reads — what an app would see —
 * never by reading back the moderation call's return value.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const h = vi.hoisted(() => ({
  store: undefined as unknown as DocStore,
  mod: undefined as unknown as DocStoreModeration,
}));
vi.mock('~/server/services/apps/doc-store.instance', () => ({ getDocStore: () => h.store }));
vi.mock('~/server/services/apps/doc-store-moderation.instance', () => ({
  getDocStoreModeration: () => h.mod,
}));
// The App Store card sync, recorded at its entry point (its effect on the card rows is covered
// in `app-sub-listing.service.test.ts`).
const cardSync = vi.hoisted(() => ({ calls: [] as unknown[], fail: false }));
vi.mock('~/server/services/blocks/app-sub-listing.service', async (importOriginal) => ({
  ...(await importOriginal<typeof SubListingService>()),
  syncSubListingForSharedRow: vi.fn(async (args: unknown) => {
    cardSync.calls.push(args);
    if (cardSync.fail) throw new Error('store card sync unavailable');
  }),
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { appsModRouter } from '~/server/routers/apps-shared.router';
import { createDocStore, createDocStoreModeration } from '~/server/services/apps/doc-store';
import { getMyDocStoreUsage } from '~/server/services/apps/doc-store-owner-usage.service';
import {
  MOD_APP_CONCURRENCY,
  MOD_BROWSE_PAGE,
  MOD_BULK_HIDE_MAX,
  MOD_QUEUE_DEADLINE_MS,
  MOD_QUEUE_MAX,
  MOD_QUEUE_PER_APP,
} from '~/server/services/apps/doc-store-moderation.service';
import { DocStoreError } from '~/server/services/apps/doc-store.types';
import { importersOf } from '~/server/services/apps/__tests__/import-ledger';
import { APP_LISTING_MODERATION_ACTIONS } from '~/server/schema/blocks/offsite-moderation.schema';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import {
  createPgliteHarness,
  createRealPgHarness,
  REAL_PG_URL,
  type Harness,
} from '~/server/services/apps/__tests__/doc-store.harness';
import {
  BOARD,
  ctx as sctx,
  NS_PROD,
  POSTS,
  VIEWER_1,
  VIEWER_2,
} from '~/server/services/apps/__tests__/doc-store.functional';

const mockRead = dbMock.dbRead;
const mockWrite = dbMock.dbWrite;

// Pairwise-distinct app ids, in an order unlike their creation order.
const APP_A = {
  id: 'apb_MODA',
  blockId: 'mod-a',
  listing: { id: 'apl_moda', slug: 'mod-a-store' },
};
const APP_B = { id: 'apb_MODB', blockId: 'mod-b', listing: null };
const APP_C = { id: 'apb_MODC', blockId: 'mod-c', listing: { id: 'apl_modc', slug: 'mod-c' } };
const APPS = [APP_A, APP_B, APP_C];

const MOD = { id: 8801, isModerator: true, deletedAt: null, bannedAt: null };
const USER = { id: 8802, isModerator: false, deletedAt: null, bannedAt: null };
const R = [5101, 5202, 5303, 5404];

function ctx(user: unknown, cred: Record<string, unknown> = {}) {
  return {
    acceptableOrigin: true,
    user,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: {} as never,
    track: undefined,
    ...cred,
  };
}
const caller = (user: unknown = MOD, cred?: Record<string, unknown>) =>
  appsModRouter.createCaller(ctx(user, cred) as never).docStore;

let harness: Harness;
type AuditRow = { id: string; action: string; before: any; after?: any; [k: string]: unknown };
let audit: AuditRow[];

/**
 * PGlite is ONE session, and the queue runs several per-app transactions at once
 * (`MOD_APP_CONCURRENCY`), which on one session would interleave their `BEGIN`s. So
 * checkouts are serialised here, as a pool of size one would; a real pool gives each its
 * own connection.
 */
function serialised(db: DocStoreDb): DocStoreDb {
  let tail = Promise.resolve();
  return {
    async connect() {
      let unlock!: () => void;
      const prev = tail;
      tail = new Promise<void>((r) => (unlock = r));
      await prev;
      const c = await db.connect();
      return {
        query: (sql, params) => c.query(sql, params),
        release: (err) => {
          c.release(err);
          unlock();
        },
      };
    },
  };
}

beforeAll(async () => {
  // A real server when one is named (its pool connections really run in parallel), else PGlite.
  harness = REAL_PG_URL ? await createRealPgHarness() : await createPgliteHarness({ rls: true });
  const db = harness.concurrent ? harness.db : serialised(harness.db);
  h.store = createDocStore({ db });
  h.mod = createDocStoreModeration({ db });
});
afterAll(async () => {
  await harness?.close();
});

async function reset() {
  await harness.raw(
    `TRUNCATE appdata.doc, appdata.doc_index, appdata.doc_mark, appdata.doc_tomb, appdata.doc_closed,
       appdata.usage_app, appdata.usage_user`
  );
  audit = [];
}

// Spies on the store are restored even when the case that installed them fails.
afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  await reset();
  const toRow = (a: (typeof APPS)[number]) => ({
    id: a.id,
    blockId: a.blockId,
    appListing: a.listing,
  });
  mockRead.appBlock.findUnique.mockImplementation(async ({ where }: any) => {
    const a = APPS.find((x) => x.id === where.id);
    return a ? toRow(a) : null;
  });
  mockRead.appBlock.findMany.mockImplementation(async () => APPS.map(toRow));
  mockRead.user.findMany.mockImplementation(async ({ where }: any) =>
    (where.id.in as number[]).map((id) => ({ id, username: `user${id}` }))
  );
  mockWrite.appListingModerationEvent.create.mockImplementation(async ({ data }: any) => {
    // Distinct, increasing times, as the column default would give one write after another.
    audit.push({ ...data, createdAt: new Date(Date.UTC(2026, 3, 1, 12, 0, audit.length)) });
    return data;
  });
  mockRead.appListingModerationEvent.findMany.mockImplementation(async (args: any) =>
    findAuditRows(args)
  );
  mockWrite.appListingModerationEvent.update.mockImplementation(async ({ where, data }: any) => {
    const row = audit.find((r) => r.id === where.id);
    if (row) Object.assign(row, data);
    return row;
  });
});

/**
 * `appListingModerationEvent.findMany` over the recorded audit rows, for the filters the action
 * log sends: `appListingId` or `slug`, `action: { in }`, and `AND` of `before` json-path
 * equalities; `orderBy` createdAt then id, both desc; `take`, and an id `cursor` with `skip: 1`.
 * Any other filter key fails the test rather than being ignored.
 */
function findAuditRows(args: any) {
  const w = args.where ?? {};
  for (const k of Object.keys(w)) {
    if (!['appListingId', 'slug', 'action', 'AND'].includes(k))
      throw new Error(`unmocked where.${k}`);
  }
  let rows = audit.filter(
    (r) =>
      (w.appListingId === undefined || r.appListingId === w.appListingId) &&
      (w.slug === undefined || r.slug === w.slug) &&
      (w.action?.in === undefined || w.action.in.includes(r.action)) &&
      (w.AND ?? []).every((c: any) => (r.before ?? {})[c.before.path[0]] === c.before.equals)
  );
  rows = [...rows].sort(
    (x: any, y: any) => y.createdAt - x.createdAt || (y.id > x.id ? 1 : y.id < x.id ? -1 : 0)
  );
  if (args.cursor) rows = rows.slice(rows.findIndex((r) => r.id === args.cursor.id) + args.skip);
  return rows.slice(0, args.take).map((r) => ({ ...r }));
}

const v = (app: { id: string }, uid: number | null = VIEWER_1) => sctx(app.id, NS_PROD, uid);
async function report(app: { id: string }, coll: typeof POSTS, key: string, n: number) {
  for (const u of R.slice(0, n)) await h.store.report(v(app, u), coll, key);
}

/**
 * A: posts/a1 ×3, posts/a0 ×3, board/a2 ×1.   B: posts/b1 ×2, posts/b2 ×1.   C: posts/c1 ×3.
 * Every document gets the same update time, so the order is reports, then app, collection
 * and key (all DESC):
 *   C/posts/c1:3, A/posts/a1:3, A/posts/a0:3, B/posts/b1:2, B/posts/b2:1, A/board/a2:1
 * (a1/a0 tie on count, time, app and collection: the per-app SQL orders them by key, and the
 * merge must keep that order.)
 */
async function seedQueue() {
  await h.store.put(v(APP_A), POSTS, 'a1', { status: 'open', score: 5 });
  await h.store.put(v(APP_A), POSTS, 'a0', { status: 'open' });
  await h.store.put(v(APP_A), BOARD, 'a2', { text: 'x' });
  await h.store.put(v(APP_B, VIEWER_2), POSTS, 'b1', { status: 'open' });
  await h.store.put(v(APP_B, VIEWER_2), POSTS, 'b2', { status: 'open' });
  await h.store.put(v(APP_C), POSTS, 'c1', { status: 'open' });
  await h.store.put(v(APP_C), POSTS, 'unreported', { status: 'open' });
  await report(APP_A, POSTS, 'a1', 3);
  await report(APP_A, POSTS, 'a0', 3);
  await report(APP_A, BOARD, 'a2', 1);
  await report(APP_B, POSTS, 'b1', 2);
  await report(APP_B, POSTS, 'b2', 1);
  await report(APP_C, POSTS, 'c1', 3);
  await harness.raw(`UPDATE appdata.doc SET updated_at = '2026-03-01T00:00:00Z'`);
}
const EXPECTED_ORDER = [
  'apb_MODC/posts/c1:3',
  'apb_MODA/posts/a1:3',
  'apb_MODA/posts/a0:3',
  'apb_MODB/posts/b1:2',
  'apb_MODB/posts/b2:1',
  'apb_MODA/board/a2:1',
];
const tag = (i: { appBlockId: string; collection: string; key: string; reports: number }) =>
  `${i.appBlockId}/${i.collection}/${i.key}:${i.reports}`;

describe('access: session moderators only', () => {
  const target = { appBlockId: APP_A.id, collection: 'posts', key: 'a1' };
  const calls = (c: ReturnType<typeof caller>) =>
    [
      ['listReported', () => c.listReported({})],
      ['get', () => c.get(target)],
      ['setHidden', () => c.setHidden({ ...target, hidden: true, reason: 'abuse report' })],
      ['delete', () => c.delete({ ...target, reason: 'abuse report' })],
      ['listClosed', () => c.listClosed({ appBlockId: APP_A.id })],
      ['release', () => c.release({ ...target, reason: 'abuse report' })],
      ['listByApp', () => c.listByApp({ appBlockId: APP_A.id, collection: 'posts' })],
      [
        'bulkHideByAuthor',
        () =>
          c.bulkHideByAuthor({
            appBlockId: APP_A.id,
            authorUid: VIEWER_1,
            collection: 'posts',
            reason: 'spam wave',
          }),
      ],
      ['modActions', () => c.modActions({ appBlockId: APP_A.id })],
      ['appCollections', () => c.appCollections({ appBlockId: APP_A.id })],
    ] as const;

  async function expectRefusedAndUntouched(c: ReturnType<typeof caller>, code: string) {
    for (const [name, run] of calls(c)) {
      await expect(run(), name).rejects.toMatchObject({ code });
    }
    // Nothing was hidden, deleted or audited.
    expect(await h.store.get(v(APP_A), POSTS, 'a1')).not.toBeNull();
    expect(audit).toEqual([]);
  }

  it('a non-moderator session is FORBIDDEN on every procedure', async () => {
    await seedQueue();
    await expectRefusedAndUntouched(caller(USER), 'FORBIDDEN');
  });

  it('no session (what a block token resolves to on tRPC: it is not an API key) is UNAUTHORIZED', async () => {
    await seedQueue();
    await expectRefusedAndUntouched(caller(null), 'UNAUTHORIZED');
  });

  it('a moderator presenting a delegated (OAuth) token instead of a session is FORBIDDEN', async () => {
    await seedQueue();
    await expectRefusedAndUntouched(
      caller(MOD, { apiKeyId: 77, apiKeyType: 'Access', subject: { type: 'oauth', id: 'cli_x' } }),
      'FORBIDDEN'
    );
  });

  it('positive control: the same calls succeed for a moderator session', async () => {
    await seedQueue();
    expect((await caller().listReported({})).items).toHaveLength(6);
    expect((await caller().get(target)).key).toBe('a1');
    expect(
      (await caller().listByApp({ appBlockId: APP_A.id, collection: 'posts' })).items
    ).toHaveLength(2);
    expect(await caller().modActions({ appBlockId: APP_A.id })).toEqual({
      items: [],
      nextCursor: null,
    });
  });
});

/** A synthetic store row for the cap tests, which do not need real documents. */
function fakeRow(key: string, reports: number) {
  const at = new Date('2026-03-01T00:00:00Z');
  return {
    collection: 'posts',
    key,
    reports,
    createdAt: at,
    updatedAt: at,
    authorKind: 'user' as const,
    authorUid: VIEWER_1,
    hiddenAt: null,
    hiddenBy: null,
    sizeBytes: 10,
    version: 1,
    revision: 1,
  };
}

describe('listReported: the cross-app queue', () => {
  it('merges every app: most reports, then app/collection/key as tiebreaks; not truncated', async () => {
    await seedQueue();
    const out = await caller().listReported({});
    expect(out.items.map(tag)).toEqual(EXPECTED_ORDER);
    expect({ truncated: out.truncated, failedApps: out.failedApps }).toEqual({
      truncated: false,
      failedApps: 0,
    });
    const a1 = out.items.find((i) => i.key === 'a1')!;
    expect(a1).toMatchObject({
      appSlug: 'mod-a-store',
      author: { kind: 'user', userId: VIEWER_1, username: `user${VIEWER_1}` },
      hidden: null,
    });
    expect(out.items.find((i) => i.key === 'b1')!.appSlug).toBe('mod-b');
  });

  it('a more recent update outranks the app/collection/key tiebreak, across apps', async () => {
    await seedQueue();
    await harness.raw(
      `UPDATE appdata.doc SET updated_at = '2026-03-02T00:00:00Z' WHERE app_id = $1 AND key = 'a0'`,
      [APP_A.id]
    );
    expect((await caller().listReported({})).items.slice(0, 3).map(tag)).toEqual([
      'apb_MODA/posts/a0:3',
      'apb_MODC/posts/c1:3',
      'apb_MODA/posts/a1:3',
    ]);
  });

  it('asks the store once per app, for one row more than it keeps per app', async () => {
    await seedQueue();
    const spy = vi.spyOn(h.mod, 'listReported');
    await caller().listReported({ status: 'hidden' });
    expect(spy.mock.calls.map((c) => c[0]).sort()).toEqual(APPS.map((a) => a.id).sort());
    expect(spy.mock.calls.map((c) => c[2])).toEqual(
      APPS.map(() => ({ status: 'hidden', limit: MOD_QUEUE_PER_APP + 1, statementTimeoutMs: 5000 }))
    );
  });

  it('truncated when one app has more than the per-app cap; exactly the cap is not', async () => {
    for (const [n, truncated] of [
      [MOD_QUEUE_PER_APP, false],
      [MOD_QUEUE_PER_APP + 1, true],
    ] as const) {
      vi.spyOn(h.mod, 'listReported').mockImplementation(async (appId) =>
        appId === APP_B.id
          ? Array.from({ length: n }, (_, i) => fakeRow(`k${String(i).padStart(3, '0')}`, 1))
          : []
      );
      const out = await caller().listReported({});
      expect({ n, kept: out.items.length, truncated: out.truncated }).toEqual({
        n,
        kept: MOD_QUEUE_PER_APP,
        truncated,
      });
      vi.restoreAllMocks();
    }
  });

  it('truncated when the apps together exceed the total cap, keeping the most reported', async () => {
    // Enough apps that each stays under the per-app cap while the sum exceeds the total cap,
    // so only the TOTAL cap can be what truncates.
    const apps = Math.ceil((MOD_QUEUE_MAX + 1) / MOD_QUEUE_PER_APP) + 1;
    const perApp = Math.ceil((MOD_QUEUE_MAX + 1) / apps);
    expect(perApp).toBeLessThan(MOD_QUEUE_PER_APP);
    mockRead.appBlock.findMany.mockImplementationOnce(async () =>
      Array.from({ length: apps }, (_, i) => ({
        id: `apb_TOT${i}`,
        blockId: `tot${i}`,
        appListing: null,
      }))
    );
    vi.spyOn(h.mod, 'listReported').mockImplementation(async () =>
      Array.from({ length: perApp }, (_, i) => fakeRow(`k${String(i).padStart(3, '0')}`, 1 + i))
    );
    const out = await caller().listReported({});
    expect(out.items).toHaveLength(MOD_QUEUE_MAX);
    expect(out.truncated).toBe(true);
    // Highest counts first, and every row cut was one with the lowest count (1).
    const cut = apps * perApp - MOD_QUEUE_MAX;
    expect(cut).toBeGreaterThan(0);
    expect(out.items[0].reports).toBe(perApp);
    expect(out.items.filter((i) => i.reports === 1)).toHaveLength(apps - cut);
  });

  it('an app whose read fails is skipped and counted; every other app is still listed', async () => {
    await seedQueue();
    const real = h.mod.listReported;
    vi.spyOn(h.mod, 'listReported').mockImplementation(async (appId, ...rest) => {
      if (appId === APP_B.id) throw new Error('storage is busy');
      return real(appId, ...rest);
    });
    const out = await caller().listReported({});
    expect(out.failedApps).toBe(1);
    expect(out.items.map(tag)).toEqual(EXPECTED_ORDER.filter((t) => !t.startsWith(APP_B.id)));
  });

  it('storage switched off is the storage error, never "N apps could not be read"', async () => {
    await seedQueue();
    const configured = h.mod;
    h.mod = createDocStoreModeration({ db: null });
    try {
      await expect(caller().listReported({})).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'document storage is not available',
      });
    } finally {
      h.mod = configured;
    }
  });

  it('an app id the store refuses as malformed fails that app only, never the queue', async () => {
    await seedQueue();
    mockRead.appBlock.findMany.mockImplementationOnce(async () => [
      ...APPS.map((a) => ({ id: a.id, blockId: a.blockId, appListing: a.listing })),
      { id: 'not a valid id!', blockId: 'odd', appListing: null },
    ]);
    const out = await caller().listReported({});
    expect({ failedApps: out.failedApps, items: out.items.map(tag) }).toEqual({
      failedApps: 1,
      items: EXPECTED_ORDER,
    });
  });

  it('keeps exactly 2 per-app store calls in flight (MOD_APP_CONCURRENCY), never more', async () => {
    // Half the store's pool: the literal is the requirement, not the constant.
    expect(MOD_APP_CONCURRENCY).toBe(2);
    // More apps than the limit, and store calls that overlap for as long as they are allowed
    // to, so an unbounded fan-out would reach the app count instead of the limit.
    const ids = Array.from({ length: MOD_APP_CONCURRENCY + 3 }, (_, i) => `apb_FAN${i}`);
    mockRead.appBlock.findMany.mockImplementationOnce(async () =>
      ids.map((id) => ({ id, blockId: id.toLowerCase(), appListing: null }))
    );
    let inFlight = 0;
    let peak = 0;
    const spy = vi.spyOn(h.mod, 'listReported').mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight -= 1;
      return [];
    });
    await caller().listReported({});
    expect({ calls: spy.mock.calls.length, peak }).toEqual({
      calls: ids.length,
      peak: 2,
    });
  });

  it('each per-app transaction runs under a 5s statement_timeout, set in its BEGIN', async () => {
    await seedQueue();
    const spy = vi.spyOn(h.mod, 'listReported');
    const before = harness.statements.length;
    await caller().listReported({});
    expect(spy.mock.calls.map((c) => c[2].statementTimeoutMs)).toEqual(APPS.map(() => 5000));
    // The real transactions: every statement of this read ran in a transaction whose BEGIN set
    // it, in each of the apps.
    const ran = harness.statements.slice(before);
    expect(new Set(ran.map((st) => st.app))).toEqual(new Set(APPS.map((a) => a.id)));
    expect(ran.map((st) => st.statementTimeoutMs)).toEqual(ran.map(() => 5000));
  });

  it('a per-app read that hits its statement timeout lands in failedApps; the others list', async () => {
    await seedQueue();
    const real = h.mod.listReported;
    vi.spyOn(h.mod, 'listReported').mockImplementation(async (appId, ns, opts) => {
      if (appId === APP_B.id) {
        throw Object.assign(new Error('canceling statement due to statement timeout'), {
          code: '57014',
        });
      }
      return real(appId, ns, opts);
    });
    const out = await caller().listReported({});
    expect({ failedApps: out.failedApps, truncated: out.truncated }).toEqual({
      failedApps: 1,
      truncated: false,
    });
    expect(out.items.map(tag)).toEqual(EXPECTED_ORDER.filter((t) => !t.startsWith(APP_B.id)));
  });

  it('apps not started by the 20s deadline are not read: failedApps and truncated, partial items', async () => {
    await seedQueue();
    const real = h.mod.listReported;
    const t0 = Date.now();
    const read: string[] = [];
    vi.spyOn(h.mod, 'listReported').mockImplementation(async (appId, ns, opts) => {
      // The clock passes the deadline as the SECOND read starts: both concurrency slots have
      // already passed the deadline check, and the third app checks only once one of them
      // finishes, whichever finishes first (a real pool runs them in parallel).
      if (read.push(appId) === 2) vi.setSystemTime(t0 + MOD_QUEUE_DEADLINE_MS + 1);
      return real(appId, ns, opts);
    });
    vi.useFakeTimers({ toFake: ['Date'], now: t0 });
    try {
      const out = await caller().listReported({});
      // Two start at once (the concurrency), so the deadline stops only the third.
      expect(read).toHaveLength(2);
      expect({ failedApps: out.failedApps, truncated: out.truncated }).toEqual({
        failedApps: 1,
        truncated: true,
      });
      expect(new Set(out.items.map((i) => i.appBlockId))).toEqual(new Set(read));
    } finally {
      vi.useRealTimers();
    }
    expect(MOD_QUEUE_DEADLINE_MS).toBe(20_000);
  });
});

describe('get', () => {
  it('returns the data and the author for a moderator; an unknown doc or app is NOT_FOUND', async () => {
    await seedQueue();
    const doc = await caller().get({ appBlockId: APP_A.id, collection: 'posts', key: 'a1' });
    expect(doc).toMatchObject({
      data: { status: 'open', score: 5 },
      reports: 3,
      author: { userId: VIEWER_1, username: `user${VIEWER_1}` },
      hidden: null,
    });
    await expect(
      caller().get({ appBlockId: APP_A.id, collection: 'posts', key: 'nope' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      caller().get({ appBlockId: 'apb_NOPE', collection: 'posts', key: 'a1' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // Not audited: a shared document is readable by every viewer of the app.
    expect(audit).toEqual([]);
  });
});

describe('setHidden / delete: effects through the app reads, and the audit trail', () => {
  const A1 = { appBlockId: APP_A.id, collection: 'posts', key: 'a1' };

  it('hide: the app reads not found; audited BEFORE the change with a snapshot and no content', async () => {
    await seedQueue();
    let visibleWhenAudited: boolean | null = null;
    mockWrite.appListingModerationEvent.create.mockImplementationOnce(async ({ data }: any) => {
      visibleWhenAudited = (await h.store.get(v(APP_A), POSTS, 'a1')) !== null;
      audit.push({ ...data });
      return data;
    });
    const out = await caller().setHidden({ ...A1, hidden: true, reason: 'spam report' });
    expect(out).toMatchObject({ changed: true, auditEventId: expect.stringMatching(/^alme_/) });
    expect(visibleWhenAudited).toBe(true);
    expect(await h.store.get(v(APP_A), POSTS, 'a1')).toBeNull();
    expect((await h.store.list(v(APP_A), POSTS)).items.map((d) => d.key)).toEqual(['a0']);

    expect(audit).toHaveLength(1);
    const [row] = audit;
    expect(row).toMatchObject({
      id: out.auditEventId,
      action: 'storage-doc-hide',
      actorUserId: MOD.id,
      reason: 'spam report',
      appListingId: 'apl_moda',
      slug: 'mod-a-store',
      before: {
        appBlockId: APP_A.id,
        ns: 'prod',
        collection: 'posts',
        key: 'a1',
        authorUserId: VIEWER_1,
        reports: 3,
        reportsTotal: 3,
        hiddenAt: null,
        version: 1,
        dataMd5: expect.stringMatching(/^[0-9a-f]{32}$/),
      },
      after: { outcome: 'applied', changed: true },
    });
    // The content itself never enters the audit row.
    expect(JSON.stringify(row)).not.toContain('"open"');
    expect(APP_LISTING_MODERATION_ACTIONS as readonly string[]).toContain(row.action);

    // The queue still shows it, as hidden, to moderators.
    const hidden = await caller().listReported({ status: 'hidden' });
    expect(hidden.items.map((i) => [i.key, i.hidden?.byUserId, i.hidden?.byUsername])).toEqual([
      ['a1', MOD.id, `user${MOD.id}`],
    ]);
    expect((await caller().listReported({})).items.map((i) => i.key)).not.toContain('a1');
  });

  it('unhide restores it to the app and is audited as its own action', async () => {
    await seedQueue();
    await caller().setHidden({ ...A1, hidden: true, reason: 'spam report' });
    await caller().setHidden({ ...A1, hidden: false, reason: 'reviewed, fine' });
    expect(await h.store.get(v(APP_A), POSTS, 'a1')).toMatchObject({ key: 'a1' });
    expect(audit.map((r) => r.action)).toEqual(['storage-doc-hide', 'storage-doc-unhide']);
    expect(audit[1].before.hiddenBy).toBe(MOD.id);
  });

  it('delete: gone for the app, usage refunded, audited', async () => {
    await seedQueue();
    const before = await h.store.usage(v(APP_A));
    const doc = await caller().get(A1);
    const out = await caller().delete({ ...A1, reason: 'illegal content' });
    expect(out).toMatchObject({ deleted: true, sizeBytes: doc.sizeBytes });
    expect(await h.store.get(v(APP_A), POSTS, 'a1')).toBeNull();
    expect(await h.store.usage(v(APP_A))).toEqual({
      app: { bytes: before.app.bytes - doc.sizeBytes, docs: before.app.docs - 1 },
      viewer: { bytes: before.viewer!.bytes - doc.sizeBytes, docs: before.viewer!.docs - 1 },
    });
    expect(audit.map((r) => [r.action, r.after?.outcome])).toEqual([
      ['storage-doc-delete', 'applied'],
    ]);
    await expect(caller().get(A1)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('acting on app A leaves the other apps exactly as they were', async () => {
    await seedQueue();
    const others = async () =>
      Promise.all(
        [APP_B, APP_C].map(async (app) => ({
          list: (await h.store.list(v(app), POSTS)).items.map((d) => [d.key, d.version]),
          usage: await h.store.usage(v(app)),
        }))
      );
    const before = await others();
    await caller().setHidden({ ...A1, hidden: true, reason: 'spam report' });
    await caller().delete({ ...A1, reason: 'illegal content' });
    await caller().delete({
      appBlockId: APP_A.id,
      collection: 'board',
      key: 'a2',
      reason: 'spam x',
    });
    expect(await others()).toEqual(before);
    // An app's key cannot be reached through another app's id.
    await expect(
      caller().delete({ appBlockId: APP_A.id, collection: 'posts', key: 'b1', reason: 'spam x' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await h.store.get(v(APP_B, VIEWER_2), POSTS, 'b1')).not.toBeNull();
  });

  it('a missing document is NOT_FOUND before any audit row is written', async () => {
    await seedQueue();
    await expect(
      caller().setHidden({ ...A1, key: 'nope', hidden: true, reason: 'spam report' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      caller().delete({ ...A1, key: 'nope', reason: 'spam report' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(audit).toEqual([]);
  });

  it('a deleted key is listed as closed until a moderator releases it; the release is audited', async () => {
    await seedQueue();
    await caller().delete({ ...A1, reason: 'illegal content' });
    await expect(
      h.store.put(v(APP_A), POSTS, 'a1', { status: 'open', score: 5 })
    ).rejects.toMatchObject({ code: 'moderator_removed' });
    expect((await caller().listClosed({ appBlockId: APP_A.id })).items).toEqual([
      {
        collection: 'posts',
        key: 'a1',
        closedAt: expect.any(Date),
        closedBy: { userId: MOD.id, username: `user${MOD.id}` },
        author: { userId: VIEWER_1, username: `user${VIEWER_1}` },
      },
    ]);

    expect(await caller().release({ ...A1, reason: 'reviewed on appeal' })).toMatchObject({
      released: true,
    });
    expect(audit.map((r) => [r.action, r.after?.outcome])).toEqual([
      ['storage-doc-delete', 'applied'],
      ['storage-doc-release', 'applied'],
    ]);
    expect(audit[1]).toMatchObject({
      actorUserId: MOD.id,
      reason: 'reviewed on appeal',
      before: { appBlockId: APP_A.id, collection: 'posts', key: 'a1' },
      after: { closedBy: MOD.id, authorUserId: VIEWER_1 },
    });
    expect((await caller().listClosed({ appBlockId: APP_A.id })).items).toEqual([]);
    expect(await h.store.put(v(APP_A), POSTS, 'a1', { status: 'open' })).toMatchObject({
      version: 1,
    });

    // A key that is not closed: NOT_FOUND, and the audit row says it failed.
    await expect(caller().release({ ...A1, reason: 'reviewed on appeal' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(audit[2]).toMatchObject({
      action: 'storage-doc-release',
      after: { outcome: 'failed' },
    });
  });

  it('when the audit row cannot be written, nothing is hidden or deleted', async () => {
    await seedQueue();
    mockWrite.appListingModerationEvent.create.mockRejectedValue(
      Object.assign(new Error('violates check constraint "app_listing_mod_events_action_check"'), {
        code: 'P2010',
      })
    );
    await expect(
      caller().setHidden({ ...A1, hidden: true, reason: 'spam report' })
    ).rejects.toThrow();
    await expect(caller().delete({ ...A1, reason: 'spam report' })).rejects.toThrow();
    expect(await h.store.get(v(APP_A), POSTS, 'a1')).not.toBeNull();
  });

  it('an action carrying the revision the moderator saw is refused once the author edits', async () => {
    await seedQueue();
    const seen = await caller().get(A1);
    await h.store.put(v(APP_A), POSTS, 'a1', { status: 'edited', score: 1 });
    await expect(
      caller().delete({ ...A1, revision: seen.revision, reason: 'illegal content' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      caller().setHidden({ ...A1, hidden: true, revision: seen.revision, reason: 'spam report' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await h.store.get(v(APP_A), POSTS, 'a1')).toMatchObject({ version: 2 });
    expect(audit).toEqual([]);
    // The current revision goes through.
    const now = await caller().get(A1);
    await caller().delete({ ...A1, revision: now.revision, reason: 'illegal content' });
    expect(await h.store.get(v(APP_A), POSTS, 'a1')).toBeNull();
  });

  it('a stale row cannot delete a key its author deleted and re-created (version 1 again)', async () => {
    await seedQueue();
    const A2 = { appBlockId: APP_A.id, collection: 'board', key: 'a2' };
    const seen = await caller().get(A2);
    await h.store.delete(v(APP_A), BOARD, 'a2');
    await h.store.put(v(APP_A), BOARD, 'a2', { text: 'new, unreviewed' });
    await expect(
      caller().delete({ ...A2, revision: seen.revision, reason: 'illegal content' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await h.store.get(v(APP_A), BOARD, 'a2')).toMatchObject({
      version: 1,
      data: { text: 'new, unreviewed' },
    });
  });

  it('every store action is bound to the audited snapshot revision', async () => {
    await seedQueue();
    const hide = vi.spyOn(h.mod, 'setHidden');
    const del = vi.spyOn(h.mod, 'delete');
    await caller().setHidden({ ...A1, hidden: true, reason: 'spam report' });
    await caller().setHidden({ ...A1, hidden: false, reason: 'reviewed, fine' });
    await caller().delete({ ...A1, reason: 'illegal content' });
    expect(hide.mock.calls.map((c) => c[6])).toEqual([
      { ifRevision: audit[0].before.revision },
      { ifRevision: audit[1].before.revision },
    ]);
    expect(del.mock.calls.map((c) => c[4])).toEqual([MOD.id]);
    expect(del.mock.calls.map((c) => c[5])).toEqual([{ ifRevision: audit[2].before.revision }]);
    // Unhide moved the revision, so each action carried its own snapshot's.
    expect(audit[2].before.revision).not.toBe(audit[0].before.revision);
  });

  it('an edit landing between the audit snapshot and the action: CONFLICT, stamped failed, nothing hidden', async () => {
    await seedQueue();
    const real = h.mod.setHidden;
    vi.spyOn(h.mod, 'setHidden').mockImplementationOnce(async (...args) => {
      await h.store.put(v(APP_A), POSTS, 'a1', { status: 'edited in the gap' });
      return real(...args);
    });
    await expect(
      caller().setHidden({ ...A1, hidden: true, reason: 'spam report' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(audit.map((r) => [r.action, r.after?.outcome])).toEqual([
      ['storage-doc-hide', 'failed'],
    ]);
    expect(await h.store.get(v(APP_A), POSTS, 'a1')).toMatchObject({
      data: { status: 'edited in the gap' },
    });
  });

  it('a delete landing between the audit snapshot and the action: NOT_FOUND, stamped failed', async () => {
    await seedQueue();
    const real = h.mod.setHidden;
    vi.spyOn(h.mod, 'setHidden').mockImplementationOnce(async (...args) => {
      await h.store.delete(v(APP_A), POSTS, 'a1');
      return real(...args);
    });
    await expect(
      caller().setHidden({ ...A1, hidden: true, reason: 'spam report' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(audit.map((r) => r.after?.outcome)).toEqual(['failed']);
  });

  it('a store refusal after the audit row is stamped failed; any other error unknown', async () => {
    await seedQueue();
    vi.spyOn(h.mod, 'setHidden')
      .mockRejectedValueOnce(new DocStoreError('rate_limited', 'storage is busy; retry'))
      .mockRejectedValueOnce(new Error('connection reset after commit'));
    await expect(
      caller().setHidden({ ...A1, hidden: true, reason: 'spam report' })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    await expect(
      caller().setHidden({ ...A1, hidden: true, reason: 'spam report' })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(audit.map((r) => [r.action, r.after?.outcome])).toEqual([
      ['storage-doc-hide', 'failed'],
      ['storage-doc-hide', 'unknown'],
    ]);
  });

  it('dismiss: reviewed and kept — leaves the queue, stays visible to the app, audited', async () => {
    await seedQueue();
    await new Promise((r) => setTimeout(r, 5)); // past PGlite's millisecond clock tick
    const seen = await caller().get(A1);
    const out = await caller().dismissReports({
      ...A1,
      revision: seen.revision,
      reason: 'reviewed, within the rules',
    });
    expect(out).toMatchObject({ dismissed: 3, auditEventId: expect.stringMatching(/^alme_/) });
    expect((await caller().listReported({})).items.map((i) => i.key)).not.toContain('a1');
    expect(await h.store.get(v(APP_A), POSTS, 'a1')).not.toBeNull();
    expect(audit.map((r) => [r.action, r.before.reports, r.after?.outcome])).toEqual([
      ['storage-doc-dismiss', 3, 'applied'],
    ]);
    expect(APP_LISTING_MODERATION_ACTIONS as readonly string[]).toContain('storage-doc-dismiss');
    expect((await caller().get(A1)).reports).toBe(0);
  });

  it('dismiss is refused on a hidden document (unhide first); the refusal is audited as failed', async () => {
    await seedQueue();
    await caller().setHidden({ ...A1, hidden: true, reason: 'spam report' });
    await expect(
      caller().dismissReports({ ...A1, reason: 'reviewed, within the rules' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(audit.map((r) => [r.action, r.after?.outcome])).toEqual([
      ['storage-doc-hide', 'applied'],
      ['storage-doc-dismiss', 'failed'],
    ]);
    // Still hidden, its reports still open, and still listed for moderators.
    expect((await caller().get(A1)).reports).toBe(3);
    expect((await caller().listReported({ status: 'hidden' })).items.map((i) => i.key)).toEqual([
      'a1',
    ]);
  });

  it('dismissed, then hidden, then deleted: audits record 0 open of 3 reports; the hidden view still lists it', async () => {
    await seedQueue();
    await new Promise((r) => setTimeout(r, 5)); // past PGlite's millisecond clock tick
    await caller().dismissReports({ ...A1, reason: 'reviewed, within the rules' });
    await caller().setHidden({ ...A1, hidden: true, reason: 'second look: spam' });
    // Zero open reports, yet listed for moderators (and only there).
    expect(
      (await caller().listReported({ status: 'hidden' })).items.map((i) => [i.key, i.reports])
    ).toEqual([['a1', 0]]);
    expect((await caller().listReported({})).items.map((i) => i.key)).not.toContain('a1');
    await caller().delete({ ...A1, reason: 'illegal content' });
    expect(audit.map((r) => [r.action, r.before.reports, r.before.reportsTotal])).toEqual([
      ['storage-doc-dismiss', 3, 3],
      ['storage-doc-hide', 0, 3],
      ['storage-doc-delete', 0, 3],
    ]);
  });

  it('the audit total counts report-mark AND report-API reports once each', async () => {
    await seedQueue();
    // a1 holds three report-mark reports (R[0..2]). Two report-API reports join it: one from a
    // viewer who had not reported (a new row, no tally) and one from R[0], who had (no new row).
    await h.store.report(v(APP_A, VIEWER_2), POSTS, 'a1');
    await h.store.report(v(APP_A, R[0]), POSTS, 'a1');
    await caller().setHidden({ ...A1, hidden: true, reason: 'mixed reports' });
    expect(audit.map((r) => [r.action, r.before.reports, r.before.reportsTotal])).toEqual([
      ['storage-doc-hide', 4, 4],
    ]);
  });

  it('a reason is required and bounded', async () => {
    await seedQueue();
    await expect(caller().delete({ ...A1, reason: '  ' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(
      caller().setHidden({ ...A1, hidden: true, reason: 'x'.repeat(1001) })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await h.store.get(v(APP_A), POSTS, 'a1')).not.toBeNull();
  });
});

describe("the item's App Store card follows a moderator hide or delete, as for legacy shared rows", () => {
  const A1 = { appBlockId: APP_A.id, collection: 'posts', key: 'a1' };
  // Scoped to the document's author: the same key in another collection may be another item.
  const hidden = {
    appBlockId: APP_A.id,
    itemKey: 'a1',
    change: 'hidden',
    authorUserId: VIEWER_1,
    moderatorId: MOD.id,
  };
  beforeEach(() => {
    cardSync.calls = [];
    cardSync.fail = false;
  });

  it('hide hides the card; hiding an already-hidden document hides it again', async () => {
    await seedQueue();
    await caller().setHidden({ ...A1, hidden: true, reason: 'spam report' });
    await caller().setHidden({ ...A1, hidden: true, reason: 'spam report' });
    expect(cardSync.calls).toEqual([hidden, hidden]);
  });

  it('unhide leaves the card for a moderator to restore', async () => {
    await seedQueue();
    await caller().setHidden({ ...A1, hidden: true, reason: 'spam report' });
    await caller().setHidden({ ...A1, hidden: false, reason: 'reviewed, fine' });
    expect(cardSync.calls).toEqual([hidden]);
  });

  it('delete hides the card', async () => {
    await seedQueue();
    await caller().delete({ ...A1, reason: 'illegal content' });
    expect(cardSync.calls).toEqual([hidden]);
  });

  it('a document no user authored backs no card: hiding or deleting it touches none', async () => {
    // An app-authored document (seeded directly: no viewer writes one), charged to the app only.
    await harness.raw(
      `INSERT INTO appdata.doc (app_id, ns, coll, scope_uid, key, data, version, seq, author_kind)
       VALUES ($1, 'prod', 'tallies', 0, 'a1', '{}', 1, 1, 'app')`,
      [APP_A.id]
    );
    await harness.raw(
      `INSERT INTO appdata.usage_app (app_id, ns, bytes, docs, last_seq)
       SELECT d.app_id, d.ns, d.size_bytes, 1, 1 FROM appdata.doc d WHERE d.app_id = $1`,
      [APP_A.id]
    );
    const counter = { appBlockId: APP_A.id, collection: 'tallies', key: 'a1' };
    await caller().setHidden({ ...counter, hidden: true, reason: 'spam report' });
    await caller().delete({ ...counter, reason: 'illegal content' });
    expect(cardSync.calls).toEqual([]);
  });

  it('an action that did not happen touches no card', async () => {
    await seedQueue();
    await expect(
      caller().delete({ appBlockId: APP_A.id, collection: 'posts', key: 'b1', reason: 'spam x' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(cardSync.calls).toEqual([]);
  });

  it('a failing card sync never fails the action', async () => {
    await seedQueue();
    cardSync.fail = true;
    await expect(caller().delete({ ...A1, reason: 'illegal content' })).resolves.toMatchObject({
      deleted: true,
    });
    expect(cardSync.calls).toEqual([hidden]);
    expect(await h.store.get(v(APP_A), POSTS, 'a1')).toBeNull();
  });
});

/**
 * The per-app browse fixture. APP_A, shared, by updated_at (pairwise distinct, none equal to any
 * count asserted): posts/s1 (V1) < posts/s2 (V2) < board/s3 (V1) < posts/s4 (V1, hidden by MOD)
 * < posts/s5 (V1, 2 reports). APP_B holds a doc by V1 under a key APP_A also has, updated LATER
 * than all of them, and APP_C one more by V1, so an app filter that leaked would show them first.
 */
const BROWSE_UPDATED: [string, string][] = [
  ['s1', '2026-04-02T03:04:05.000000Z'],
  ['s2', '2026-04-03T06:07:08.000000Z'],
  ['s3', '2026-04-05T09:10:11.000000Z'],
  ['s4', '2026-04-07T12:13:14.000000Z'],
  ['s5', '2026-04-11T15:16:17.000000Z'],
];
async function seedBrowse() {
  await h.store.put(v(APP_A), POSTS, 's1', { status: 'open' });
  await h.store.put(v(APP_A, VIEWER_2), POSTS, 's2', { status: 'open' });
  await h.store.put(v(APP_A), BOARD, 's3', { text: 'x' });
  await h.store.put(v(APP_A), POSTS, 's4', { status: 'open' });
  await h.store.put(v(APP_A), POSTS, 's5', { status: 'open' });
  await report(APP_A, POSTS, 's5', 2);
  await h.mod.setHidden(APP_A.id, NS_PROD, 'posts', 's4', true, MOD.id);
  await h.store.put(v(APP_B), POSTS, 's1', { status: 'open' });
  await h.store.put(v(APP_C), POSTS, 'c_only', { status: 'open' });
  for (const [key, at] of BROWSE_UPDATED) {
    await harness.raw(
      `UPDATE appdata.doc SET updated_at = $2::timestamptz WHERE app_id = $1 AND key = $3`,
      [APP_A.id, at, key]
    );
  }
  await harness.raw(
    `UPDATE appdata.doc SET updated_at = '2026-05-01T00:00:00Z' WHERE app_id IN ($1, $2)`,
    [APP_B.id, APP_C.id]
  );
}
const ctag = (i: { collection: string; key: string }) => `${i.collection}/${i.key}`;
const POSTS_A = { appBlockId: APP_A.id, collection: 'posts' };

describe('listByApp: one collection of one app, most recently updated first', () => {
  it('lists the collection, hidden INCLUDED by default (All), with hidden_by and reports', async () => {
    await seedBrowse();
    const out = await caller().listByApp(POSTS_A);
    expect(out.app).toEqual({ appBlockId: APP_A.id, slug: 'mod-a-store' });
    expect(out.items.map(ctag)).toEqual(['posts/s5', 'posts/s4', 'posts/s2', 'posts/s1']);
    expect(out.nextCursor).toBeNull();
    const s4 = out.items.find((i) => i.key === 's4')!;
    expect(s4.hidden).toMatchObject({ byUserId: MOD.id, byUsername: `user${MOD.id}` });
    expect(s4.hidden!.at).toBeInstanceOf(Date);
    expect(out.items.find((i) => i.key === 's5')).toMatchObject({ reports: 2, hidden: null });
    expect(out.items.find((i) => i.key === 's2')!.author).toEqual({
      kind: 'user',
      userId: VIEWER_2,
      username: `user${VIEWER_2}`,
    });
    // Another collection is another read.
    expect((await caller().listByApp({ ...POSTS_A, collection: 'board' })).items.map(ctag)).toEqual(
      ['board/s3']
    );
    // A read: nothing audited.
    expect(audit).toEqual([]);
  });

  it('a collection is REQUIRED: no all-collections read', async () => {
    await seedBrowse();
    await expect(
      caller().listByApp({ appBlockId: APP_A.id } as Parameters<
        ReturnType<typeof caller>['listByApp']
      >[0])
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('never lists another app’s documents, even the same author, collection and key', async () => {
    await seedBrowse();
    const a = await caller().listByApp({ ...POSTS_A, authorUid: VIEWER_1 });
    expect(a.items.map(ctag)).toEqual(['posts/s5', 'posts/s4', 'posts/s1']);
    const b = await caller().listByApp({ appBlockId: APP_B.id, collection: 'posts' });
    expect(b.items.map(ctag)).toEqual(['posts/s1']);
    expect(b.app.slug).toBe('mod-b');
  });

  it('status hidden lists the hidden doc only', async () => {
    await seedBrowse();
    const out = await caller().listByApp({ ...POSTS_A, status: 'hidden' });
    expect(out.items.map(ctag)).toEqual(['posts/s4']);
  });

  it(`pages ${MOD_BROWSE_PAGE} at a time by (updated_at, key): no repeat, no skip, null at the end`, async () => {
    expect(MOD_BROWSE_PAGE).toBe(50);
    const total = MOD_BROWSE_PAGE + 7;
    for (let i = 0; i < total; i += 1) {
      await h.store.put(v(APP_A), POSTS, `p${String(i).padStart(3, '0')}`, { status: 'open' });
    }
    // Every doc in ONE microsecond-distinct second, so the order is updated_at alone, and the
    // keyset must carry the microseconds.
    await harness.raw(
      `UPDATE appdata.doc SET updated_at = '2026-04-20T00:00:00Z'::timestamptz
         + (substr(key, 2)::int * interval '1 microsecond') WHERE app_id = $1`,
      [APP_A.id]
    );
    const first = await caller().listByApp(POSTS_A);
    expect(first.items).toHaveLength(MOD_BROWSE_PAGE);
    expect(first.items[0].key).toBe(`p${String(total - 1).padStart(3, '0')}`);
    expect(first.nextCursor).not.toBeNull();
    const second = await caller().listByApp({ ...POSTS_A, cursor: first.nextCursor! });
    expect(second.nextCursor).toBeNull();
    const keys = [...first.items, ...second.items].map((i) => i.key);
    expect(keys).toEqual(
      Array.from({ length: total }, (_, i) => `p${String(total - 1 - i).padStart(3, '0')}`)
    );
  });

  it('a malformed cursor is BAD_REQUEST; an unknown app NOT_FOUND', async () => {
    await seedBrowse();
    for (const cursor of ['not-base64-json', Buffer.from('["x","k"]').toString('base64url')]) {
      await expect(caller().listByApp({ ...POSTS_A, cursor })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    }
    await expect(
      caller().listByApp({ appBlockId: 'apb_NOPE', collection: 'posts' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('runs in a transaction whose BEGIN set the 5s statement_timeout', async () => {
    await seedBrowse();
    const before = harness.statements.length;
    await caller().listByApp(POSTS_A);
    // The real BEGIN, parsed by the harness: every statement of the read ran under it.
    const ran = harness.statements.slice(before);
    expect(ran.length).toBeGreaterThan(0);
    expect(new Set(ran.map((st) => st.app))).toEqual(new Set([APP_A.id]));
    expect(ran.map((st) => st.statementTimeoutMs)).toEqual(ran.map(() => 5000));
  });

  it('a statement timeout in the store answers TIMEOUT (retry), not a 500', async () => {
    await seedBrowse();
    // The store's own client, on which the browse statement fails as Postgres fails it when
    // `statement_timeout` fires (SQLSTATE 57014). Everything else runs for real.
    const timingOut: DocStoreDb = {
      async connect() {
        const c = await harness.db.connect();
        return {
          query: async (sql, params) => {
            if (/ORDER BY d\.updated_at DESC, d\.key DESC/.test(sql)) {
              throw Object.assign(new Error('canceling statement due to statement timeout'), {
                code: '57014',
              });
            }
            return c.query(sql, params);
          },
          release: (err) => c.release(err),
        };
      },
    };
    const saved = h.mod;
    h.mod = createDocStoreModeration({
      db: harness.concurrent ? timingOut : serialised(timingOut),
    });
    try {
      await expect(caller().listByApp(POSTS_A)).rejects.toMatchObject({
        code: 'TIMEOUT',
        message: 'storage took too long to answer; retry',
      });
    } finally {
      h.mod = saved;
    }
    // Positive control: the same read through the unwrapped store answers.
    expect((await caller().listByApp(POSTS_A)).items.length).toBeGreaterThan(0);
  });
});

describe('the owner storage-usage read: the same per-app bounds as the queue', () => {
  it('each per-app usage transaction runs under the 5s statement_timeout', async () => {
    await seedQueue();
    const before = harness.statements.length;
    const out = await getMyDocStoreUsage(VIEWER_1);
    expect(out.status).toBe('ok');
    // The real BEGINs, parsed by the harness: one transaction per owned app, each with it.
    const ran = harness.statements.slice(before);
    expect(new Set(ran.map((st) => st.app))).toEqual(new Set(APPS.map((a) => a.id)));
    expect(ran.map((st) => st.statementTimeoutMs)).toEqual(ran.map(() => 5000));
  });
});

describe('appCollections: what the browse picks from', () => {
  it('lists the shared collections of the approved manifest, sorted; private ones left out', async () => {
    mockRead.appBlock.findUnique.mockImplementation(async ({ where, select }: any) => {
      const a = APPS.find((x) => x.id === where.id);
      if (!a) return null;
      if (select?.manifest) {
        return {
          manifest: {
            scopes: ['apps:storage'],
            storage: {
              collections: {
                zeta: { visibility: 'shared', write: 'own' },
                alpha: { visibility: 'shared', write: 'own' },
                mine: { visibility: 'private' },
              },
            },
          },
        };
      }
      return { id: a.id, blockId: a.blockId, appListing: a.listing };
    });
    const out = await caller().appCollections({ appBlockId: APP_A.id });
    expect(out).toEqual({
      app: { appBlockId: APP_A.id, slug: 'mod-a-store' },
      collections: ['alpha', 'zeta'],
    });
  });
});

describe('bulkHideByAuthor: one author’s visible docs in one collection of one app', () => {
  it('hides exactly that author’s visible docs there, each audited as a hide', async () => {
    await seedBrowse();
    const out = await caller().bulkHideByAuthor({
      ...POSTS_A,
      authorUid: VIEWER_1,
      reason: 'spam wave',
    });
    // s5, s1 were visible in posts; s4 was already hidden; s2 is another author's; s3 is in board.
    expect(out).toEqual({ hidden: 2, skipped: 0, more: false });
    expect(await h.store.get(v(APP_A), POSTS, 's5')).toBeNull();
    expect(await h.store.get(v(APP_A), POSTS, 's1')).toBeNull();
    expect(await h.store.get(v(APP_A), BOARD, 's3')).not.toBeNull();
    expect(await h.store.get(v(APP_A, VIEWER_2), POSTS, 's2')).not.toBeNull();
    // The same author's docs in other apps are untouched.
    expect(await h.store.get(v(APP_B), POSTS, 's1')).not.toBeNull();
    expect(await h.store.get(v(APP_C), POSTS, 'c_only')).not.toBeNull();
    expect(
      audit.map((r) => [r.action, r.before.collection, r.before.key, r.before.bulkByAuthor])
    ).toEqual([
      ['storage-doc-hide', 'posts', 's5', VIEWER_1],
      ['storage-doc-hide', 'posts', 's1', VIEWER_1],
    ]);
    expect(audit.every((r) => r.reason === 'spam wave' && r.actorUserId === MOD.id)).toBe(true);
    expect(audit.every((r) => r.after?.outcome === 'applied')).toBe(true);
    const listed = await caller().listByApp({ ...POSTS_A, authorUid: VIEWER_1 });
    expect(listed.items.every((i) => i.hidden?.byUserId === MOD.id)).toBe(true);
  });

  it('is idempotent: a repeat hides nothing and writes no audit row', async () => {
    await seedBrowse();
    const input = { ...POSTS_A, authorUid: VIEWER_1, reason: 'spam wave' };
    await caller().bulkHideByAuthor(input);
    const rows = audit.length;
    expect(await caller().bulkHideByAuthor(input)).toEqual({ hidden: 0, skipped: 0, more: false });
    expect(audit).toHaveLength(rows);
  });

  it(`stops at MOD_BULK_HIDE_MAX (${MOD_BULK_HIDE_MAX}) and says more remain; the next call finishes`, async () => {
    const total = MOD_BULK_HIDE_MAX + 3;
    for (let i = 0; i < total; i += 1) {
      await h.store.put(v(APP_A, VIEWER_2), POSTS, `w${String(i).padStart(3, '0')}`, {
        status: 'open',
      });
    }
    const input = { ...POSTS_A, authorUid: VIEWER_2, reason: 'spam wave' };
    expect(await caller().bulkHideByAuthor(input)).toEqual({
      hidden: MOD_BULK_HIDE_MAX,
      skipped: 0,
      more: true,
    });
    expect(await caller().bulkHideByAuthor(input)).toEqual({ hidden: 3, skipped: 0, more: false });
  });

  it('a document that changed after it was listed is skipped, never hidden', async () => {
    await seedBrowse();
    const real = h.mod.listByApp;
    // The listing answers from before an edit: s5 at an older revision than it now has.
    vi.spyOn(h.mod, 'listByApp').mockImplementation(async (appId, ns, opts) =>
      (await real(appId, ns, opts)).map((r) =>
        r.key === 's5' ? { ...r, revision: r.revision - 1 } : r
      )
    );
    const out = await caller().bulkHideByAuthor({
      ...POSTS_A,
      authorUid: VIEWER_1,
      reason: 'spam wave',
    });
    expect(out).toEqual({ hidden: 1, skipped: 1, more: false });
    expect(await h.store.get(v(APP_A), POSTS, 's5')).not.toBeNull();
    expect(await h.store.get(v(APP_A), POSTS, 's1')).toBeNull();
  });

  it('a reason and a collection are required', async () => {
    await expect(
      caller().bulkHideByAuthor({ ...POSTS_A, authorUid: VIEWER_1, reason: 'x' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller().bulkHideByAuthor({
        appBlockId: APP_A.id,
        authorUid: VIEWER_1,
        reason: 'spam wave',
      } as Parameters<ReturnType<typeof caller>['bulkHideByAuthor']>[0])
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

describe('modActions: who hid, unhid, dismissed or deleted what in one app', () => {
  it('lists the app’s actions newest first, a deleted doc’s included, and filters to one doc', async () => {
    await seedBrowse();
    await caller().setHidden({
      appBlockId: APP_A.id,
      collection: 'posts',
      key: 's5',
      hidden: true,
      reason: 'first action',
    });
    await caller().delete({
      appBlockId: APP_A.id,
      collection: 'board',
      key: 's3',
      reason: 'second action',
    });
    // Another app's action must not appear in APP_A's log.
    await caller().setHidden({
      appBlockId: APP_C.id,
      collection: 'posts',
      key: 'c_only',
      hidden: true,
      reason: 'other app',
    });
    const log = await caller().modActions({ appBlockId: APP_A.id });
    expect(
      log.items.map((i) => [i.action, i.collection, i.key, i.reason, i.actor.username, i.outcome])
    ).toEqual([
      ['delete', 'board', 's3', 'second action', `user${MOD.id}`, 'applied'],
      ['hide', 'posts', 's5', 'first action', `user${MOD.id}`, 'applied'],
    ]);
    expect(log.nextCursor).toBeNull();
    const one = await caller().modActions({ appBlockId: APP_A.id, collection: 'board', key: 's3' });
    expect(one.items.map((i) => i.action)).toEqual(['delete']);
    // APP_B has no listing: the log is read by slug, and still bound to the app.
    expect((await caller().modActions({ appBlockId: APP_B.id })).items).toEqual([]);
  });

  it('pages by event id', async () => {
    await seedBrowse();
    for (const key of ['s1', 's5']) {
      await caller().setHidden({
        appBlockId: APP_A.id,
        collection: 'posts',
        key,
        hidden: true,
        reason: `hide ${key}`,
      });
    }
    const first = await caller().modActions({ appBlockId: APP_A.id, limit: 1 });
    expect(first.items.map((i) => i.key)).toEqual(['s5']);
    const second = await caller().modActions({
      appBlockId: APP_A.id,
      limit: 1,
      cursor: first.nextCursor!,
    });
    expect(second.items.map((i) => i.key)).toEqual(['s1']);
    expect(second.nextCursor).toBeNull();
  });

  it('a key without its collection is BAD_REQUEST', async () => {
    await expect(caller().modActions({ appBlockId: APP_A.id, key: 's1' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });
});

describe('the moderation operations are reachable from the moderator service only', () => {
  // Structural, not spelled: the operations live on a separate object, and the modules that can
  // obtain one are pinned by parsing every import in src (`import-ledger.ts`), failing when the
  // set grows OR shrinks.
  it('only the moderation service imports the moderation instance', () => {
    expect(importersOf('server/services/apps/doc-store-moderation.instance')).toEqual([
      'server/services/apps/doc-store-moderation.service.ts',
    ]);
  });

  it('only the moderation instance obtains the factory from the store module', () => {
    expect(importersOf('server/services/apps/doc-store', 'createDocStoreModeration')).toEqual([
      'server/services/apps/doc-store-moderation.instance.ts',
    ]);
  });

  it('the viewer store the block-token routes hold carries no moderator operation', () => {
    const store = createDocStore({ db: null });
    expect(Object.keys(store).sort()).toEqual(
      [
        'create',
        'delete',
        'get',
        'getMany',
        'isUsable',
        'limits',
        'list',
        // The report API's write: the VIEWER's own report row, which moderators then read.
        'report',
        'put',
        // A shared put that would change nothing: the caller's OWN document only.
        'putIfUnchanged',
        'usage',
        'viewerLimits',
      ].sort()
    );
  });
});
