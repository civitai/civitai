// Setup-order import: installs the env mock with the test RSA keypair BEFORE the block-token
// service and the middleware read it at module load.
import '~/__tests__/setup';
import { createHash, createHmac } from 'crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { Readable } from 'stream';
import type { NextApiRequest, NextApiResponse } from 'next';
import promClient from 'prom-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import type * as AppBlocksFlag from '~/server/services/app-blocks-flag';
import type * as FliptClient from '~/server/flipt/client';
import type * as SessionClientModule from '~/server/auth/session-client';
import type * as Moderation from '~/server/services/apps/shared-data-moderation';
import type * as SubListingService from '~/server/services/blocks/app-sub-listing.service';
import type * as ImportGrants from '~/server/services/apps/storage-import-grant.service';
import type { SharedTextScan } from '~/server/services/apps/shared-data-moderation';
import type { DocStore } from '~/server/services/apps/doc-store';
import { createLuaRedis, type LuaRedis } from '~/server/utils/__tests__/redis-lua-harness';
import { createPgliteHarness, type Harness } from './doc-store.harness';

/**
 * App Storage READ HOOKS on the read path, end to end: a REAL signed block token → the REAL
 * `withBlockScope` → the REAL page handler → the REAL resolver → the REAL read-hook client
 * (`doc-store-read-hook.ts`) → the REAL document store on an embedded Postgres with RLS. The
 * harness is `doc-store-api.hooks.test.ts`'s (the same boundary mocks).
 *
 * The runner is reached over real loopback HTTP: a STUB runner that speaks the signed read contract
 * (and `/v1/check`, for the write hook on `cards`) and can be made to fail in each way the read path
 * must fail closed on; and, for the seam, the REAL runner in read mode (its Fastify app, worker
 * pool and QuickJS sandbox).
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const RUNNER_SECRET = 'storage-hook-read-runner-test-secret-0123456789';
const WRITE_RUNNER_SECRET = 'storage-hook-runner-test-secret-0123456789abcdef';
const OFFLINE_FLAG = 'app-blocks-storage-hook-runner-offline';

const h = vi.hoisted(() => ({
  store: undefined as unknown as DocStore,
  users: new Map<number, unknown>(),
  offline: new Set<string>(),
  fliptCalls: [] as { flag: string; entityId?: string }[],
  flagsOn: new Set<string>(),
}));

vi.mock('~/server/flipt/client', async (importOriginal) => {
  const real = await importOriginal<typeof FliptClient>();
  return {
    ...real,
    isFlipt: async (flag: string, entityId?: string) => {
      h.fliptCalls.push({ flag, entityId });
      if (flag === OFFLINE_FLAG) return entityId !== undefined && h.offline.has(entityId);
      return h.flagsOn.has(flag);
    },
    readFliptBoolean: async () => false,
  };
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
vi.mock('~/server/services/blocks/app-sub-listing.service', async (importOriginal) => ({
  ...(await importOriginal<typeof SubListingService>()),
  syncSubListingForSharedRow: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/apps/shared-data-moderation', async (importOriginal) => {
  const real = await importOriginal<typeof Moderation>();
  const clean = (): SharedTextScan => ({ leafCount: 1, overflow: null, hits: [] });
  return {
    ...real,
    scanSharedData: vi.fn(async () => clean()),
    scanCounterKey: vi.fn(async () => clean()),
    recordSharedDataScan: vi.fn(async () => undefined),
  };
});
vi.mock('~/server/services/apps/app-data-shadow.service', () => ({ shadowAppDataList: vi.fn() }));
vi.mock('~/server/services/apps/storage-import-grant.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImportGrants>()),
  getStorageImportGrant: vi.fn(async () => ({ collections: ['cards'], access: 'read' })),
  importGrantCovers: vi.fn(() => true),
}));

import { BlockTokenService } from '~/server/services/block-token.service';
import { createDocStore } from '~/server/services/apps/doc-store';
import { DEFAULT_DOC_STORE_LIMITS } from '~/server/services/apps/doc-store.types';
import { OnboardingSteps } from '~/server/common/enums';
import { shadowAppDataList } from '~/server/services/apps/app-data-shadow.service';
import { resetHookSourceCacheForTests } from '~/server/services/apps/doc-store-hook';
import {
  READ_CLIENT_MS_PER_DOC,
  READ_CLIENT_MS_PER_KIB,
  READ_RUNNER_SETUP_MS,
  readHookClientTimeoutMs,
} from '~/server/services/apps/doc-store-read-hook';
import storageRoute from '~/pages/api/v1/blocks/storage/[[...path]]';

// ---------------------------------------------------------------------------
// The fixture read hook: a real ES module (the real runner evaluates it) and the same rule as a
// function (the stub answers from it). The title's prefix picks the behaviour.
// ---------------------------------------------------------------------------

/** A private orchestrator media link (the shape `shared-private-media-urls.ts` redacts). */
const BLOB = 'https://orchestration.civitai.com/v2/consumer/blobs/AbC123.jpeg?sig=x&exp=y';

const READ_SRC = `export default function read({ body, viewer, from }) {
  const t = typeof body.title === 'string' ? body.title : '';
  if (t.startsWith('HIDE')) return { hide: true };
  if (t.startsWith('THROW')) throw new Error('read hook broke on ' + t);
  if (t.startsWith('SAME')) return { body };
  if (t.startsWith('BADSCHEMA')) return { body: { title: 7 } };
  if (t.startsWith('LEAK')) return { body: { title: t, img: ${JSON.stringify(BLOB)} } };
  if (t.startsWith('LOOP')) { for (;;) {} }
  return { body: { title: t + '|' + (viewer.userId === null ? 'anon' : viewer.userId) + '|' + (from === null ? 'own' : from) } };
}
`;
/** The importing app's own read hook on its own `cards`: never the one an import runs. */
const F_READ_SRC = `export default function read({ body }) { return { body: { title: 'F-OWN' } }; }
`;
/** Allows every write; the stub records what it was shown. */
const WRITE_SRC = `export default function check() { return { allow: true }; }
`;

