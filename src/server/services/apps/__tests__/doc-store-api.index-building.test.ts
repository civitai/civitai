// Setup-order import: installs the env mock with the test RSA keypair BEFORE the block-token
// service and the middleware read it at module load.
import '~/__tests__/setup';
import { Readable } from 'stream';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import type * as AppBlocksFlag from '~/server/services/app-blocks-flag';
import type * as FliptClient from '~/server/flipt/client';
import type * as SessionClientModule from '~/server/auth/session-client';
import type { DocStore } from '~/server/services/apps/doc-store';
import type { DocCollection } from '~/server/services/apps/doc-store.types';
import { createLuaRedis, type LuaRedis } from '~/server/utils/__tests__/redis-lua-harness';
import { createPgliteHarness, type Harness } from './doc-store.harness';
import { decl } from './doc-store.functional';

/**
 * An index a reindex run is still building, end to end through the REAL storage route and the REAL
 * document store (PGlite, RLS on): behind `app-blocks-storage-index-backfill`, a list filtering or
 * sorting on it answers `409 index_building` with `Retry-After`, never a partial list, and `info`
 * reports each declared index `building` or `ready`. With the flag off the same requests answer
 * as before reindex runs existed. Replaced at the boundary only: the Postgres rows the resolver
 * reads, the runs table's one read (`buildingIndexesFor`, raw SQL on the main database; its SQL is
 * exercised on a real database in `storage-migration-run.sql.test.ts`), Redis, the session hub and
 * the flags.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const h = vi.hoisted(() => ({
  store: undefined as unknown as DocStore,
  users: new Map<number, unknown>(),
  backfillFlag: true,
  /** Every entity id the backfill flag was evaluated for. */
  backfillEntities: [] as (string | undefined)[],
  /** The runs-table rows `buildingIndexesFor` reads: (app block id, collection, ops). */
  runs: [] as { app: string; collection: string; ops: unknown }[],
}));

const BACKFILL_FLAG = 'app-blocks-storage-index-backfill';
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const real = await importOriginal<typeof FliptClient>();
  const isFlipt = async (flag: string, entityId?: string, context?: unknown) => {
    if (flag === BACKFILL_FLAG) {
      h.backfillEntities.push(entityId);
      return h.backfillFlag;
    }
    return real.isFlipt(flag, entityId, context as never);
  };
  return { ...real, isFlipt, readFliptBoolean: async () => false };
});
vi.mock('~/server/services/app-blocks-flag', async (importOriginal) => ({
  ...(await importOriginal<typeof AppBlocksFlag>()),
  isAppBlocksRuntimeEnabled: vi.fn(async () => true),
  isAppBlocksEnabled: vi.fn(async () => true),
  isAppBlocksAuthorEnabled: vi.fn(async () => true),
}));
vi.mock('~/server/auth/session-client', async (importOriginal) => ({
  ...(await importOriginal<typeof SessionClientModule>()),
  sessionClient: { getSessionUserById: vi.fn(async (id: number) => h.users.get(id) ?? null) },
}));
vi.mock('~/server/services/apps/doc-store.instance', () => ({ getDocStore: () => h.store }));

import { BlockTokenService } from '~/server/services/block-token.service';
import { createDocStore } from '~/server/services/apps/doc-store';
import { OnboardingSteps } from '~/server/common/enums';
import storageRoute from '~/pages/api/v1/blocks/storage/[[...path]]';

void loggingMock;

// Distinctive ids, none of which appears in a fixture value.
const V1 = 731_406;
const SCOPES = ['apps:storage'];
const MANIFEST = {
  scopes: SCOPES,
  storage: {
    collections: {
      cards: { visibility: 'private', indexes: { phase: 'string', rank: 'number' } },
    },
  },
};
const CARDS: DocCollection = {
  name: 'cards',
  config: decl({ visibility: 'private', indexes: { phase: 'string', rank: 'number' } }),
};