type ReadDocIn = {
  key: string;
  body: Record<string, unknown>;
  version: number;
  createdAt: string;
  updatedAt: string;
  author: { kind: 'user'; isViewer: boolean } | { kind: 'app' };
  parent?: string | null;
};
type ReadIn = {
  op: 'read';
  collection: string;
  app: { blockId: string };
  from: string | null;
  viewer: { userId: number | null };
  docs: ReadDocIn[];
};
type DocOut =
  | { key: string; body: Record<string, unknown> }
  | { key: string; hide: true; cause?: string };
type PageOut = { kind: 'docs'; docs: DocOut[] } | { kind: 'fault'; cause: string; detail: string };

function decideRead(src: 'R' | 'F', input: ReadIn): PageOut {
  const docs: DocOut[] = [];
  for (const d of input.docs) {
    if (src === 'F') {
      docs.push({ key: d.key, body: { title: 'F-OWN' } });
      continue;
    }
    const t = typeof d.body.title === 'string' ? d.body.title : '';
    if (t.startsWith('LOOP')) return { kind: 'fault', cause: 'timeout', detail: 'deadline' };
    if (t.startsWith('HIDE')) docs.push({ key: d.key, hide: true });
    else if (t.startsWith('THROW')) docs.push({ key: d.key, hide: true, cause: 'error' });
    else if (t.startsWith('SAME')) docs.push({ key: d.key, body: d.body });
    else if (t.startsWith('BADSCHEMA')) docs.push({ key: d.key, body: { title: 7 } });
    else if (t.startsWith('LEAK')) docs.push({ key: d.key, body: { title: t, img: BLOB } });
    // Over the stored-document cap: the real runner would hide it itself; the site checks too.
    else if (t.startsWith('BIG'))
      docs.push({ key: d.key, body: { title: t, pad: 'x'.repeat(65_600) } });
    else {
      const who = input.viewer.userId === null ? 'anon' : input.viewer.userId;
      docs.push({ key: d.key, body: { title: `${t}|${who}|${input.from ?? 'own'}` } });
    }
  }
  return { kind: 'docs', docs };
}

const sha = (s: string) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
const READ_SHA = sha(READ_SRC);
const F_READ_SHA = sha(F_READ_SRC);
const WRITE_SHA = sha(WRITE_SRC);
/** A pinned read hook whose source row is missing. */
const MISSING_SHA = 'f'.repeat(64);
const SOURCES: Record<string, string> = {
  [READ_SHA]: READ_SRC,
  [F_READ_SHA]: F_READ_SRC,
  [WRITE_SHA]: WRITE_SRC,
};

const hookOf = (sha256: string) => ({
  file: `hooks/${sha256.slice(0, 12)}.js`,
  sha256,
  timeoutMs: 200,
});
const cardSchema = (maxLength: number) => ({
  type: 'object',
  required: ['title'],
  additionalProperties: false,
  properties: { title: { type: 'string', maxLength } },
});

const SCOPES = ['apps:storage', 'apps:storage:publish'];
const CONSUMER_SCOPES = ['apps:storage', 'apps:storage:import'];

/** P: `cards` (schema, an index, a write hook and a read hook), `free` (read hook, no schema), `plain` (no read hook), `ghost` (a read hook whose source is missing). */
const pManifest = (titleMax = 40) => ({
  scopes: SCOPES,
  storage: {
    collections: {
      cards: {
        visibility: 'shared',
        write: 'own',
        schema: cardSchema(titleMax),
        indexes: { title: 'string' },
        hook: hookOf(WRITE_SHA),
        readHook: hookOf(READ_SHA),
      },
      free: { visibility: 'shared', write: 'own', readHook: hookOf(READ_SHA) },
      plain: { visibility: 'shared', write: 'own', indexes: { rank: 'number' } },
      ghost: { visibility: 'shared', write: 'own', readHook: hookOf(MISSING_SHA) },
    },
  },
});
/** F imports P's `cards` (read) and has a read-hooked `cards` of its own. */
const fManifest = (pBlockId: string) => ({
  scopes: CONSUMER_SCOPES,
  storage: {
    collections: { cards: { visibility: 'private', readHook: hookOf(F_READ_SHA) } },
    imports: [{ from: pBlockId, collections: ['cards'], access: 'read' }],
  },
});

type AppRow = { id: string; appId: string; blockId: string; status: string; manifest: unknown };
let apps: AppRow[] = [];
let seq = 0;
function appRow(label: string, manifest: unknown): AppRow {
  const row = {
    id: `apb_rh${label}${seq}`,
    appId: `appblk-rh${label}${seq}`,
    blockId: `rh-${label}-${seq}`,
    status: 'approved',
    manifest,
  };
  apps.push(row);
  return row;
}
function freshApps() {
  seq += 1;
  const P = appRow('p', pManifest());
  const F = appRow('f', fManifest(P.blockId));
  return { P, F };
}

const V1 = 731_011;
const V2 = 731_018;
function user(id: number) {
  return {
    id,
    username: `readhooks_${id}`,
    createdAt: new Date('2020-01-01T00:00:00Z'),
    emailVerified: new Date('2020-01-02T00:00:00Z'),
    onboarding: OnboardingSteps.Buzz,
    bannedAt: null,
    muted: false,
    isModerator: false,
    tier: 'free',
  };
}