type AppRow = { id: string; appId: string; blockId: string; status: string; manifest: unknown };
let apps: AppRow[] = [];
let appSeq = 0;
function freshApp(): AppRow {
  appSeq += 1;
  const row = {
    id: `apb_IXB${appSeq}`,
    appId: `appblk-ixb${appSeq}`,
    blockId: `index-building-${appSeq}`,
    status: 'approved',
    manifest: MANIFEST,
  };
  apps.push(row);
  return row;
}

let lua: LuaRedis;
const kv = new Map<string, string>();
function installRedis() {
  kv.clear();
  lua = createLuaRedis(1_930_367_167_000);
  redisMock.redis.get.mockImplementation(async (key: string) => kv.get(key) ?? null);
  redisMock.redis.set.mockImplementation(async (key: string, value: unknown) => {
    kv.set(key, String(value));
    return 'OK';
  });
  redisMock.redis.incrBy.mockImplementation(async (key: string, by: number) => {
    const value = Number(kv.get(key) ?? 0) + by;
    kv.set(key, String(value));
    return value;
  });
  redisMock.redis.expire.mockImplementation(async () => true);
  redisMock.redis.ttl.mockImplementation(async () => -1);
  redisMock.redis.eval.mockImplementation(
    (script: string, options: { keys: string[]; arguments: string[] }) => lua.eval(script, options)
  );
}

function installDb() {
  dbMock.dbRead.appBlock.findUnique.mockImplementation(
    async ({
      where,
    }: {
      where: { id?: string; blockId?: string; appId_blockId?: { appId: string; blockId: string } };
    }) => {
      const pair = where.appId_blockId;
      return (
        apps.find((a) =>
          pair
            ? a.appId === pair.appId && a.blockId === pair.blockId
            : where.blockId !== undefined
            ? a.blockId === where.blockId
            : a.id === where.id
        ) ?? null
      );
    }
  );
  dbMock.dbRead.account.count.mockResolvedValue(0);
  // `buildingIndexesFor`: its parameters are (app block id, collection filter twice).
  dbMock.dbWrite.$queryRaw.mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    if (!strings.join('?').includes('app_storage_migration_runs')) return [];
    const [app, collection] = values as [string, string | null];
    return h.runs
      .filter((r) => r.app === app && (collection === null || r.collection === collection))
      .map((r) => ({ collection: r.collection, ops: r.ops }));
  }) as never);
}

async function mint(app: AppRow): Promise<string> {
  const { token } = await BlockTokenService.sign({
    userId: V1,
    blockId: app.blockId,
    appId: app.appId,
    appBlockId: app.id,
    blockInstanceId: `bki_${app.id}`,
    scopes: SCOPES,
    ctx: {},
    maxBrowsingLevel: 1,
    domain: 'green',
  });
  return token;
}

type Reply = { status: number; body: unknown; headers: Record<string, unknown> };
async function get(
  token: string,
  path: string,
  query: Record<string, string> = {}
): Promise<Reply> {
  const segments = path.split('/').filter(Boolean);
  const req = Object.assign(Readable.from([]), {
    method: 'GET',
    url: `/api/v1/blocks/storage${path}`,
    query: { ...(segments.length ? { path: segments } : {}), ...query },
    headers: { authorization: `Bearer ${token}` },
    socket: { remoteAddress: '198.51.100.9' },
  }) as unknown as NextApiRequest;
  const headers: Record<string, unknown> = {};
  let status = 0;
  let body: unknown;
  const res = {
    statusCode: 0,
    status(code: number) {
      status = code;
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
      return res;
    },
    end: () => res,
    send: () => res,
    setHeader(k: string, v: unknown) {
      headers[k.toLowerCase()] = v;
      return res;
    },
    getHeader: (k: string) => headers[k.toLowerCase()],
    removeHeader: () => res,
    writeHead: () => res,
    on: () => res,
  };
  await storageRoute(req, res as unknown as NextApiResponse);
  return { status, body, headers };
}