const kv = new Map<string, { value: string; ttl: number }>();
let lua: LuaRedis;
function installRedis() {
  kv.clear();
  lua = createLuaRedis(Date.parse('2031-03-04T05:06:07.000Z'));
  const get = async (key: string) => kv.get(key)?.value ?? null;
  redisMock.redis.get.mockImplementation(get);
  redisMock.redis.mGet.mockImplementation(async (keys: string[]) => Promise.all(keys.map(get)));
  redisMock.redis.set.mockImplementation(async (key: string, value: unknown) => {
    kv.set(key, { value: String(value), ttl: -1 });
    return 'OK';
  });
  redisMock.redis.del.mockImplementation(async (key: string) => (kv.delete(key) ? 1 : 0));
  redisMock.redis.incrBy.mockImplementation(async (key: string, by: number) => {
    const cur = kv.get(key);
    const value = Number(cur?.value ?? 0) + by;
    kv.set(key, { value: String(value), ttl: cur?.ttl ?? -1 });
    return value;
  });
  redisMock.redis.expire.mockImplementation(async (key: string, seconds: number) => {
    const cur = kv.get(key);
    if (cur) cur.ttl = seconds;
    return true;
  });
  redisMock.redis.ttl.mockImplementation(async (key: string) => kv.get(key)?.ttl ?? -2);
  redisMock.redis.eval.mockImplementation(
    (script: string, options: { keys: string[]; arguments: string[] }) => lua.eval(script, options)
  );
}

let sourceReads: Record<string, number> = {};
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
  dbMock.dbRead.user.findMany.mockResolvedValue([]);
  dbMock.dbRead.account.count.mockResolvedValue(0);
  const sources = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (!strings.join('?').includes('app_storage_hook_sources')) return [];
    const key = String(values[0]);
    sourceReads[key] = (sourceReads[key] ?? 0) + 1;
    return SOURCES[key] ? [{ source: SOURCES[key] }] : [];
  };
  dbMock.dbRead.$queryRaw.mockImplementation(sources);
  dbMock.dbWrite.$queryRaw.mockImplementation(sources);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = { status: number; body: any; headers: Record<string, unknown> };

async function mint(app: AppRow, uid: number, scopes = SCOPES): Promise<string> {
  const { token } = await BlockTokenService.sign({
    userId: uid,
    blockId: app.blockId,
    appId: app.appId,
    appBlockId: app.id,
    blockInstanceId: `bki_${app.id}`,
    scopes,
    ctx: {},
    maxBrowsingLevel: 1,
    domain: 'green',
  });
  return token;
}

async function call(opts: {
  token: string;
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
}): Promise<Reply> {
  const segments = opts.path.split('/').filter(Boolean);
  const text = opts.body === undefined ? '' : JSON.stringify(opts.body);
  const req = Object.assign(Readable.from(text ? [Buffer.from(text)] : []), {
    method: opts.method,
    url: `/api/v1/blocks/storage${opts.path}`,
    query: { ...(opts.query ?? {}), ...(segments.length ? { path: segments } : {}) },
    headers: { authorization: `Bearer ${opts.token}` },
    socket: { remoteAddress: '198.51.100.9' },
  }) as unknown as NextApiRequest;
  const headers: Record<string, unknown> = {};
  let status = 0;
  let body: unknown;
  const res = {
    status(code: number) {
      status = code;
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

async function metricValue(name: string, outcome: string): Promise<number> {
  const metric = promClient.register.getSingleMetric(name);
  if (!metric) return 0;
  const v = (await metric.get()).values.find((x) => x.labels.outcome === outcome);
  return Number(v?.value ?? 0);
}
const readCalls = (o: string) => metricValue('civitai_app_block_storage_read_hook_calls_total', o);
const readDocs = (o: string) => metricValue('civitai_app_block_storage_read_hook_docs_total', o);

// ---------------------------------------------------------------------------
// The runners
// ---------------------------------------------------------------------------

type SeenRead = { sha256: string; appId: string; timeoutMs: number; input: ReadIn };
type SeenCheck = { sha256: string; input: { op: string; before: unknown; after: unknown } };
type Runner = {
  url: string;
  reads: SeenRead[];
  checks: SeenCheck[];
  close(): Promise<void>;
};

/**
 * How the stub answers a read. Every mode after `badsig` is SIGNED CORRECTLY and wrong in exactly
 * one other way, so only the client's own checks can refuse it.
 */
type StubMode =
  | 'ok'
  | 'blackhole'
  | '500'
  | '503'
  | '423'
  | 'badsig'
  | 'wrongreq'
  | 'stale'
  | 'short'
  | 'long'
  | 'wrongkey'
  | 'unknownfault';
const stub = { mode: 'ok' as StubMode };

const hmac = (secret: string, body: string) =>
  createHmac('sha256', secret).update(body).digest('hex');

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function startStubRunner(): Promise<Runner> {
  const reads: SeenRead[] = [];
  const checks: SeenCheck[] = [];
  const held: ServerResponse[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const reqDigest = createHash('sha256').update(raw).digest('hex');
      const ts = Math.floor(Date.now() / 1000);
      const secret = req.url === '/v1/check' ? WRITE_RUNNER_SECRET : RUNNER_SECRET;
      const send = (status: number, body: unknown, signWith = secret) => {
        const text = JSON.stringify(body);
        res.writeHead(status, {
          'content-type': 'application/json',
          'x-storage-hook-sig': hmac(signWith, text),
        });
        res.end(text);
      };
      if (req.headers['x-storage-hook-sig'] !== hmac(secret, raw)) {
        return send(401, { ts, req: reqDigest, error: { code: 'bad_signature', message: '' } });
      }
      const parsed = JSON.parse(raw);
      if (req.url === '/v1/check') {
        checks.push({ sha256: parsed.sha256, input: parsed.input });
        return send(200, { ts, req: reqDigest, elapsedMs: 0.1, result: { allow: true } });
      }
      if (req.url !== '/v1/read') return send(404, { error: 'no route' });
      reads.push({
        sha256: parsed.sha256,
        appId: parsed.appId,
        timeoutMs: parsed.timeoutMs,
        input: parsed.input,
      });
      if (stub.mode === 'blackhole') {
        held.push(res);
        return;
      }
      const refusal = (status: number, code: string) =>
        send(status, { ts, req: reqDigest, error: { code, message: '' } });
      if (stub.mode === '500') return refusal(500, 'worker_terminated');
      if (stub.mode === '503') return refusal(503, 'overloaded');
      if (stub.mode === '423') return refusal(423, 'quarantined');
      const src = parsed.sha256 === READ_SHA ? 'R' : parsed.sha256 === F_READ_SHA ? 'F' : null;
      if (!src) return refusal(400, 'bad_request');
      let result: PageOut = decideRead(src, parsed.input as ReadIn);
      const body: Record<string, unknown> = { ts, req: reqDigest, elapsedMs: 0.3, result };
      if (stub.mode === 'wrongreq') body.req = createHash('sha256').update(`${raw} `).digest('hex');
      if (stub.mode === 'stale') body.ts = ts - 62;
      // One result too many, every input key still echoed in place: only the length check sees it.
      if (stub.mode === 'long' && result.kind === 'docs') {
        body.result = { kind: 'docs', docs: [...result.docs, { key: 'extra', hide: true }] };
      }
      if (stub.mode === 'short' && result.kind === 'docs') {
        result = { kind: 'docs', docs: result.docs.slice(1) };
        body.result = result;
      }
      if (stub.mode === 'wrongkey' && result.kind === 'docs') {
        body.result = {
          kind: 'docs',
          docs: result.docs.map((d, i) => (i === 0 ? { ...d, key: `${d.key}x` } : d)),
        };
      }
      if (stub.mode === 'unknownfault') body.result = { kind: 'fault', cause: 'tired', detail: '' };
      return send(200, body, stub.mode === 'badsig' ? `${RUNNER_SECRET}-wrong` : secret);
    });
  });
  const url = await listen(server);
  return {
    url,
    reads,
    checks,
    close: async () => {
      for (const r of held.splice(0)) r.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

let harness: Harness;
let liveStore: DocStore;
let runner: Runner;

beforeAll(async () => {
  harness = await createPgliteHarness({ rls: true, docLevels: true });
  liveStore = createDocStore({ db: harness.db, limits: DEFAULT_DOC_STORE_LIMITS });
  h.store = liveStore;
  runner = await startStubRunner();
});
afterAll(async () => {
  await runner?.close();
  await harness?.close();
});

function configureRunners(readUrl: string | undefined = runner.url) {
  setEnv({
    STORAGE_HOOK_RUNNER_URL: runner.url,
    STORAGE_HOOK_RUNNER_SECRET: WRITE_RUNNER_SECRET,
    STORAGE_HOOK_READ_RUNNER_URL: readUrl,
    STORAGE_HOOK_READ_RUNNER_SECRET: RUNNER_SECRET,
  });
}

beforeEach(() => {
  apps = [];
  sourceReads = {};
  h.offline = new Set();
  h.fliptCalls = [];
  h.flagsOn = new Set();
  h.users.clear();
  for (const id of [V1, V2]) h.users.set(id, user(id));
  stub.mode = 'ok';
  installRedis();
  installDb();
  resetHookSourceCacheForTests();
  h.store = liveStore;
  configureRunners();
  runner.reads.length = 0;
  runner.checks.length = 0;
});
/** Spies on the live store, restored after each case. */
const spies: { mockRestore: () => void }[] = [];
function spyList() {
  const s = vi.spyOn(liveStore, 'list');
  spies.push(s);
  return s;
}
afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore();
  expect(lua.errors).toEqual([]);
});

/** Writes one document per title into `collection` as `uid`; returns the keys in order. */
async function seed(app: AppRow, uid: number, collection: string, titles: string[]) {
  const token = await mint(app, uid);
  const keys: string[] = [];
  for (const title of titles) {
    const r = await call({
      token,
      method: 'POST',
      path: `/${collection}`,
      body: { data: { title } },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    keys.push(r.body.key as string);
  }
  runner.reads.length = 0;
  runner.checks.length = 0;
  return keys;
}

// ---------------------------------------------------------------------------
// get, getMany, list: one runner call per page, the transform served
// ---------------------------------------------------------------------------

describe('a read-hooked collection serves what the hook returns', () => {
  it('get: one call with the contract input; data transformed, metadata the store’s', async () => {
    const { P } = freshApps();
    const [k] = await seed(P, V1, 'cards', ['alpha']);
    const before = await readCalls('ok');
    const r = await call({ token: await mint(P, V2), method: 'GET', path: `/cards/${k}` });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ title: `alpha|${V2}|own` });
    expect(r.body.key).toBe(k);
    expect(r.body.version).toBe(1);
    expect(r.body.author).toEqual({ kind: 'user', isViewer: false });
    expect(runner.reads).toHaveLength(1);
    const seen = runner.reads[0];
    expect(seen.sha256).toBe(READ_SHA);
    expect(seen.appId).toBe(P.blockId);
    expect(seen.timeoutMs).toBe(200);
    expect(seen.input).toEqual({
      op: 'read',
      collection: 'cards',
      app: { blockId: P.blockId },
      from: null,
      viewer: { userId: V2 },
      docs: [
        {
          key: k,
          body: { title: 'alpha' },
          version: 1,
          createdAt: r.body.createdAt,
          updatedAt: r.body.updatedAt,
          author: { kind: 'user', isViewer: false },
        },
      ],
    });
    expect(await readCalls('ok')).toBe(before + 1);
  });

  it('getMany: ONE call for the present documents; a hidden one is a null slot like a missing key', async () => {
    const { P } = freshApps();
    const [a, hidden, c] = await seed(P, V1, 'cards', ['one', 'HIDE two', 'three']);
    const r = await call({
      token: await mint(P, V1),
      method: 'POST',
      path: '/_get/cards',
      body: { keys: [a, 'absent-key', hidden, c] },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.items.map((d: { data: unknown } | null) => d && d.data)).toEqual([
      { title: `one|${V1}|own` },
      null,
      null,
      { title: `three|${V1}|own` },
    ]);
    expect(runner.reads).toHaveLength(1);
    expect(runner.reads[0].input.docs.map((d) => d.key)).toEqual([a, hidden, c]);
  });

  it('list: ONE call per page; hidden documents omitted; nextCursor is the store’s keyset cursor', async () => {
    const { P } = freshApps();
    await seed(P, V1, 'cards', ['a1', 'HIDE a2', 'a3', 'a4']);
    const list = spyList();
    const token = await mint(P, V2);
    const first = await call({ token, method: 'GET', path: '/cards', query: { limit: '2' } });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const storePage = await list.mock.results[0].value;
    expect(storePage.items).toHaveLength(2);
    expect(storePage.nextCursor).toEqual(expect.any(String));
    // The cursor is exactly the store's, though the page came back short.
    expect(first.body.nextCursor).toBe(storePage.nextCursor);
    expect(runner.reads).toHaveLength(1);
    expect(runner.reads[0].input.docs).toHaveLength(2);
    const titles = (b: { items: { data: { title: string } }[] }) =>
      b.items.map((d) => d.data.title);
    expect(titles(first.body)).toEqual([expect.stringMatching(/^a\d\|/)]);
    const second = await call({
      token,
      method: 'GET',
      path: '/cards',
      query: { limit: '2', cursor: first.body.nextCursor },
    });
    expect(second.status).toBe(200);
    // Every visible document across both pages, none twice, the hidden one never.
    expect([...titles(first.body), ...titles(second.body)].sort()).toEqual([
      `a1|${V2}|own`,
      `a3|${V2}|own`,
      `a4|${V2}|own`,
    ]);
  });

  it('list: a page the hook hides entirely answers no items WITH the store’s cursor', async () => {
    const { P } = freshApps();
    await seed(P, V1, 'cards', ['HIDE 1', 'HIDE 2', 'shown']);
    const list = spyList();
    const r = await call({
      token: await mint(P, V1),
      method: 'GET',
      path: '/cards',
      query: { limit: '2' },
    });
    expect(r.status).toBe(200);
    expect(r.body.items).toEqual([]);
    expect(r.body.nextCursor).toBe((await list.mock.results[0].value).nextCursor);
    expect(r.body.nextCursor).toEqual(expect.any(String));
  });

  it('an empty page and a miss make no call', async () => {
    const { P } = freshApps();
    const token = await mint(P, V1);
    expect((await call({ token, method: 'GET', path: '/cards' })).body.items).toEqual([]);
    expect((await call({ token, method: 'GET', path: '/cards/nope' })).status).toBe(404);
    expect(runner.reads).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Hidden documents
// ---------------------------------------------------------------------------

describe('hidden documents', () => {
  it('🔴 a hidden get is byte-identical to a get of a key that does not exist', async () => {
    const { P } = freshApps();
    const [hidden] = await seed(P, V1, 'cards', ['HIDE me']);
    const token = await mint(P, V2);
    const hiddenReply = await call({ token, method: 'GET', path: `/cards/${hidden}` });
    const absentReply = await call({ token, method: 'GET', path: '/cards/never-written' });
    expect(runner.reads).toHaveLength(1);
    expect(hiddenReply.status).toBe(404);
    expect(JSON.stringify(hiddenReply.body)).toBe(JSON.stringify(absentReply.body));
    expect(hiddenReply.status).toBe(absentReply.status);
    expect(hiddenReply.headers).toEqual(absentReply.headers);
  });

  it('a per-document throw hides that document only (hidden_fault)', async () => {
    const { P } = freshApps();
    await seed(P, V1, 'cards', ['THROW x', 'kept']);
    const before = await readDocs('hidden_fault');
    const r = await call({ token: await mint(P, V1), method: 'GET', path: '/cards' });
    expect(r.body.items.map((d: { data: { title: string } }) => d.data.title)).toEqual([
      `kept|${V1}|own`,
    ]);
    expect(await readDocs('hidden_fault')).toBe(before + 1);
  });

  it('🔴 a page fault hides the WHOLE page: list empty with the cursor, get 404', async () => {
    const { P } = freshApps();
    const [a, , c] = await seed(P, V1, 'cards', ['fine', 'LOOP', 'fine too']);
    const token = await mint(P, V1);
    const before = { timeout: await readCalls('timeout'), docs: await readDocs('hidden_fault') };
    const list = await call({ token, method: 'GET', path: '/cards' });
    expect(list.status).toBe(200);
    expect(list.body.items).toEqual([]);
    expect(await readCalls('timeout')).toBe(before.timeout + 1);
    expect(await readDocs('hidden_fault')).toBe(before.docs + 3);
    // Positive control: the same documents, each read alone, are served (only the LOOP page faults).
    expect((await call({ token, method: 'GET', path: `/cards/${a}` })).status).toBe(200);
    expect((await call({ token, method: 'GET', path: `/cards/${c}` })).status).toBe(200);
    const many = await call({
      token,
      method: 'POST',
      path: '/_get/cards',
      body: { keys: [a, c] },
    });
    expect(many.body.items.every((d: unknown) => d !== null)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The output checks
// ---------------------------------------------------------------------------

describe('what the hook returns is checked', () => {
  it('an output equal to its input is served as stored, WITHOUT the schema check', async () => {
    const { P } = freshApps();
    const [same, changed] = await seed(P, V1, 'cards', [
      'SAME but long enough to fail',
      'changed but long too',
    ]);
    // The schema tightens after the write (a later approved version): neither stored body matches.
    P.manifest = pManifest(10);
    const token = await mint(P, V1);
    const before = await readDocs('hidden_invalid_output');
    const r = await call({
      token,
      method: 'POST',
      path: '/_get/cards',
      body: { keys: [same, changed] },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // Passthrough: served though it breaks the current schema.
    expect(r.body.items[0].data).toEqual({ title: 'SAME but long enough to fail' });
    // Transformed: checked against the CURRENT schema (maxLength 10) and hidden.
    expect(r.body.items[1]).toBeNull();
    expect(await readDocs('hidden_invalid_output')).toBe(before + 1);
  });

  it('an output that does not match the collection schema is hidden', async () => {
    const { P } = freshApps();
    const [bad, good] = await seed(P, V1, 'cards', ['BADSCHEMA', 'good']);
    const before = await readDocs('hidden_invalid_output');
    const token = await mint(P, V1);
    expect((await call({ token, method: 'GET', path: `/cards/${bad}` })).status).toBe(404);
    expect((await call({ token, method: 'GET', path: `/cards/${good}` })).status).toBe(200);
    expect(await readDocs('hidden_invalid_output')).toBe(before + 1);
  });

  it('an output over the stored-document cap is hidden (no schema involved)', async () => {
    const { P } = freshApps();
    const [big, small] = await seed(P, V1, 'free', ['BIG', 'small']);
    const token = await mint(P, V1);
    const r = await call({
      token,
      method: 'POST',
      path: '/_get/free',
      body: { keys: [big, small] },
    });
    expect(r.body.items[0]).toBeNull();
    expect(r.body.items[1].data).toEqual({ title: `small|${V1}|own` });
  });

  it('🔴 private-media redaction runs again over a transformed shared document the viewer did not author', async () => {
    const { P } = freshApps();
    const [k] = await seed(P, V1, 'free', ['LEAK']);
    const other = await call({ token: await mint(P, V2), method: 'GET', path: `/free/${k}` });
    expect(other.status).toBe(200);
    expect(other.body.data).toEqual({ title: 'LEAK', img: '' });
    // Positive control: the author is served the link, as the store serves an author their own.
    const author = await call({ token: await mint(P, V1), method: 'GET', path: `/free/${k}` });
    expect(author.body.data).toEqual({ title: 'LEAK', img: BLOB });
  });
});

// ---------------------------------------------------------------------------
// Fail closed
// ---------------------------------------------------------------------------

describe('🔴 fail closed: every unavailability is 503 hook_unavailable, Retry-After 5', () => {
  type Case = { name: string; arrange: () => void; calls: number };
  const CASES: Case[] = [
    { name: 'unconfigured', arrange: () => configureRunners(''), calls: 0 },
    { name: 'down', arrange: () => configureRunners('http://127.0.0.1:9'), calls: 0 },
    { name: 'bad signature', arrange: () => (stub.mode = 'badsig'), calls: 1 },
    { name: 'stale ts', arrange: () => (stub.mode = 'stale'), calls: 1 },
    { name: 'another request’s digest', arrange: () => (stub.mode = 'wrongreq'), calls: 1 },
    { name: '500', arrange: () => (stub.mode = '500'), calls: 1 },
    { name: '423 quarantined', arrange: () => (stub.mode = '423'), calls: 1 },
    { name: '503 overloaded', arrange: () => (stub.mode = '503'), calls: 1 },
    { name: 'short page', arrange: () => (stub.mode = 'short'), calls: 1 },
    { name: 'long page', arrange: () => (stub.mode = 'long'), calls: 1 },
    { name: 'key not echoed', arrange: () => (stub.mode = 'wrongkey'), calls: 1 },
    { name: 'unknown fault cause', arrange: () => (stub.mode = 'unknownfault'), calls: 1 },
  ];

  it.each(CASES)('$name (get and list)', async ({ arrange, calls }) => {
    const { P } = freshApps();
    const [k] = await seed(P, V1, 'cards', ['x', 'y']);
    arrange();
    const before = await readCalls('unavailable');
    const token = await mint(P, V1);
    for (const r of [
      await call({ token, method: 'GET', path: `/cards/${k}` }),
      await call({ token, method: 'GET', path: '/cards' }),
    ]) {
      expect(r.status, JSON.stringify(r.body)).toBe(503);
      expect(r.body.code).toBe('hook_unavailable');
      expect(r.headers['retry-after']).toBe('5');
    }
    expect(runner.reads).toHaveLength(calls * 2);
    expect(await readCalls('unavailable')).toBe(before + 2);
  });

  it('a runner past the client timeout (it never answers)', async () => {
    const { P } = freshApps();
    const [k] = await seed(P, V1, 'cards', ['x']);
    stub.mode = 'blackhole';
    const r = await call({ token: await mint(P, V1), method: 'GET', path: `/cards/${k}` });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('hook_unavailable');
    expect(r.headers['retry-after']).toBe('5');
    expect(runner.reads).toHaveLength(1);
  });

  it('a pinned source that is missing: 503, no call', async () => {
    const { P } = freshApps();
    const [k] = await seed(P, V1, 'ghost', ['x']);
    const r = await call({ token: await mint(P, V1), method: 'GET', path: `/ghost/${k}` });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('hook_unavailable');
    expect(r.headers['retry-after']).toBe('5');
    expect(sourceReads[MISSING_SHA]).toBeGreaterThan(0);
    expect(runner.reads).toHaveLength(0);
  });

  it('the runner-offline flag: 503 and NO call', async () => {
    const { P } = freshApps();
    const [k] = await seed(P, V1, 'cards', ['x']);
    h.offline.add(P.id);
    const before = await readCalls('offline');
    const token = await mint(P, V1);
    const r = await call({ token, method: 'GET', path: `/cards/${k}` });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('hook_unavailable');
    expect(r.headers['retry-after']).toBe('5');
    expect(runner.reads).toHaveLength(0);
    expect(await readCalls('offline')).toBe(before + 1);
    // Positive control: the flag off, the same read is served.
    h.offline.clear();
    expect((await call({ token, method: 'GET', path: `/cards/${k}` })).status).toBe(200);
    expect(runner.reads).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Imports, index queries, headers, the paths that never run a read hook
// ---------------------------------------------------------------------------

describe('imports', () => {
  it('🔴 an import runs the SOURCE app’s read hook, told the importer as `from`', async () => {
    const { P, F } = freshApps();
    const [k] = await seed(P, V1, 'cards', ['shared']);
    const token = await mint(F, V2, CONSUMER_SCOPES);
    const r = await call({
      token,
      method: 'GET',
      path: `/cards/${k}`,
      query: { from: P.blockId },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ title: `shared|${V2}|${F.blockId}` });
    expect(runner.reads.map((s) => [s.sha256, s.appId, s.input.app.blockId, s.input.from])).toEqual(
      [[READ_SHA, P.blockId, P.blockId, F.blockId]]
    );
  });
});

describe('viewer-keyed `@me` reads', () => {
  const VK_SECRET = 'viewer-keyed-read-hooks-secret-4f1c2a';
  const VK_OPEN_FLAG = 'app-blocks-storage-viewer-keyed-open';
  const VK_MANIFEST = {
    scopes: SCOPES,
    storage: {
      collections: {
        votes: {
          visibility: 'shared',
          write: 'own',
          keyedBy: 'parent+viewer',
          readHook: hookOf(READ_SHA),
        },
      },
    },
  };
  beforeEach(() => {
    setEnv({ APP_STORAGE_VIEWER_KEY_SECRET: VK_SECRET });
    h.flagsOn.add(VK_OPEN_FLAG);
  });
  afterEach(() => setEnv({ APP_STORAGE_VIEWER_KEY_SECRET: undefined }));

  it('an `@me` get runs the hook once, with the parent; hidden answers 404 like absent', async () => {
    seq += 1;
    const A = appRow('vk', VK_MANIFEST);
    const token = await mint(A, V1);
    const put = await call({
      token,
      method: 'PUT',
      path: '/votes/@me/post-1',
      body: { data: { title: 'up' } },
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    runner.reads.length = 0;
    const r = await call({ token, method: 'GET', path: '/votes/@me/post-1' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ title: `up|${V1}|own` });
    expect(runner.reads).toHaveLength(1);
    expect(runner.reads[0].input.docs.map((d) => [d.key, d.parent])).toEqual([
      [put.body.key, 'post-1'],
    ]);
    await call({
      token,
      method: 'PUT',
      path: '/votes/@me/post-2',
      body: { data: { title: 'HIDE' } },
    });
    const hidden = await call({ token, method: 'GET', path: '/votes/@me/post-2' });
    const absent = await call({ token, method: 'GET', path: '/votes/@me/post-3' });
    expect(hidden.status).toBe(404);
    expect(JSON.stringify(hidden.body)).toBe(JSON.stringify(absent.body));
  });
});

describe('index queries on a read-hooked collection', () => {
  it('🔴 where[...] and a sort on an index are refused 400 not_supported_here, before any read', async () => {
    const { P } = freshApps();
    await seed(P, V1, 'cards', ['x']);
    const token = await mint(P, V1);
    const list = spyList();
    for (const query of [{ 'where[title]': 'x' }, { sort: 'title' }, { sort: '-title' }]) {
      const r = await call({ token, method: 'GET', path: '/cards', query });
      expect(r.status, JSON.stringify(query)).toBe(400);
      expect(r.body.code).toBe('not_supported_here');
    }
    expect(list).not.toHaveBeenCalled();
    expect(runner.reads).toHaveLength(0);
  });

  it('keyPrefix and the key/createdAt/updatedAt sorts are allowed', async () => {
    const { P } = freshApps();
    await seed(P, V1, 'cards', ['x']);
    const token = await mint(P, V1);
    for (const query of [
      { keyPrefix: '0' },
      { sort: 'key' },
      { sort: '-createdAt' },
      { sort: 'updatedAt' },
    ]) {
      const r = await call({ token, method: 'GET', path: '/cards', query });
      expect(r.status, JSON.stringify(query)).toBe(200);
    }
  });

  it('a collection without a read hook still filters and sorts on its index (control)', async () => {
    const { P } = freshApps();
    const token = await mint(P, V1);
    const r = await call({ token, method: 'GET', path: '/plain', query: { 'where[rank]': '3' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });
});

describe('headers', () => {
  it('a read-hooked read is served Cache-Control private, no-store (the block-scope middleware’s, on every storage response)', async () => {
    const { P } = freshApps();
    const [k] = await seed(P, V1, 'cards', ['x']);
    const [p] = await seed(P, V1, 'plain', ['x']);
    const token = await mint(P, V1);
    const hooked = await call({ token, method: 'GET', path: `/cards/${k}` });
    const plain = await call({ token, method: 'GET', path: `/plain/${p}` });
    const cc = String(hooked.headers['cache-control']);
    expect(cc).toContain('private');
    expect(cc).toContain('no-store');
    // And a collection without a read hook has exactly the headers it had.
    expect(plain.headers).toEqual(hooked.headers);
  });
});

describe('paths that never run a read hook', () => {
  it('🔴 a write’s `before` (the permission hook’s) is the STORED body, and its echo is not hooked', async () => {
    const { P } = freshApps();
    const [k] = await seed(P, V1, 'cards', ['stored']);
    const r = await call({
      token: await mint(P, V1),
      method: 'PUT',
      path: `/cards/${k}`,
      body: { data: { title: 'next' } },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ title: 'next' });
    expect(runner.checks.map((c) => c.input.before)).toEqual([{ title: 'stored' }]);
    expect(runner.reads).toHaveLength(0);
  });

  it('🔴 a collection without a read hook takes no new path: no call, no flag, no source read', async () => {
    const { P } = freshApps();
    const keys = await seed(P, V1, 'plain', ['p1', 'p2']);
    h.fliptCalls = [];
    sourceReads = {};
    const token = await mint(P, V2);
    const get = await call({ token, method: 'GET', path: `/plain/${keys[0]}` });
    const list = await call({ token, method: 'GET', path: '/plain' });
    const many = await call({ token, method: 'POST', path: '/_get/plain', body: { keys } });
    expect([get.status, list.status, many.status]).toEqual([200, 200, 200]);
    expect(get.body.data).toEqual({ title: 'p1' });
    expect(runner.reads).toHaveLength(0);
    expect(h.fliptCalls.filter((c) => c.flag === OFFLINE_FLAG)).toEqual([]);
    expect(sourceReads).toEqual({});
  });

  it('the app-data shadow is skipped for a read-hooked list, and still runs for a plain one', async () => {
    const { P } = freshApps();
    const token = await mint(P, V1);
    const shadow = vi.mocked(shadowAppDataList);
    shadow.mockClear();
    expect((await call({ token, method: 'GET', path: '/cards' })).status).toBe(200);
    expect(shadow).not.toHaveBeenCalled();
    expect((await call({ token, method: 'GET', path: '/plain' })).status).toBe(200);
    expect(shadow).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// The seam: the client's timeout against the runner's own read budget, and the REAL runner
// ---------------------------------------------------------------------------

const RUNNER_SRC = path.resolve(__dirname, '../../../../../apps/storage-hook-runner/src');
const loadRunner = (file: string) => import(/* @vite-ignore */ path.join(RUNNER_SRC, file));

describe('the seam with the runner', () => {
  it('the client timeout covers the runner’s backstop for a page, at the smallest and largest pages', async () => {
    const limits = await loadRunner('limits.ts');
    expect(READ_RUNNER_SETUP_MS).toBe(limits.READ_SETUP_MS);
    expect(READ_CLIENT_MS_PER_DOC).toBeGreaterThanOrEqual(limits.READ_HOST_MS_PER_DOC);
    expect(READ_CLIENT_MS_PER_KIB).toBeGreaterThanOrEqual(
      limits.READ_HOST_MS_PER_KIB + limits.READ_TRANSFER_MS_PER_KIB
    );
    for (const [timeoutMs, docs, bytes] of [
      [1, 1, 400],
      [50, 1, 2_000],
      [500, 100, 6_600_000],
    ] as const) {
      const backstop = limits.readBudgetMs(timeoutMs, docs, bytes) + limits.BACKSTOP_MS;
      expect(readHookClientTimeoutMs(timeoutMs, docs, bytes)).toBeGreaterThan(backstop);
    }
  });

  describe('against the REAL runner in read mode', () => {
    let real: { url: string; close: () => Promise<void> };
    beforeAll(async () => {
      const [app, pool, metrics] = await Promise.all([
        loadRunner('app.ts'),
        loadRunner('pool.ts'),
        loadRunner('metrics.ts'),
      ]);
      const p = await pool.HookPool.start({ size: 1 });
      const a = app.buildApp({
        secret: RUNNER_SECRET,
        mode: 'read',
        pool: p,
        metrics: metrics.createMetrics(),
      });
      const url = await a.listen({ port: 0, host: '127.0.0.1' });
      real = {
        url,
        close: async () => {
          await a.close();
          await p.close();
        },
      };
    });
    afterAll(async () => {
      await real?.close();
    });
    beforeEach(() => configureRunners(real.url));

    it('transforms, hides per document, and a page fault hides the page (strict contract accepted)', async () => {
      const { P, F } = freshApps();
      const [a, hidden, thrown] = await seed(P, V1, 'cards', ['real', 'HIDE', 'THROW']);
      const token = await mint(P, V2);
      const many = await call({
        token,
        method: 'POST',
        path: '/_get/cards',
        body: { keys: [a, hidden, thrown] },
      });
      expect(many.status, JSON.stringify(many.body)).toBe(200);
      expect(many.body.items.map((d: { data: unknown } | null) => d && d.data)).toEqual([
        { title: `real|${V2}|own` },
        null,
        null,
      ]);
      const imported = await call({
        token: await mint(F, V2, CONSUMER_SCOPES),
        method: 'GET',
        path: `/cards/${a}`,
        query: { from: P.blockId },
      });
      expect(imported.body.data).toEqual({ title: `real|${V2}|${F.blockId}` });
      await seed(P, V1, 'free', ['LOOP']);
      const looped = await call({ token, method: 'GET', path: '/free' });
      expect(looped.status).toBe(200);
      expect(looped.body.items).toEqual([]);
    });
  });
});