const keysOf = (r: Reply) => (r.body as { items: { key: string }[] }).items.map((d) => d.key);
const codeOf = (r: Reply) => (r.body as { code?: string }).code;

let harness: Harness;
beforeAll(async () => {
  harness = await createPgliteHarness({ rls: true });
  h.store = createDocStore({ db: harness.db });
});
afterAll(async () => {
  await harness?.close();
});
beforeEach(() => {
  apps = [];
  h.runs = [];
  h.backfillFlag = true;
  h.backfillEntities = [];
  h.users.clear();
  h.users.set(V1, {
    id: V1,
    username: 'index_building_user',
    createdAt: new Date('2020-01-01T00:00:00Z'),
    emailVerified: new Date('2020-01-02T00:00:00Z'),
    onboarding: OnboardingSteps.Buzz,
    bannedAt: null,
    muted: false,
    isModerator: false,
    tier: 'free',
  });
  installRedis();
  installDb();
});

/** An app with three stored cards and an open reindex run building `rank` on `cards`. */
async function seeded() {
  const A = freshApp();
  const who = { appId: A.id, ns: 'prod', viewerUid: V1 };
  await h.store.put(who, CARDS, 'c-1', { phase: 'live', rank: 30 });
  await h.store.put(who, CARDS, 'c-2', { phase: 'shut', rank: 10 });
  await h.store.put(who, CARDS, 'c-3', { phase: 'live', rank: 20 });
  h.runs.push({ app: A.id, collection: 'cards', ops: [{ op: 'reindex', build: ['rank'] }] });
  return { A, token: await mint(A) };
}

describe('flag on: an index a reindex run is building', () => {
  it('🔴 a sort or filter on it answers 409 index_building with Retry-After; lists on ready indexes and by key are served', async () => {
    const { A, token } = await seeded();
    for (const query of [{ sort: 'rank' }, { sort: '-rank' }, { 'where[rank]': '30' }] as Record<
      string,
      string
    >[]) {
      const r = await get(token, '/cards', query);
      expect({ query, status: r.status, code: codeOf(r), retry: r.headers['retry-after'] }).toEqual(
        {
          query,
          status: 409,
          code: 'index_building',
          retry: '30',
        }
      );
    }
    const ready = await get(token, '/cards', { 'where[phase]': 'live' });
    expect([ready.status, keysOf(ready)]).toEqual([200, ['c-1', 'c-3']]);
    const byKey = await get(token, '/cards');
    expect([byKey.status, keysOf(byKey)]).toEqual([200, ['c-1', 'c-2', 'c-3']]);
    // Evaluated per app, by the app block id; only for the lists that use an index.
    expect(h.backfillEntities).toEqual([A.id, A.id, A.id, A.id]);
  });

  it('info reports each declared index building or ready', async () => {
    const { token } = await seeded();
    const r = await get(token, '');
    expect(r.status).toBe(200);
    const cards = (r.body as { collections: Record<string, Record<string, unknown>> }).collections
      .cards;
    expect([cards.indexes, cards.indexStates]).toEqual([
      { phase: 'string', rank: 'number' },
      { phase: 'ready', rank: 'building' },
    ]);
  });

  it('once no run builds it, the sort is served over every document', async () => {
    const { token } = await seeded();
    h.runs = [];
    const r = await get(token, '/cards', { sort: 'rank' });
    expect([r.status, keysOf(r)]).toEqual([200, ['c-2', 'c-3', 'c-1']]);
  });
});

describe('flag off: as before reindex runs', () => {
  it('🔴 the same list is served and info carries no index states', async () => {
    const { token } = await seeded();
    h.backfillFlag = false;
    const list = await get(token, '/cards', { sort: 'rank' });
    expect([list.status, keysOf(list)]).toEqual([200, ['c-2', 'c-3', 'c-1']]);
    const info = await get(token, '');
    const cards = (info.body as { collections: Record<string, Record<string, unknown>> })
      .collections.cards;
    expect(Object.hasOwn(cards, 'indexStates')).toBe(false);
  });
});
