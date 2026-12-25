// Setup-order import: installs the env mock with the test RSA keypair BEFORE the block-token
// service and the middleware read it at module load.
import '~/__tests__/setup';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import { Readable } from 'stream';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import type * as AppBlocksFlag from '~/server/services/app-blocks-flag';
import type * as FliptClient from '~/server/flipt/client';
import type * as ClickhouseClient from '~/server/clickhouse/client';
import type * as SessionClientModule from '~/server/auth/session-client';
import type * as Moderation from '~/server/services/apps/shared-data-moderation';
import type * as SubListingService from '~/server/services/blocks/app-sub-listing.service';
import type { SharedTextScan } from '~/server/services/apps/shared-data-moderation';
import type { DocStore } from '~/server/services/apps/doc-store';
import { createLuaRedis, type LuaRedis } from '~/server/utils/__tests__/redis-lua-harness';
import { createPgliteHarness, type Harness } from './doc-store.harness';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

/**
 * The document-store REST routes, end to end: a REAL signed block token → the REAL
 * `withBlockScope` (signature, revocation, consent strip, approval, scope) → the REAL page
 * handler → the REAL resolver → the REAL document store on an embedded Postgres running the
 * real migration as the least-privilege role, with RLS on. Replaced at the boundary only:
 * the Postgres rows the resolver reads (app, publish request, users), Redis (an in-memory
 * map, plus the Lua harness for the write-budget script), the session hub, the App Blocks
 * flags, and the moderation SCANNER (whose verdict logic stays real).
 *
 * The declarative half is `public/schemas/app-block/storage-contract.v1.json`, run case by
 * case below; the rest of this file covers what a request table cannot express.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

type User = {
  id: number;
  username: string;
  createdAt: Date;
  emailVerified: Date | null;
  onboarding: number;
  bannedAt: null;
  muted: boolean;
  isModerator: boolean;
  tier: string;
};

const h = vi.hoisted(() => ({
  store: undefined as unknown as DocStore,
  users: new Map<number, unknown>(),
  runEnabled: true,
  authorEnabled: true,
  /**
   * The app's shared-data moderation mode, as the two per-app Flipt flags give it. The contract's
   * moderation cases describe ENFORCE, so that is every test's default (reset in `beforeEach`).
   */
  moderationMode: 'enforce' as 'off' | 'shadow' | 'enforce',
  /** `app-blocks-shared-doc-levels` for every app; off unless a case turns it on. */
  docLevels: false,
  /** The app ids `app-blocks-storage-unchanged-writes-free` is on for; none unless a case sets it. */
  unchangedWritesApps: new Set<string>(),
  /** The app ids `app-blocks-storage-index-backfill` is on for; none unless a case sets it. */
  indexBackfillApps: new Set<string>(),
  /** The app ids `app-blocks-storage-serve-time` is on for; none unless a case sets it. */
  serveTimeApps: new Set<string>(),
  /** The viewer-keyed switch (`app-blocks-storage-viewer-keyed-open`), by collection: absent is closed. */
  vkOpen: new Map<string, boolean>(),
  isFlipt: undefined as unknown as ReturnType<
    typeof vi.fn<(flag: string, entityId?: string, context?: unknown) => Promise<boolean>>
  >,
  /** ClickHouse inserts, captured only while a test sets `capture` (otherwise the real client). */
  ch: { capture: false, inserts: [] as { table: string; values: unknown[] }[] },
}));

const SHADOW_FLAG = 'app-blocks-shared-data-moderation';
const ENFORCE_FLAG = 'app-blocks-shared-data-moderation-enforce';
const DOC_LEVELS_FLAG = 'app-blocks-shared-doc-levels';
const UNCHANGED_WRITES_FLAG = 'app-blocks-storage-unchanged-writes-free';
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const real = await importOriginal<typeof FliptClient>();
  h.isFlipt = vi.fn(async (flag: string, entityId?: string, context?: unknown) => {
    if (flag === SHADOW_FLAG) return h.moderationMode === 'shadow';
    if (flag === ENFORCE_FLAG) return h.moderationMode === 'enforce';
    if (flag === DOC_LEVELS_FLAG) return h.docLevels;
    if (flag === UNCHANGED_WRITES_FLAG) return h.unchangedWritesApps.has(entityId ?? '');
    if (flag === 'app-blocks-storage-serve-time') {
      return context === undefined && h.serveTimeApps.has(entityId ?? '');
    }
    if (flag === 'app-blocks-storage-index-backfill') {
      return context === undefined && h.indexBackfillApps.has(entityId ?? '');
    }
    // The impersonation brake, ON: a staff act-as write is admitted at use.
    if (flag === 'app-blocks-impersonation') return true;
    // The removed publish routes' old flag, ON: they must be unknown routes whatever it says.
    if (flag === 'app-blocks-storage-publish') return true;
    if (flag === 'app-blocks-storage-viewer-keyed-open') {
      return (
        h.vkOpen.get((context as { collection?: string } | undefined)?.collection ?? '') ?? false
      );
    }
    return real.isFlipt(flag, entityId, context as never);
  });
  return {
    ...real,
    isFlipt: (flag: string, entityId?: string, context?: unknown) =>
      h.isFlipt(flag, entityId, context),
    // The levels flag is read through this one (`doc-levels.ts` fails closed on `null`).
    readFliptBoolean: (flag: string, entityId?: string, context?: unknown) =>
      h.isFlipt(flag, entityId, context),
  };
});
vi.mock('~/server/clickhouse/client', async (importOriginal) => {
  const real = await importOriginal<typeof ClickhouseClient>();
  const capture = {
    insert: async (args: { table: string; values: unknown[] }) => {
      h.ch.inserts.push({ table: args.table, values: args.values });
    },
  };
  return {
    ...real,
    get clickhouse() {
      return h.ch.capture ? capture : real.clickhouse;
    },
  };
});

vi.mock('~/server/services/app-blocks-flag', async (importOriginal) => ({
  ...(await importOriginal<typeof AppBlocksFlag>()),
  isAppBlocksRuntimeEnabled: vi.fn(async () => true),
  isAppBlocksEnabled: vi.fn(async () => h.runEnabled),
  isAppBlocksAuthorEnabled: vi.fn(async () => h.authorEnabled),
}));
vi.mock('~/server/auth/session-client', async (importOriginal) => ({
  ...(await importOriginal<typeof SessionClientModule>()),
  sessionClient: {
    ...(await import('~/__tests__/mocks/session-client')).byIdReads(
      vi.fn(async (id: number) => h.users.get(id) ?? null)
    ),
  },
}));
vi.mock('~/server/services/apps/doc-store.instance', () => ({ getDocStore: () => h.store }));
// The App Store card sync is recorded at its entry point (its own effect on the card rows is
// covered in `app-sub-listing.service.test.ts`).
const cardSync = vi.hoisted(() => ({ calls: [] as unknown[], fail: false }));
vi.mock('~/server/services/blocks/app-sub-listing.service', async (importOriginal) => ({
  ...(await importOriginal<typeof SubListingService>()),
  syncSubListingForSharedRow: vi.fn(async (args: unknown) => {
    cardSync.calls.push(args);
    if (cardSync.fail) throw new Error('store card sync unavailable');
  }),
}));
// The scanner's VERDICT is replaced; the leaf walk (`collectSharedDataLeaves`, so every hit carries
// its real path) and `enforcedBlockingHit` (which hit refuses) stay real.
vi.mock('~/server/services/apps/shared-data-moderation', async (importOriginal) => {
  const real = await importOriginal<typeof Moderation>();
  const { collectSharedDataLeaves } = await import('~/server/services/apps/shared-data-leaves');
  // Distinctive, so a response that leaked either would be visible.
  const SECRET_MATCH = 'scanner-matched-text-zq81';
  const SECRET_LABEL = 'scanner-label-zq82';
  // A `minor` hit outranks the others (`CATEGORY_PRIORITY`), so a case can choose WHICH leaf
  // refuses a write that holds two hits. Its `matched` is the term itself, as a real detector's is.
  const MINOR_TERM = 'contract-minor-term';
  type Leaf = Moderation.SharedTextInput;
  const verdict = (leaves: Leaf[]): SharedTextScan => {
    if (leaves.some((l) => l.raw.includes('contract-scanner-down'))) {
      throw new Error('scanner outage');
    }
    const hits = leaves.flatMap((leaf): SharedTextScan['hits'] => {
      const category = leaf.raw.includes('https://contract-blocked.example')
        ? ('link' as const)
        : leaf.raw.includes('contract-blocked-term')
        ? ('audit_regex' as const)
        : leaf.raw.includes(MINOR_TERM)
        ? ('minor' as const)
        : null;
      if (!category) return [];
      return category === 'minor'
        ? [{ category, matched: MINOR_TERM, label: 'minor', leaf }]
        : [{ category, matched: SECRET_MATCH, label: SECRET_LABEL, leaf }];
    });
    return { leafCount: leaves.length, overflow: null, hits };
  };
  return {
    ...real,
    scanSharedData: vi.fn(async (data: unknown) => {
      const walked = collectSharedDataLeaves(data);
      if ('overflow' in walked) return { leafCount: 0, overflow: null, hits: [] };
      return verdict(walked.leaves);
    }),
    scanCounterKey: vi.fn(async (key: string) =>
      verdict([{ raw: key, path: '', segments: [], kind: 'key' }])
    ),
    recordSharedDataScan: vi.fn(async () => undefined),
  };
});

import { BlockTokenService } from '~/server/services/block-token.service';
import { REDIS_KEYS } from '~/server/redis/client';
import {
  DOC_STORE_READ_RATE_LIMIT_MAX,
  reserveSharedWrite,
} from '~/server/utils/shared-storage-rate-limit';
import { allBrowsingLevelsFlag, isAboveSfwLevel } from '~/shared/constants/browsingLevel.constants';
import {
  createDocStore,
  createDocStoreMaintenance,
  createDocStoreModeration,
  PUBLISHED_NS,
} from '~/server/services/apps/doc-store';
import { DEFAULT_DOC_STORE_LIMITS, DocStoreError } from '~/server/services/apps/doc-store.types';
import type { DocCollection } from '~/server/services/apps/doc-store.types';
import { envMock } from '~/__tests__/mocks/env.mock';
import { OnboardingSteps } from '~/server/common/enums';
import {
  createStorageHandler,
  matchStorageRoute,
  STORAGE_BODY_LIMIT_BYTES,
  STORAGE_ERROR_STATUS,
  STORAGE_RESERVED_SEGMENTS,
  storageRefusalBody,
  type StorageApiDeps,
} from '~/server/services/apps/doc-store-api';
import type { AppDataShadowInput } from '~/server/services/apps/app-data-shadow.service';
import type { BlockScopeRefusalKind } from '~/server/middleware/block-scope.middleware';
import {
  clampDevScopes,
  DEV_TOKEN_SCOPE_ALLOWLIST,
  signDevScopedPageToken,
} from '~/server/services/blocks/dev-scoped-mint.service';
import {
  APP_STORAGE_ALL_FEATURES_ON,
  APP_STORAGE_COLLECTION_NAME_RE,
  parseManifestStorage,
} from '~/shared/constants/block-storage.constants';
import { DOC_STORE_BOUNDS } from '~/server/services/apps/doc-store.types';
import storageRoute from '~/pages/api/v1/blocks/storage/[[...path]]';
import promClient from 'prom-client';
import {
  blockRequestResult,
  type AppBlockRequestResult,
} from '~/server/metrics/app-block-runtime.metrics';
import { resolveImportAccess, resolveStorageAccess } from '~/server/services/apps/doc-store-access';
import {
  grantImportSourcePublish,
  isImportScopeCovered,
  recordStorageImportGrants,
} from '~/server/services/apps/storage-import-grant.service';
import type { BlockTokenClaims } from '~/server/middleware/block-scope.middleware';
import { HUB_TOKEN_JTI_PREFIX } from '~/server/services/block-token-subject';

// ---------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------

type Step = {
  as: string;
  token?: 'dev';
  scopes?: string[];
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  repeat?: number;
  expect: { status: number; code?: string; body?: unknown };
};
type Case = {
  name: string;
  consentMarker?: 'unavailable' | string[];
  appStatus?: string;
  storage?: 'disabled';
  steps: Step[];
};
type Contract = {
  storage: { collections: Record<string, unknown> };
  apps: string[];
  viewers: Record<string, { username: string; trusted: boolean }>;
  limits: { viewerDocs: number };
  defaultScopes: string[];
  cases: Case[];
};

const CONTRACT_PATH = path.resolve(
  __dirname,
  '../../../../../public/schemas/app-block/storage-contract.v1.json'
);
const contract = JSON.parse(readFileSync(CONTRACT_PATH, 'utf8')) as Contract;
const GRANTS_MIGRATION = path.resolve(
  __dirname,
  '../../../../../packages/civitai-db-schema/prisma/migrations/20261218120000_app_storage_import_grants/migration.sql'
);

// User ids are distinctive so the "no numeric user id in any response" check cannot pass
// by coincidence, and none of them appears in any fixture value.
const UID_BASE = 730_041;
const VIEWER_IDS = Object.fromEntries(
  Object.keys(contract.viewers).map((name, i) => [name, UID_BASE + i * 7])
) as Record<string, number>;
const ALL_UIDS = new Set(Object.values(VIEWER_IDS));

const MANIFEST = { scopes: contract.defaultScopes, storage: contract.storage };

// ---------------------------------------------------------------------------
// Fixtures: apps, users, Redis
// ---------------------------------------------------------------------------

type AppRow = {
  id: string;
  appId: string;
  blockId: string;
  status: string;
  manifest: unknown;
};
let apps: AppRow[] = [];
let publishRequests: { id: string; status: string; manifest: unknown }[] = [];
let caseSeq = 0;

function freshApps(status = 'approved', manifest: unknown = MANIFEST): Record<string, AppRow> {
  caseSeq += 1;
  const out: Record<string, AppRow> = {};
  for (const label of contract.apps) {
    const row = {
      id: `apb_${label}${caseSeq}`,
      appId: `appblk-${label.toLowerCase()}${caseSeq}`,
      blockId: `contract-${label.toLowerCase()}${caseSeq}`,
      status,
      manifest,
    };
    apps.push(row);
    out[label] = row;
  }
  return out;
}

function user(name: string, trusted: boolean): User {
  return {
    id: VIEWER_IDS[name],
    username: contract.viewers[name]?.username ?? name,
    createdAt: trusted ? new Date('2020-01-01T00:00:00Z') : new Date(),
    emailVerified: new Date('2020-01-02T00:00:00Z'),
    onboarding: OnboardingSteps.Buzz,
    bannedAt: null,
    muted: false,
    isModerator: false,
    tier: 'free',
  };
}

const kv = new Map<string, { value: string; ttl: number }>();
let failingGet: ((key: string) => boolean) | null = null;
let lua: LuaRedis;

function installRedis() {
  kv.clear();
  failingGet = null;
  lua = createLuaRedis(Date.parse('2031-03-04T05:06:07.000Z'));
  const get = async (key: string) => {
    if (failingGet?.(key)) throw new Error('redis unavailable');
    return kv.get(key)?.value ?? null;
  };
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

function installDb() {
  dbMock.dbRead.appBlock.findUnique.mockImplementation(
    async ({
      where,
    }: {
      where: {
        id?: string;
        blockId?: string;
        appId_blockId?: { appId: string; blockId: string };
      };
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
  dbMock.dbWrite.appBlockPublishRequest.findUnique.mockImplementation(
    async ({ where }: { where: { id: string } }) =>
      publishRequests.find((p) => p.id === where.id) ?? null
  );
  dbMock.dbRead.user.findMany.mockImplementation(
    async ({ where }: { where: { id: { in: number[] } } }) =>
      [...h.users.values()]
        .map((u) => u as User)
        .filter((u) => where.id.in.includes(u.id))
        .map((u) => ({ id: u.id, username: u.username }))
  );
  dbMock.dbRead.account.count.mockResolvedValue(0);
}

// ---------------------------------------------------------------------------
// Driving the route
// ---------------------------------------------------------------------------

type Reply = {
  status: number;
  body: unknown;
  headers: Record<string, unknown>;
  /** The `result` label the block-scope middleware records for this response on finish. */
  requestResult: AppBlockRequestResult;
};

async function mint(opts: {
  app: AppRow | { id: string; appId: string; blockId: string };
  uid: number | null;
  scopes: string[];
  dev?: boolean;
  reviewRunForReal?: boolean;
  /** The token's maturity ceiling; SFW (1) unless a test mints a red-host token. */
  maxBrowsingLevel?: number;
  /** The viewer's own browsing level claim; absent unless a test sets it. */
  viewerBrowsingLevel?: number;
  /** The host the token was minted on; red above the SFW ceiling (only a red host mints one), else green. */
  domain?: 'green' | 'red';
  impersonation?: { impersonatedBy: number; impExp: number; impId: string; staffActAs?: true };
}): Promise<string> {
  const { token } = await BlockTokenService.sign({
    userId: opts.uid,
    blockId: opts.app.blockId,
    appId: opts.app.appId,
    appBlockId: opts.app.id,
    blockInstanceId: `bki_${opts.app.id}`,
    scopes: opts.scopes,
    ctx: {},
    maxBrowsingLevel: opts.maxBrowsingLevel ?? 1,
    ...(opts.viewerBrowsingLevel !== undefined
      ? { viewerBrowsingLevel: opts.viewerBrowsingLevel }
      : {}),
    domain: opts.domain ?? (isAboveSfwLevel(opts.maxBrowsingLevel ?? 1) ? 'red' : 'green'),
    ...(opts.dev ? { dev: true } : {}),
    ...(opts.reviewRunForReal ? { reviewRunForReal: true } : {}),
    ...(opts.impersonation ? { impersonation: opts.impersonation } : {}),
  });
  return token;
}

async function call(opts: {
  token: string | null;
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  ip?: string;
  origin?: string;
  rawBody?: string;
  contentLength?: number;
  /** A body stream to use as the request instead of one built from `body` / `rawBody`. */
  stream?: Readable;
  /**
   * Claims as `withBlockScope` would have resolved them (a hub token's, which no block JWT can
   * carry): the storage handler runs directly with them, past the middleware.
   */
  claims?: BlockTokenClaims;
  /** With `claims`: the handler's dependencies (the store and the app-data shadow). */
  deps?: StorageApiDeps;
}): Promise<Reply> {
  const segments = opts.path.split('/').filter(Boolean);
  // The route reads its own body (Next's parser is off), so the request is a real stream of
  // the JSON text — or of `rawBody`, verbatim, to send something that is not JSON.
  const text =
    opts.rawBody !== undefined
      ? opts.rawBody
      : opts.body === undefined
      ? ''
      : JSON.stringify(opts.body);
  const req = Object.assign(opts.stream ?? Readable.from(text ? [Buffer.from(text)] : []), {
    method: opts.method,
    url: `/api/v1/blocks/storage${opts.path}`,
    query: { ...(opts.query ?? {}), ...(segments.length ? { path: segments } : {}) },
    headers: {
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.origin ? { origin: opts.origin } : {}),
      ...(opts.contentLength !== undefined ? { 'content-length': String(opts.contentLength) } : {}),
    },
    socket: { remoteAddress: opts.ip ?? '198.51.100.7' },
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
    end() {
      return res;
    },
    send() {
      return res;
    },
    setHeader(k: string, v: unknown) {
      headers[k.toLowerCase()] = v;
      return res;
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
    removeHeader() {
      return res;
    },
    writeHead() {
      return res;
    },
    on() {
      return res;
    },
  };
  if (opts.claims) {
    (req as unknown as { blockClaims: BlockTokenClaims }).blockClaims = opts.claims;
    await createStorageHandler(opts.deps)(req, res as unknown as NextApiResponse);
  } else {
    await storageRoute(req, res as unknown as NextApiResponse);
  }
  return { status, body, headers, requestResult: blockRequestResult(res) };
}

/** Every response is checked for a numeric user id, under any key or value. */
function assertNoUserId(body: unknown, where: string) {
  const walk = (v: unknown, at: string) => {
    if (typeof v === 'number') {
      expect(ALL_UIDS.has(v), `${where}: user id at ${at}`).toBe(false);
    } else if (typeof v === 'string') {
      for (const uid of ALL_UIDS)
        expect(v.includes(String(uid)), `${where}: user id in ${at}`).toBe(false);
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${at}[${i}]`));
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        expect(['uid', 'userId', 'authorUserId', 'author_uid'], `${where}: key ${k}`).not.toContain(
          k
        );
        walk(x, `${at}.${k}`);
      }
    }
  };
  walk(body, '$');
}

// ---------------------------------------------------------------------------
// The contract matcher
// ---------------------------------------------------------------------------

type Vars = Record<string, unknown>;

function interpolate(s: string, vars: Vars): string {
  return s.replace(/\$\{([a-z]+)\}/g, (_, name: string) => String(vars[name]));
}

/** Request bodies: `${var}` and `$repeat:<s>:<n>` are expanded. */
function materialise(v: unknown, vars: Vars): unknown {
  if (typeof v === 'string') {
    const rep = /^\$repeat:(.):([0-9]+)$/.exec(v);
    return rep ? rep[1].repeat(Number(rep[2])) : interpolate(v, vars);
  }
  if (Array.isArray(v)) return v.map((x) => materialise(x, vars));
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [interpolate(k, vars), materialise(x, vars)])
    );
  }
  return v;
}

function matches(actual: unknown, expected: unknown, at: string, vars: Vars, errors: string[]) {
  const fail = (why: string) => errors.push(`${at}: ${why} (got ${JSON.stringify(actual)})`);
  if (typeof expected === 'string') {
    switch (expected) {
      case '$string':
        if (typeof actual !== 'string') fail('expected a string');
        return;
      case '$number':
        if (typeof actual !== 'number') fail('expected a number');
        return;
      case '$iso':
        if (
          typeof actual !== 'string' ||
          !/^\d{4}-\d\d-\d\dT/.test(actual) ||
          Number.isNaN(Date.parse(actual))
        )
          fail('expected an ISO timestamp');
        return;
      case '$present':
        if (actual === undefined) fail('expected present');
        return;
      case '$absent':
        if (actual !== undefined) fail('expected absent');
        return;
      case '$null':
        if (actual !== null) fail('expected null');
        return;
      default:
        if (actual !== interpolate(expected, vars)) fail(`expected ${interpolate(expected, vars)}`);
        return;
    }
  }
  if (expected && typeof expected === 'object' && '$capture' in expected) {
    if (actual === undefined || actual === null) fail('expected a value to capture');
    vars[(expected as { $capture: string }).$capture] = actual;
    return;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) {
      return fail(`expected an array of ${expected.length}`);
    }
    expected.forEach((e, i) => matches(actual[i], e, `${at}[${i}]`, vars, errors));
    return;
  }
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual))
      return fail('expected an object');
    for (const [k, e] of Object.entries(expected)) {
      matches((actual as Record<string, unknown>)[k], e, `${at}.${k}`, vars, errors);
    }
    return;
  }
  if (actual !== expected) fail(`expected ${JSON.stringify(expected)}`);
}

async function runCase(c: Case) {
  const appRows = freshApps(c.appStatus ?? 'approved');
  h.store = c.storage === 'disabled' ? createDocStore({ db: null }) : liveStore;
  const vars: Vars = {};
  if (c.consentMarker === 'unavailable') {
    failingGet = (key) => key.startsWith(REDIS_KEYS.BLOCKS.CONSENT_REVOKED_SCOPES);
  } else if (c.consentMarker) {
    for (const app of Object.values(appRows)) {
      for (const uid of ALL_UIDS) {
        kv.set(`${REDIS_KEYS.BLOCKS.CONSENT_REVOKED_SCOPES}:${uid}:${app.id}`, {
          value: JSON.stringify(c.consentMarker),
          ttl: -1,
        });
      }
    }
  }
  for (const [n, step] of c.steps.entries()) {
    for (let i = 0; i < (step.repeat ?? 1); i++) {
      vars.i = i;
      let token: string | null = null;
      if (step.as !== 'none') {
        const [who, appLabel] = step.as.split('@');
        const scopes = step.scopes ?? contract.defaultScopes;
        token =
          step.token === 'dev'
            ? await mintDevReal(appRows[appLabel], VIEWER_IDS[who], scopes)
            : await mint({
                app: appRows[appLabel],
                uid: who === 'anon' ? null : VIEWER_IDS[who],
                scopes,
              });
      }
      const reply = await call({
        token,
        method: step.method,
        path: interpolate(step.path, vars),
        query: step.query
          ? Object.fromEntries(
              Object.entries(step.query).map(([k, v]) => [k, interpolate(v, vars)])
            )
          : undefined,
        body: materialise(step.body, vars),
      });
      const where = `${c.name} — step ${n + 1}${step.repeat ? ` #${i + 1}` : ''} ${step.method} ${
        step.path
      }`;
      const errors: string[] = [];
      if (reply.status !== step.expect.status) {
        errors.push(
          `status ${reply.status} !== ${step.expect.status}: ${JSON.stringify(reply.body)}`
        );
      }
      if (step.expect.code !== undefined) {
        matches((reply.body as { code?: unknown })?.code, step.expect.code, '$.code', vars, errors);
      }
      if (step.expect.body !== undefined) matches(reply.body, step.expect.body, '$', vars, errors);
      expect(errors, where).toEqual([]);
      assertNoUserId(reply.body, where);
      // One envelope on every refusal, whichever layer refused.
      if (reply.status >= 400) {
        const b = reply.body as Record<string, unknown>;
        expect(typeof b.message, where).toBe('string');
        expect(b.error, where).toBe(b.message);
      }
    }
  }
}

/**
 * A dev token as the bearer `/api/v1/blocks/dev-token` route mints one for an APPROVED app:
 * the REAL clamp against `DEV_TOKEN_SCOPE_ALLOWLIST` (with an OAuth ceiling of 0, under which
 * only the no-OAuth-bit scopes survive), then the REAL shared signer.
 */
async function mintDevReal(app: AppRow, uid: number, scopeSource: string[]): Promise<string> {
  const granted = clampDevScopes({
    scopeSource,
    oauthAllowed: 0n,
    spendEntitled: false,
    spendRequested: false,
    allowlist: DEV_TOKEN_SCOPE_ALLOWLIST,
  });
  const { token } = await signDevScopedPageToken({
    userId: uid,
    signBlockId: app.blockId,
    signAppId: app.appId,
    signAppBlockId: app.id,
    blockInstanceId: `page_${app.id}`,
    granted,
    buzzBudget: undefined,
  });
  return token;
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

let harness: Harness;
let liveStore: DocStore;

beforeAll(async () => {
  // With the manual `schema_major` migration applied, so the route's stamping is observable (the
  // column-absent path is `doc-store.schema-major.pglite.test.ts`).
  harness = await createPgliteHarness({ rls: true, schemaMajor: true, docLevels: true });
  liveStore = createDocStore({
    db: harness.db,
    limits: { ...DEFAULT_DOC_STORE_LIMITS, userDocs: contract.limits.viewerDocs },
  });
  h.store = liveStore;
});

afterAll(async () => {
  await harness?.close();
});

beforeEach(() => {
  apps = [];
  publishRequests = [];
  h.runEnabled = true;
  h.authorEnabled = true;
  h.moderationMode = 'enforce';
  h.docLevels = false;
  h.indexBackfillApps = new Set();
  h.serveTimeApps = new Set();
  h.ch.capture = false;
  h.ch.inserts = [];
  h.users.clear();
  for (const [name, v] of Object.entries(contract.viewers))
    h.users.set(VIEWER_IDS[name], user(name, v.trusted));
  installRedis();
  installDb();
  h.store = liveStore;
});

afterEach(() => {
  expect(lua.errors).toEqual([]);
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('the contract file', () => {
  it('declares a storage block the manifest parser accepts in full', () => {
    const parsed = parseManifestStorage(MANIFEST);
    expect(parsed.errors).toEqual([]);
    expect([...parsed.collections.keys()].sort()).toEqual(
      Object.keys(contract.storage.collections).sort()
    );
  });

  it('every error code the storage handler can emit in phase 1 appears in some case', () => {
    const used = new Set(
      contract.cases.flatMap((c) => c.steps.map((s) => s.expect.code)).filter(Boolean)
    );
    // Derived from the one status table; the exclusions are named, so a NEW code is required
    // here until a case reaches it or it is excluded with a reason.
    const UNREACHABLE_IN_PHASE_1: Record<string, string> = {
      service_unavailable: 'the approval read failed; pinned in the REST characterisation table',
      index_building:
        'raised only while a reindex run builds an index (flag app-blocks-storage-index-backfill), which the request table cannot express; the index-building block below',
      cursor_expired: 'change feed, a later phase',
      internal_error: 'an unexpected fault; its own test below',
      resource_not_owned:
        'needs model-version rows the request table cannot express; the ownedModelVersions block below',
      moderator_removed:
        'needs a moderator delete, which the request table cannot express; the closed-key block below',
      import_not_declared:
        'needs two apps with different manifests, which the request table cannot express; the cross-app imports block below',
      not_exportable:
        'needs two apps with different manifests, which the request table cannot express; the cross-app imports block below',
      hook_rejected:
        'needs a hook source and a runner, which the request table cannot express yet; doc-store-api.hooks.test.ts',
      hook_unavailable:
        'needs a hook source and a runner, which the request table cannot express yet; doc-store-api.hooks.test.ts',
      not_supported_here:
        'the signed internal route (doc-store-api.unchanged-writes.test.ts), and an index query on a collection with a readHook (doc-store-api.hooks.test.ts, "read hooks on the read path"), which the request table cannot express',
      stale_major:
        'raised only on the signed internal route, never the public one; doc-store-api.unchanged-writes.test.ts',
      removed:
        'raised by nothing since the mark, counter and publish routes were removed (rollout step 5): they answer as unknown routes',
    };
    const reachable = Object.keys(STORAGE_ERROR_STATUS).filter(
      (code) => !(code in UNREACHABLE_IN_PHASE_1)
    );
    expect(reachable.length).toBeGreaterThanOrEqual(18);
    expect(reachable.filter((code) => !used.has(code))).toEqual([]);
  });

  it('the matcher and the user-id check go red on what they must refuse (positive control)', () => {
    const errs = (actual: unknown, expected: unknown) => {
      const out: string[] = [];
      matches(actual, expected, '$', {}, out);
      return out.length;
    };
    expect(errs({ a: 1 }, { a: '$absent' })).toBe(1);
    expect(errs({ a: 0 }, { a: '$null' })).toBe(1);
    expect(errs([1, 2], [1])).toBe(1);
    expect(errs({ a: { b: 2 } }, { a: { b: 3 } })).toBe(1);
    expect(errs('x', '$iso')).toBe(1);
    expect(errs({ a: 1, extra: 2 }, { a: 1 })).toBe(0);
    const uid = [...ALL_UIDS][0];
    expect(() => assertNoUserId({ author: { id: uid } }, 'control')).toThrow();
    expect(() => assertNoUserId({ author: { uid: 5 } }, 'control')).toThrow();
    expect(() => assertNoUserId({ s: `cursor~${uid}` }, 'control')).toThrow();
    expect(() => assertNoUserId({ ok: 1 }, 'control')).not.toThrow();
  });
});

describe('contract cases against the real handlers', () => {
  it.each(contract.cases.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    await runCase(c);
  });
});

describe('reserved path segments cannot collide with a collection name or a document key', () => {
  it('each reserved segment is outside the alphabet at its own position, or is parsed as a value everywhere else', () => {
    for (const { segment, position } of STORAGE_RESERVED_SEGMENTS) {
      if (position === 0) {
        // At the collection position: a leading `_` is outside the collection alphabet, and
        // the word cannot be a collection on any route.
        expect(APP_STORAGE_COLLECTION_NAME_RE.test(segment), segment).toBe(false);
        expect(matchStorageRoute('GET', [segment])).toBeNull();
      }
      if (position === 1) {
        // At the KEY position (`@me`): outside the key alphabet, so never a stored key, and routed
        // as the viewer's own document instead.
        expect(DOC_STORE_BOUNDS.key.test(segment), segment).toBe(false);
        expect(matchStorageRoute('GET', ['c', segment])).toEqual({
          route: { op: 'getMine', collection: 'c', parent: null },
        });
        expect(matchStorageRoute('PUT', ['c', segment, 'p1'])).toEqual({
          route: { op: 'putMine', collection: 'c', parent: 'p1' },
        });
        continue;
      }
      // As a document KEY (the second segment) every reserved word is a valid key and is
      // parsed as exactly that key, on every document route.
      expect(DOC_STORE_BOUNDS.key.test(segment), segment).toBe(true);
      expect(matchStorageRoute('GET', ['c', segment])).toEqual({
        route: { op: 'get', collection: 'c', key: segment },
      });
      // As a COLLECTION, every reserved word the collection alphabet admits is parsed as one.
      if (APP_STORAGE_COLLECTION_NAME_RE.test(segment)) {
        expect(matchStorageRoute('GET', [segment])).toEqual({
          route: { op: 'list', collection: segment },
        });
      }
    }
  });

  // `counters`, `marks`, `_publish` and `_unpublish` were reserved words until the tally and publish
  // routes were removed (rollout step 5); documents and collections named like them stay addressable.
  it('live: documents keyed with every once-reserved word, in collections NAMED like them, are addressable', async () => {
    const decl = { visibility: 'shared', write: 'own', marks: ['vote'], counters: ['views'] };
    const { A } = freshApps('approved', {
      scopes: contract.defaultScopes,
      storage: { collections: { counters: decl, marks: decl, prefs: { visibility: 'private' } } },
    });
    const token = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    for (const coll of ['counters', 'marks']) {
      for (const key of ['_get', 'counters', 'marks', '_publish']) {
        const put = await call({
          token,
          method: 'PUT',
          path: `/${coll}/${key}`,
          body: { data: { at: `${coll}/${key}` } },
        });
        expect(put.status, `${coll}/${key}`).toBe(200);
        const get = await call({ token, method: 'GET', path: `/${coll}/${key}` });
        expect(get.body).toMatchObject({ key, data: { at: `${coll}/${key}` } });
        // The removed per-tally paths under it are no route at all.
        const mark = await call({ token, method: 'PUT', path: `/${coll}/${key}/marks/vote` });
        expect({ status: mark.status, code: (mark.body as { code?: unknown }).code }).toEqual({
          status: 404,
          code: 'not_found',
        });
        const inc = await call({ token, method: 'POST', path: `/${coll}/${key}/counters/views` });
        expect({ status: inc.status, code: (inc.body as { code?: unknown }).code }).toEqual({
          status: 404,
          code: 'not_found',
        });
      }
      const many = await call({
        token,
        method: 'POST',
        path: `/_get/${coll}`,
        body: { keys: ['_get', 'marks'] },
      });
      expect((many.body as { items: { key: string }[] }).items.map((d) => d.key)).toEqual([
        '_get',
        'marks',
      ]);
    }
  });
});

describe('namespaces per token kind', () => {
  it('a REAL dev mint carries both storage scopes and writes dev:<uid> under the approved app id', async () => {
    const { A } = freshApps();
    const dev = await mintDevReal(A, VIEWER_IDS.v2, contract.defaultScopes);
    const put = await call({
      token: dev,
      method: 'PUT',
      path: '/posts/devkey',
      body: { data: { from: 'dev' } },
    });
    expect(put.status).toBe(200);
    const rows = await harness.raw(`SELECT app_id, ns FROM appdata.doc WHERE key = 'devkey'`);
    expect(rows).toEqual([{ app_id: A.id, ns: `dev:${VIEWER_IDS.v2}` }]);
    // Invisible to the same viewer in production, and to another developer's namespace.
    const prod = await mint({ app: A, uid: VIEWER_IDS.v2, scopes: contract.defaultScopes });
    expect((await call({ token: prod, method: 'GET', path: '/posts/devkey' })).status).toBe(404);
    const other = await mintDevReal(A, VIEWER_IDS.v1, contract.defaultScopes);
    expect((await call({ token: other, method: 'GET', path: '/posts/devkey' })).status).toBe(404);
  });

  it('a REAL dev mint for an app that is not approved gets no storage', async () => {
    const { A } = freshApps('pending');
    const dev = await mintDevReal(A, VIEWER_IDS.v2, contract.defaultScopes);
    const r = await call({ token: dev, method: 'GET', path: '/prefs/k' });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'not_eligible', details: { reason: 'app_not_approved' } });
  });

  /** A token from the REAL run-for-real review mint, for `uid` reviewing `pubreq`. */
  async function realReviewMint(
    pubreq: { id: string; status: string; slug: string; manifest: unknown },
    uid: number
  ): Promise<{ token: string; scopes: string[] }> {
    const { mintReviewBlockToken } = await import(
      '~/server/services/blocks/publish-request.service'
    );
    dbMock.dbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pubreq);
    const minted = await mintReviewBlockToken({
      publishRequestId: pubreq.id,
      modUserId: uid,
      runForReal: true,
    });
    return minted as { token: string; scopes: string[] };
  }

  it("the REAL review run-for-real mint carries both storage scopes and reaches the store, in the moderator's own namespace", async () => {
    freshApps();
    const pubreq = {
      id: 'pubreq_01JREVIEWREALMINT0000000',
      status: 'pending',
      slug: 'review-real-mint',
      manifest: MANIFEST,
    };
    publishRequests.push(pubreq);
    const { token, scopes } = await realReviewMint(pubreq, VIEWER_IDS.v1);
    expect(scopes).toEqual(['apps:storage', 'apps:storage:publish', 'user:read:self']);
    const put = await call({ token, method: 'PUT', path: '/prefs/k', body: { data: { a: 1 } } });
    expect(put.status).toBe(200);
    const shared = await call({
      token,
      method: 'PUT',
      path: '/posts/p1',
      body: { data: { status: 'open' } },
    });
    expect(shared.status).toBe(200);
    const rows = await harness.raw(
      `SELECT app_id, ns, coll FROM appdata.doc WHERE app_id = $1 ORDER BY coll`,
      [pubreq.id]
    );
    expect(rows).toEqual([
      { app_id: pubreq.id, ns: `rev:${pubreq.id}:${VIEWER_IDS.v1}`, coll: 'posts' },
      { app_id: pubreq.id, ns: `rev:${pubreq.id}:${VIEWER_IDS.v1}`, coll: 'prefs' },
    ]);
  });

  it('two moderators reviewing ONE request share nothing: private and shared docs, reports', async () => {
    freshApps();
    const pubreq = {
      id: 'pubreq_01JREVIEWTWOMODS00000000',
      status: 'pending',
      slug: 'review-two-mods',
      manifest: MANIFEST,
    };
    publishRequests.push(pubreq);
    const m1 = (await realReviewMint(pubreq, VIEWER_IDS.v1)).token;
    const m2 = (await realReviewMint(pubreq, VIEWER_IDS.v2)).token;
    const req = (token: string, method: string, path: string, body?: unknown) =>
      call({ token, method, path, body });

    const posts: DocCollection = {
      name: 'posts',
      config: parseManifestStorage(MANIFEST).collections.get('posts')!,
    };
    const nsOf = (uid: number) => `rev:${pubreq.id}:${uid}`;
    const reportAs = (uid: number) =>
      liveStore.report({ appId: pubreq.id, ns: nsOf(uid), viewerUid: uid }, posts, 'p1');

    // Moderator 1 writes a private doc and two shared docs, and reports one (the report API's
    // store write, in moderator 1's own namespace).
    expect((await req(m1, 'PUT', '/prefs/k', { data: { who: 1 } })).status).toBe(200);
    expect((await req(m1, 'PUT', '/posts/p1', { data: { status: 'open' } })).status).toBe(200);
    expect((await req(m1, 'PUT', '/notes/g1', { data: { t: 'mine' } })).status).toBe(200);
    expect(await reportAs(VIEWER_IDS.v1)).toEqual({ added: true });

    // Moderator 2 sees none of it.
    expect((await req(m2, 'GET', '/prefs/k')).status).toBe(404);
    expect((await req(m2, 'GET', '/posts/p1')).status).toBe(404);
    expect((await req(m2, 'GET', '/notes/g1')).status).toBe(404);
    expect((await req(m2, 'GET', '/posts')).body).toMatchObject({ items: [] });
    // The same keys are fresh for moderator 2: no `not_author` on moderator 1's shared doc, and a
    // report there finds moderator 2's own document, not moderator 1's.
    expect((await req(m2, 'PUT', '/posts/p1', { data: { status: 'closed' } })).body).toMatchObject({
      version: 1,
      author: { kind: 'user', isViewer: true },
    });
    expect(await reportAs(VIEWER_IDS.v2)).toEqual({ added: true });

    // …and moderator 1's own data is unchanged by moderator 2's writes.
    expect((await req(m1, 'GET', '/posts/p1')).body).toMatchObject({
      data: { status: 'open' },
      version: 1,
    });
    expect((await req(m1, 'GET', '/notes/g1')).body).toMatchObject({ data: { t: 'mine' } });
    expect(
      await harness.raw(
        `SELECT ns FROM appdata.doc_mark WHERE app_id = $1 AND name = 'report' ORDER BY ns`,
        [pubreq.id]
      )
    ).toEqual([nsOf(VIEWER_IDS.v1), nsOf(VIEWER_IDS.v2)].sort().map((ns) => ({ ns })));
    expect((await req(m1, 'GET', '/posts')).body).toMatchObject({
      items: [{ key: 'p1', data: { status: 'open' } }],
    });
    // Two namespaces, one per moderator, for the one request.
    const ns = await harness.raw(
      `SELECT DISTINCT ns FROM appdata.doc WHERE app_id = $1 ORDER BY ns`,
      [pubreq.id]
    );
    expect(ns.map((r) => r.ns)).toEqual(
      [`rev:${pubreq.id}:${VIEWER_IDS.v1}`, `rev:${pubreq.id}:${VIEWER_IDS.v2}`].sort()
    );

    // The purge a decision runs finds exactly the namespaces the route wrote: nothing of the
    // request is left in any table. A delete first, so the tombstone table has a row too, and a
    // positive control that every table HAS rows before the purge.
    expect((await req(m1, 'PUT', '/notes/n1', { data: { t: 'x' } })).status).toBe(200);
    expect((await req(m1, 'DELETE', '/notes/n1')).status).toBe(200);
    const TABLES = ['doc', 'doc_index', 'doc_mark', 'doc_tomb', 'usage_app', 'usage_user'];
    const count = async (t: string) =>
      Number(
        (
          await harness.raw(`SELECT count(*)::int AS n FROM appdata.${t} WHERE app_id = $1`, [
            pubreq.id,
          ])
        )[0].n
      );
    for (const t of TABLES) expect({ t, rows: (await count(t)) > 0 }).toEqual({ t, rows: true });
    expect(
      (await createDocStoreMaintenance({ db: harness.db }).purgeReview(pubreq.id)).rows
    ).toBeGreaterThan(0);
    for (const t of TABLES) expect({ t, rows: await count(t) }).toEqual({ t, rows: 0 });
  });

  it('the run gate on the token subject refuses with not_eligible apps_disabled', async () => {
    const { A } = freshApps();
    h.runEnabled = false;
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const r = await call({ token: t, method: 'GET', path: '/posts' });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'not_eligible', details: { reason: 'apps_disabled' } });
  });

  describe('schema_major: the major a write is stamped with follows the token kind', () => {
    // Approved history for A: `prefs` gains a schema, then (at the enforced MANIFEST) loses it
    // again, so it is on @v3; `posts` loses one it had from the start, so it is on @v2; `notes`
    // never changes (@v1). Distinct majors per collection.
    const withSchema = (names: string[]) => ({
      ...MANIFEST,
      storage: {
        collections: Object.fromEntries(
          Object.entries(contract.storage.collections).map(([name, decl]) => [
            name,
            names.includes(name) ? { ...(decl as object), schema: { type: 'object' } } : decl,
          ])
        ),
      },
    });
    const historyOf = (appBlockId: string) => [
      {
        id: `pubreq_${appBlockId}_a`,
        manifest: withSchema(['posts']),
        reviewedAt: new Date('2026-10-01T00:00:00Z'),
      },
      {
        id: `pubreq_${appBlockId}_b`,
        manifest: withSchema(['posts', 'prefs']),
        reviewedAt: new Date('2026-10-02T00:00:00Z'),
      },
    ];
    const majorOf = async (appId: string, ns: string, key: string) =>
      (
        await harness.raw(
          `SELECT d.schema_major FROM appdata.doc d WHERE d.app_id = $1 AND d.ns = $2 AND d.key = $3`,
          [appId, ns, key]
        )
      ).map((r) => r.schema_major);

    beforeEach(() => {
      // Any app's history is the one above, so a write that WERE stamped would carry a major.
      dbMock.dbWrite.appBlockPublishRequest.findMany.mockImplementation(
        async ({ where }: { where: { appBlockId: string } }) => historyOf(where.appBlockId)
      );
    });

    it('control: every history manifest parses, so the derivation replays it rather than skipping it', () => {
      for (const step of historyOf('apb_any')) {
        expect({ id: step.id, errors: parseManifestStorage(step.manifest).errors }).toEqual({
          id: step.id,
          errors: [],
        });
      }
    });

    it('🔴 a production write stamps the collection’s current major: a private put, a shared create and a shared put', async () => {
      const { A } = freshApps();
      const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
      expect(
        (await call({ token: t, method: 'PUT', path: '/prefs/k1', body: { data: { a: 1 } } }))
          .status
      ).toBe(200);
      const created = await call({
        token: t,
        method: 'POST',
        path: '/notes',
        body: { data: { t: 'g1' } },
      });
      expect(created.status).toBe(201);
      const g1 = (created.body as { key: string }).key;
      expect(
        (
          await call({
            token: t,
            method: 'PUT',
            path: '/posts/p1',
            body: { data: { status: 'open' } },
          })
        ).status
      ).toBe(200);
      expect(await majorOf(A.id, 'prod', 'k1')).toEqual([3]);
      expect(await majorOf(A.id, 'prod', 'p1')).toEqual([2]);
      expect(await majorOf(A.id, 'prod', g1)).toEqual([1]);
    });

    it('🔴 a dev write never stamps', async () => {
      const { A } = freshApps();
      const dev = await mintDevReal(A, VIEWER_IDS.v2, contract.defaultScopes);
      expect(
        (await call({ token: dev, method: 'PUT', path: '/prefs/k1', body: { data: { a: 1 } } }))
          .status
      ).toBe(200);
      expect(
        (await call({ token: dev, method: 'PUT', path: '/notes/g1', body: { data: { t: 1 } } }))
          .status
      ).toBe(200);
      const ns = `dev:${VIEWER_IDS.v2}`;
      expect(await majorOf(A.id, ns, 'k1')).toEqual([null]);
      expect(await majorOf(A.id, ns, 'g1')).toEqual([null]);
    });

    it('🔴 a review write never stamps: it leaves a stamp it did not write alone', async () => {
      freshApps();
      const pubreq = {
        id: 'pubreq_01JREVIEWNOSTAMP00000000',
        status: 'pending',
        slug: 'review-no-stamp',
        manifest: MANIFEST,
      };
      publishRequests.push(pubreq);
      const { token } = await realReviewMint(pubreq, VIEWER_IDS.v1);
      const ns = `rev:${pubreq.id}:${VIEWER_IDS.v1}`;
      expect(
        (await call({ token, method: 'PUT', path: '/prefs/k1', body: { data: { a: 1 } } })).status
      ).toBe(200);
      // A review token has no enforced manifest, so a stamp would be NULL; a sentinel tells
      // "left alone" from "stamped NULL".
      await harness.raw(
        `UPDATE appdata.doc d SET schema_major = 97 WHERE d.app_id = $1 AND d.ns = $2 AND d.key = 'k1'`,
        [pubreq.id, ns]
      );
      expect(
        (await call({ token, method: 'PUT', path: '/prefs/k1', body: { data: { a: 2 } } })).status
      ).toBe(200);
      expect(await majorOf(pubreq.id, ns, 'k1')).toEqual([97]);
    });
  });
});

describe('serve-time reads (app-blocks-storage-serve-time): a stored body served at the current major', () => {
  // `prefs` @v1 {name, keep} (closed) → @v2 {title, keep} by a rename, at the enforced manifest.
  // `notes` had a schema at @v1 and lost it at the enforced manifest: @v2, no steps.
  const R1 = {
    type: 'object',
    additionalProperties: false,
    properties: { name: { type: 'string' }, keep: { type: 'number' } },
  };
  const R2 = {
    type: 'object',
    additionalProperties: false,
    properties: { title: { type: 'string' }, keep: { type: 'number' } },
  };
  const collections = contract.storage.collections as Record<string, object>;
  const V1 = {
    ...MANIFEST,
    storage: {
      collections: {
        ...collections,
        prefs: { visibility: 'private', schema: R1 },
        notes: { ...collections.notes, schema: { type: 'object' } },
      },
    },
  };
  const HEAD = {
    ...MANIFEST,
    storage: {
      collections: {
        ...collections,
        prefs: {
          visibility: 'private',
          schema: R2,
          migrations: [{ op: 'rename', from: '/name', to: '/title' }],
        },
      },
    },
  };
  const V1_BODY = { name: 'Sage', keep: 31 };
  const V2_BODY = { title: 'Sage', keep: 31 };

  beforeEach(() => {
    dbMock.dbWrite.appBlockPublishRequest.findMany.mockImplementation(
      async ({ where }: { where: { appBlockId: string } }) => [
        {
          id: `pubreq_${where.appBlockId}_v1`,
          manifest: V1,
          reviewedAt: new Date('2026-10-01T00:00:00Z'),
        },
      ]
    );
  });

  /** A document written under @v1, as a write before the rename stamped it. */
  async function seedV1(
    appId: string,
    uid: number,
    coll: string,
    key: string,
    data: object,
    ns = 'prod'
  ) {
    const config = parseManifestStorage(V1).collections.get(coll);
    if (!config) throw new Error(`V1 does not declare ${coll}`);
    await liveStore.put(
      { appId, ns, viewerUid: uid },
      { name: coll, config, schemaMajor: 1 },
      key,
      data as Record<string, unknown>
    );
  }
  const stored = async (appId: string, key: string) =>
    harness.raw(
      `SELECT d.data, d.version, d.schema_major FROM appdata.doc d WHERE d.app_id = $1 AND d.ns = 'prod' AND d.key = $2`,
      [appId, key]
    );

  it('control: the history and the enforced manifest parse, so the derivation replays them', () => {
    expect(parseManifestStorage(V1).errors).toEqual([]);
    expect(parseManifestStorage(HEAD).errors).toEqual([]);
  });

  it('🔴 with the flag on, get, getMany and list serve a @v1 body at @v2; off, as stored', async () => {
    const { A } = freshApps('approved', HEAD);
    await seedV1(A.id, VIEWER_IDS.v1, 'prefs', 'k1', V1_BODY);
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const reads = async () => {
      const get = await call({ token: t, method: 'GET', path: '/prefs/k1' });
      const many = await call({
        token: t,
        method: 'POST',
        path: '/_get/prefs',
        body: { keys: ['k1'] },
      });
      const list = await call({ token: t, method: 'GET', path: '/prefs' });
      return [get, many, list].map((r) => r.status === 200 && r.body);
    };

    const off = await reads();
    expect(off[0]).toMatchObject({ key: 'k1', data: V1_BODY });
    expect(off[1]).toMatchObject({ items: [{ key: 'k1', data: V1_BODY }] });
    expect(off[2]).toMatchObject({ items: [{ key: 'k1', data: V1_BODY }] });

    h.serveTimeApps = new Set([A.id]);
    const [get, many, list] = await reads();
    expect(get).toMatchObject({ key: 'k1', data: V2_BODY, version: 1 });
    expect(many).toMatchObject({ items: [{ key: 'k1', data: V2_BODY }] });
    expect(list).toMatchObject({ items: [{ key: 'k1', data: V2_BODY }] });
    // Served, never rewritten.
    expect(await stored(A.id, 'k1')).toEqual([{ data: V1_BODY, version: 1, schema_major: 1 }]);
  });

  it('🔴 the flag is read for the app whose documents these are (the production namespace only)', async () => {
    const { A, B } = freshApps('approved', HEAD);
    await seedV1(A.id, VIEWER_IDS.v1, 'prefs', 'k1', V1_BODY);
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    h.serveTimeApps = new Set([B.id]);
    const before = h.isFlipt.mock.calls.length;
    const r = await call({ token: t, method: 'GET', path: '/prefs/k1' });
    expect(r.body).toMatchObject({ data: V1_BODY });
    const entities = h.isFlipt.mock.calls
      .slice(before)
      .filter(([flag]) => flag === 'app-blocks-storage-serve-time')
      .map(([, entityId]) => entityId);
    expect(entities).toEqual([A.id]);
  });

  it('🔴 a development namespace is never served, even with the flag on and a stamp present', async () => {
    const { A } = freshApps('approved', HEAD);
    const ns = `dev:${VIEWER_IDS.v2}`;
    // A dev write is never stamped; the stamp is set here so a served read WOULD carry the body.
    await seedV1(A.id, VIEWER_IDS.v2, 'prefs', 'k1', V1_BODY, ns);
    h.serveTimeApps = new Set([A.id]);
    const dev = await mintDevReal(A, VIEWER_IDS.v2, contract.defaultScopes);
    const r = await call({ token: dev, method: 'GET', path: '/prefs/k1' });
    expect(r.body).toMatchObject({ data: V1_BODY });
    // Control: the same body, stamped the same, in production is served.
    await seedV1(A.id, VIEWER_IDS.v2, 'prefs', 'k1', V1_BODY);
    const prod = await mint({ app: A, uid: VIEWER_IDS.v2, scopes: contract.defaultScopes });
    expect((await call({ token: prod, method: 'GET', path: '/prefs/k1' })).body).toMatchObject({
      data: V2_BODY,
    });
  });

  it('invariant guard: a stamp above the current major (a late hold restored the prior manifest) is served as stored, never a 500', async () => {
    const { A } = freshApps('approved', HEAD);
    await seedV1(A.id, VIEWER_IDS.v1, 'prefs', 'k1', V1_BODY);
    await harness.raw(
      `UPDATE appdata.doc d SET schema_major = 9 WHERE d.app_id = $1 AND d.ns = 'prod' AND d.key = 'k1'`,
      [A.id]
    );
    h.serveTimeApps = new Set([A.id]);
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const get = await call({ token: t, method: 'GET', path: '/prefs/k1' });
    expect([get.status, get.body]).toEqual([200, expect.objectContaining({ data: V1_BODY })]);
    const list = await call({ token: t, method: 'GET', path: '/prefs' });
    expect([list.status, list.body]).toEqual([
      200,
      expect.objectContaining({ items: [expect.objectContaining({ data: V1_BODY })] }),
    ]);
  });

  it('🔴 with the flag on, an unchanged shared put of a document stamped with an older major is written, so it is re-stamped', async () => {
    const { A } = freshApps('approved', HEAD);
    await seedV1(A.id, VIEWER_IDS.v1, 'notes', 'n1', { t: 1 });
    h.unchangedWritesApps = new Set([A.id]);
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const put = () =>
      call({ token: t, method: 'PUT', path: '/notes/n1', body: { data: { t: 1 } } });

    // Flag off: unchanged, nothing written (as before serve time).
    expect((await put()).status).toBe(200);
    expect(await stored(A.id, 'n1')).toEqual([{ data: { t: 1 }, version: 1, schema_major: 1 }]);

    h.serveTimeApps = new Set([A.id]);
    expect((await put()).status).toBe(200);
    expect(await stored(A.id, 'n1')).toEqual([{ data: { t: 1 }, version: 2, schema_major: 2 }]);
    // Now at its own stamp, the next identical put is unchanged again.
    expect((await put()).status).toBe(200);
    expect(await stored(A.id, 'n1')).toEqual([{ data: { t: 1 }, version: 2, schema_major: 2 }]);
  });
});

// A first read of a key that was never written is a 404 by contract. The per-app REST counter
// (`civitai_app_block_requests_total`) used to count it as `client_error`, inflating every
// storage-using app's error ratio. Red on origin/main: `requestResult` was `client_error`.
describe('a document read miss is not an error on the per-app REST counter', () => {
  it('GET of a missing document records result=not_found', async () => {
    const { A } = freshApps();
    const token = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const miss = await call({ token, method: 'GET', path: '/prefs/never-written' });
    expect(miss.status).toBe(404);
    expect(miss.body).toMatchObject({ code: 'not_found' });
    expect(miss.requestResult).toBe('not_found');
  });

  it('a hit is still success, and other 404s are still client_error', async () => {
    const { A } = freshApps();
    const token = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const put = await call({ token, method: 'PUT', path: '/prefs/k1', body: { data: { n: 1 } } });
    expect(put.status).toBe(200);
    expect((await call({ token, method: 'GET', path: '/prefs/k1' })).requestResult).toBe('success');
    // An unmatched route is also `code: not_found`, but it is the caller's mistake, not a miss.
    const noRoute = await call({ token, method: 'GET', path: '/a/b/c/d/e' });
    expect(noRoute.status).toBe(404);
    expect(noRoute.body).toMatchObject({ code: 'not_found' });
    expect(noRoute.requestResult).toBe('client_error');
    const undeclared = await call({ token, method: 'GET', path: '/undeclaredcoll/k1' });
    expect(undeclared.status).toBe(404);
    expect(undeclared.body).toMatchObject({ code: 'collection_not_declared' });
    expect(undeclared.requestResult).toBe('client_error');
  });
});

describe('rate limits: separate buckets', () => {
  it('reads: 300 per minute per (app, viewer); anonymous readers per IP; writes and other viewers unaffected', async () => {
    const { A, B } = freshApps();
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const v1b = await mint({ app: B, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const v2 = await mint({ app: A, uid: VIEWER_IDS.v2, scopes: contract.defaultScopes });
    const anon = await mint({ app: A, uid: null, scopes: ['apps:storage'] });
    for (let i = 0; i < 300; i++) {
      expect((await call({ token: v1, method: 'GET', path: '/posts/x' })).status).toBe(404);
    }
    const refused = await call({ token: v1, method: 'GET', path: '/posts/x' });
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ code: 'rate_limited', details: { bucket: 'read' } });
    expect(refused.headers['retry-after']).toBe('60');
    expect(
      (await call({ token: v1, method: 'PUT', path: '/prefs/w', body: { data: {} } })).status
    ).toBe(200);
    expect((await call({ token: v1b, method: 'GET', path: '/posts/x' })).status).toBe(404);
    expect((await call({ token: v2, method: 'GET', path: '/posts/x' })).status).toBe(404);

    for (let i = 0; i < 300; i++) {
      expect(
        (await call({ token: anon, method: 'GET', path: '/posts/x', ip: '203.0.113.9' })).status
      ).toBe(404);
    }
    expect(
      (await call({ token: anon, method: 'GET', path: '/posts/x', ip: '203.0.113.9' })).status
    ).toBe(429);
    expect(
      (await call({ token: anon, method: 'GET', path: '/posts/x', ip: '203.0.113.10' })).status
    ).toBe(404);
  });

  it('private writes: 120 per minute per (app, viewer); reads unaffected', async () => {
    const { A } = freshApps();
    // Room for 121 documents, so the store's own ceiling cannot be what refuses.
    h.store = createDocStore({ db: harness.db, limits: DEFAULT_DOC_STORE_LIMITS });
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    for (let i = 0; i < 120; i++) {
      expect(
        (await call({ token: v1, method: 'PUT', path: '/prefs/same', body: { data: { i } } }))
          .status
      ).toBe(200);
    }
    const refused = await call({
      token: v1,
      method: 'PUT',
      path: '/prefs/same',
      body: { data: {} },
    });
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({
      code: 'rate_limited',
      details: { bucket: 'write' },
    });
    expect((await call({ token: v1, method: 'GET', path: '/prefs/same' })).body).toMatchObject({
      version: 120,
    });
  });

  it("shared document writes spend the document store's own shared write budget (burst 30); private writes do not", async () => {
    const { A } = freshApps();
    // Room for more documents than the burst, so the store's own ceiling cannot be what refuses.
    h.store = createDocStore({ db: harness.db, limits: DEFAULT_DOC_STORE_LIMITS });
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    for (let i = 0; i < 30; i++) {
      expect(
        (await call({ token: v1, method: 'PUT', path: `/posts/p${i}`, body: { data: {} } })).status
      ).toBe(200);
    }
    const refused = await call({
      token: v1,
      method: 'PUT',
      path: '/posts/p30',
      body: { data: {} },
    });
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({
      code: 'rate_limited',
      details: { bucket: 'shared-write' },
    });
    expect(
      (await call({ token: v1, method: 'PUT', path: '/prefs/k', body: { data: {} } })).status
    ).toBe(200);
  });

  it('info reports the document store budget: 30 burst, 300 a day', async () => {
    const { A } = freshApps();
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const info = (await call({ token: v1, method: 'GET', path: '' })).body as {
      limits: { rate: Record<string, number> };
    };
    expect(info.limits.rate).toMatchObject({ sharedWritesBurst: 30, sharedWritesPerDay: 300 });
  });

  it('an exhausted legacy shared-KV budget for the same (viewer, app) does not refuse document writes', async () => {
    const { A } = freshApps();
    // Room for more documents than the burst, so the store's own ceiling cannot be what refuses.
    h.store = createDocStore({ db: harness.db, limits: DEFAULT_DOC_STORE_LIMITS });
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    // The legacy surface reserves on the same (user, app block id) pair the store resolves to.
    for (let i = 0; i < 10; i++) {
      expect((await reserveSharedWrite(VIEWER_IDS.v1, A.id)).allowed).toBe(true);
    }
    expect((await reserveSharedWrite(VIEWER_IDS.v1, A.id)).allowed).toBe(false);
    for (let i = 0; i < 30; i++) {
      expect(
        (await call({ token: v1, method: 'PUT', path: `/posts/q${i}`, body: { data: {} } })).status
      ).toBe(200);
    }
    const refused = await call({
      token: v1,
      method: 'PUT',
      path: '/posts/q30',
      body: { data: {} },
    });
    expect(refused.status).toBe(429);
  });

  it('an exhausted document store budget leaves the legacy shared-KV budget whole', async () => {
    const { A } = freshApps();
    // Room for more documents than the burst, so the store's own ceiling cannot be what refuses.
    h.store = createDocStore({ db: harness.db, limits: DEFAULT_DOC_STORE_LIMITS });
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    for (let i = 0; i < 30; i++) {
      expect(
        (await call({ token: v1, method: 'PUT', path: `/posts/r${i}`, body: { data: {} } })).status
      ).toBe(200);
    }
    expect(
      (await call({ token: v1, method: 'PUT', path: '/posts/r30', body: { data: {} } })).status
    ).toBe(429);
    for (let i = 0; i < 10; i++) {
      expect((await reserveSharedWrite(VIEWER_IDS.v1, A.id)).allowed).toBe(true);
    }
    expect((await reserveSharedWrite(VIEWER_IDS.v1, A.id)).allowed).toBe(false);
  });

  it('a shared write refused by the store is charged as a rejection, and a refused body is not charged at all', async () => {
    const { A } = freshApps();
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const v2 = await mint({ app: A, uid: VIEWER_IDS.v2, scopes: contract.defaultScopes });
    expect(
      (await call({ token: v1, method: 'PUT', path: '/posts/owned', body: { data: {} } })).status
    ).toBe(200);
    // 25 malformed bodies: refused before the budget is touched.
    for (let i = 0; i < 25; i++) {
      expect(
        (await call({ token: v2, method: 'PUT', path: '/posts/owned', body: { data: 1 } })).status
      ).toBe(400);
    }
    // not_author lands after the reservation: refunded to burst, charged to rejections (10).
    for (let i = 0; i < 10; i++) {
      expect(
        (await call({ token: v2, method: 'PUT', path: '/posts/owned', body: { data: {} } })).status
      ).toBe(403);
    }
    const refused = await call({
      token: v2,
      method: 'PUT',
      path: '/posts/other',
      body: { data: {} },
    });
    expect(refused.body).toMatchObject({
      code: 'rate_limited',
      details: { bucket: 'shared-write' },
    });
  });
});

// The tally routes were removed (rollout step 5): each is no route at all, answered before any budget
// or trust lookup. The report mark alias's withdrawal is refused 400 at the same point, as before.
describe('a removed tally path is no route, before any budget or trust lookup', () => {
  it('an untrusted viewer gets 404 not_found, not 403, and spends nothing', async () => {
    const { A } = freshApps();
    const author = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const newbie = await mint({ app: A, uid: VIEWER_IDS.newbie, scopes: contract.defaultScopes });
    expect(
      (
        await call({
          token: author,
          method: 'PUT',
          path: '/posts/w',
          body: { data: { status: 'open' } },
        })
      ).status
    ).toBe(200);
    // Positive control: the same viewer IS refused by the trust gate on a shared write.
    expect(
      (
        await call({
          token: newbie,
          method: 'PUT',
          path: '/posts/n',
          body: { data: { status: 'open' } },
        })
      ).status
    ).toBe(403);
    const before = [...kv.keys()].filter((k) => k.includes(':docs-')).length;
    const evals = lua.calls.length;
    for (const [method, path] of [
      ['PUT', '/posts/w/marks/vote'],
      ['POST', '/posts/w/counters/views'],
    ] as const) {
      const r = await call({ token: newbie, method, path });
      expect({ path, status: r.status, code: (r.body as { code?: unknown }).code }).toEqual({
        path,
        status: 404,
        code: 'not_found',
      });
    }
    const withdraw = await call({ token: newbie, method: 'DELETE', path: '/posts/w/marks/report' });
    expect({ status: withdraw.status, code: (withdraw.body as { code?: unknown }).code }).toEqual({
      status: 400,
      code: 'invalid_request',
    });
    expect([...kv.keys()].filter((k) => k.includes(':docs-')).length).toBe(before);
    expect(lua.calls.length).toBe(evals);
  });
});

describe('route faults and CORS', () => {
  it('an unexpected store fault is a 500 internal_error that discloses nothing', async () => {
    const { A } = freshApps();
    h.store = {
      ...liveStore,
      get: async () => {
        throw new Error('connection to 10.0.0.1 refused');
      },
    } as DocStore;
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const r = await call({ token: t, method: 'GET', path: '/prefs/k' });
    expect(r.status).toBe(500);
    expect(r.body).toEqual({
      code: 'internal_error',
      message: 'An unexpected error occurred',
      error: 'An unexpected error occurred',
    });
  });

  it.each([
    [
      'the pool cannot hand out a connection',
      { connect: new Error('timeout exceeded when trying to connect') },
    ],
    [
      'the connection drops inside the transaction',
      { query: Object.assign(new Error('terminating connection'), { code: '57P01' }) },
    ],
  ])(
    '%s: a retryable 503 service_unavailable with Retry-After, not a 500',
    async (_name, fault: { connect?: Error; query?: Error }) => {
      const { A } = freshApps();
      // The REAL store over a pool that fails: the seam is the store's translation AND the
      // route's status/header mapping, so neither is stubbed.
      h.store = createDocStore({
        db: {
          connect: async () => {
            if (fault.connect) throw fault.connect;
            const real = await harness.db.connect();
            return {
              query: async (sql: string, params?: unknown[]) => {
                if (
                  fault.query &&
                  !sql.startsWith('BEGIN') &&
                  sql !== 'ROLLBACK' &&
                  !sql.includes('pg_roles')
                ) {
                  throw fault.query;
                }
                return real.query(sql, params);
              },
              release: (arg?: Error | boolean) => real.release(arg),
            };
          },
        },
      });
      const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
      const r = await call({ token: t, method: 'GET', path: '/prefs/k' });
      expect(r.status).toBe(503);
      expect(r.headers['retry-after']).toBe('1');
      expect(r.body).toEqual({
        code: 'service_unavailable',
        message: 'storage is temporarily unavailable',
        error: 'storage is temporarily unavailable',
        details: { retryAfter: 1 },
      });
    }
  );

  it('the preflight from an opaque origin allows PUT and DELETE, and no longer PATCH', async () => {
    const r = await call({ token: null, method: 'OPTIONS', path: '/prefs/k', origin: 'null' });
    expect(r.status).toBe(204);
    expect(r.headers['access-control-allow-methods']).toBe('GET, POST, PUT, DELETE, OPTIONS');
  });
});

describe('review findings: refusal detail, usage, budget refunds, review gates, CORS', () => {
  it('a moderation refusal carries the coarse category and the field — never the matched text or label', async () => {
    const { A } = freshApps();
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const r = await call({
      token: t,
      method: 'PUT',
      path: '/posts/p1',
      body: { data: { t: 'contract-blocked-term' } },
    });
    expect(r.status).toBe(422);
    expect((r.body as { details: unknown }).details).toEqual({
      category: 'blocked',
      field: 'data.t',
      fieldKind: 'value',
    });
    expect(JSON.stringify(r.body)).not.toMatch(/scanner-matched-text-zq81|scanner-label-zq82/);
  });

  describe('🔴 REGRESSION: a content_rejected refusal names the field as a JSON path', () => {
    // Every case: the refused text sits somewhere other than a top-level value, and the refusal
    // must say where — without the term, and without the text it sat in.
    const TERM = 'contract-minor-term';
    const FULL_TEXT = `the wizard says ${TERM} twice`;
    it.each([
      [
        'a nested string',
        { actions: [{ text: 'hello' }, { text: 'still fine' }, { text: FULL_TEXT }] },
        { field: 'data.actions[2].text', fieldKind: 'value' },
      ],
      [
        'an array element',
        { tags: ['calm', 'lake', FULL_TEXT] },
        { field: 'data.tags[2]', fieldKind: 'value' },
      ],
      [
        // The key IS the refused text: the refusal names the object that holds it.
        'an object key',
        { meta: { [FULL_TEXT]: 1, other: 2 } },
        { field: 'data.meta', fieldKind: 'key' },
      ],
      [
        // A key on the path that is itself refused text (a lower-priority hit, so the value below
        // it is the one the write is refused for) is replaced, not echoed.
        'a value under a refused key',
        { outer: { 'contract-blocked-term parent': { note: FULL_TEXT } } },
        { field: 'data.outer[*].note', fieldKind: 'value' },
      ],
      [
        'a key that is not a plain identifier',
        { 'my list': [FULL_TEXT] },
        { field: 'data["my list"][0]', fieldKind: 'value' },
      ],
    ])('%s', async (_name, data, named) => {
      const { A } = freshApps();
      const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
      const r = await call({ token: t, method: 'PUT', path: '/posts/p1', body: { data } });
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'content_rejected' });
      expect((r.body as { details: unknown }).details).toEqual({ category: 'blocked', ...named });
      const body = JSON.stringify(r.body);
      expect(body).not.toContain(TERM);
      expect(body).not.toContain(FULL_TEXT);
      expect(body).not.toContain('contract-blocked-term');
    });

    it('the document key → `key`, and the key text is not echoed', async () => {
      const { A } = freshApps();
      const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
      const r = await call({
        token: t,
        method: 'PUT',
        path: `/posts/a-${TERM}-b`,
        body: { data: { note: 'clean' } },
      });
      expect(r.status).toBe(422);
      expect((r.body as { details: unknown }).details).toEqual({
        category: 'blocked',
        field: 'key',
        fieldKind: 'value',
      });
      expect(JSON.stringify(r.body)).not.toContain(TERM);
    });
  });

  it("info: the viewer's usage is their own, distinct from the app's and another viewer's", async () => {
    const { A } = freshApps();
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const v2 = await mint({ app: A, uid: VIEWER_IDS.v2, scopes: contract.defaultScopes });
    for (const k of ['a', 'b', 'c']) {
      const r = await call({ token: v2, method: 'PUT', path: `/prefs/${k}`, body: { data: {} } });
      expect(r.status).toBe(200);
    }
    const mine = await call({
      token: v1,
      method: 'PUT',
      path: '/prefs/mine',
      body: { data: { x: 1 } },
    });
    expect(mine.status).toBe(200);
    const shared = await call({
      token: v2,
      method: 'PUT',
      path: '/posts/theirs',
      body: { data: { status: 'open' } },
    });
    expect(shared.status).toBe(200);
    type Info = {
      usage: { app: { docs: number; bytes: number }; viewer: { docs: number; bytes: number } };
    };
    const info = (await call({ token: v1, method: 'GET', path: '' })).body as Info;
    // `app` is the SHARED data only (v2's one post): the four private docs are each viewer's own.
    // `{"status": "open"}` is 18 bytes of jsonb text; `{"x": 1}` is 8.
    expect(info.usage).toEqual({
      app: { docs: 1, bytes: 18 },
      viewer: { docs: 1, bytes: 8 },
    });
    const theirs = (await call({ token: v2, method: 'GET', path: '' })).body as Info;
    // v2: three empty private docs (`{}`, 2 bytes each) and the post.
    expect(theirs.usage).toEqual({
      app: { docs: 1, bytes: 18 },
      viewer: { docs: 4, bytes: 24 },
    });
  });

  it('a refused write is refunded to the burst: 5 not_author refusals, then 30 writes all land', async () => {
    const { A } = freshApps();
    // Room for more documents than the burst, so the store's own ceiling cannot be what refuses.
    h.store = createDocStore({ db: harness.db, limits: DEFAULT_DOC_STORE_LIMITS });
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const v2 = await mint({ app: A, uid: VIEWER_IDS.v2, scopes: contract.defaultScopes });
    const owned = await call({
      token: v1,
      method: 'PUT',
      path: '/posts/owned',
      body: { data: {} },
    });
    expect(owned.status).toBe(200);
    for (let i = 0; i < 5; i++) {
      const r = await call({ token: v2, method: 'PUT', path: '/posts/owned', body: { data: {} } });
      expect(r.status).toBe(403);
    }
    // Had the refusals spent their tokens, only 25 of these would land.
    for (let i = 0; i < 30; i++) {
      const r = await call({
        token: v2,
        method: 'PUT',
        path: `/posts/v2-${i}`,
        body: { data: {} },
      });
      expect(r.status).toBe(200);
    }
  });

  it('a moderation outage is our fault: refunded and NOT charged as a rejection', async () => {
    const { A } = freshApps();
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    for (let i = 0; i < 12; i++) {
      const r = await call({
        token: v1,
        method: 'PUT',
        path: '/posts/x',
        body: { data: { t: 'contract-scanner-down' } },
      });
      expect(r.status).toBe(503);
    }
    // 12 outages exceed the 10-token rejection bucket: had they been charged, this refuses.
    const after = await call({ token: v1, method: 'PUT', path: '/posts/x', body: { data: {} } });
    expect(after.status).toBe(200);
  });

  it('a write that landed spends its token even if presenting it fails afterwards', async () => {
    const { A } = freshApps();
    // Room for more documents than the burst, so the store's own ceiling cannot be what refuses.
    h.store = createDocStore({ db: harness.db, limits: DEFAULT_DOC_STORE_LIMITS });
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    // The username lookup for the showAuthor collection runs after the store has committed.
    dbMock.dbRead.user.findMany.mockRejectedValueOnce(new Error('replica blip'));
    dbMock.dbRead.user.findMany.mockRejectedValueOnce(new Error('replica blip'));
    dbMock.dbRead.user.findMany.mockRejectedValueOnce(new Error('replica blip'));
    dbMock.dbRead.user.findMany.mockRejectedValueOnce(new Error('replica blip'));
    dbMock.dbRead.user.findMany.mockRejectedValueOnce(new Error('replica blip'));
    for (let i = 0; i < 5; i++) {
      const r = await call({ token: v1, method: 'PUT', path: `/posts/l${i}`, body: { data: {} } });
      expect(r.status).toBe(500);
    }
    const rows = await harness.raw(`SELECT count(*)::int AS n FROM appdata.doc WHERE app_id = $1`, [
      A.id,
    ]);
    expect(rows).toEqual([{ n: 5 }]);
    // Five landed writes spent five of the 30-token burst: 25 more land, the 26th is refused.
    // Refunding a landed write would let the 26th through (and rejections would not bind yet).
    for (let i = 5; i < 30; i++) {
      const r = await call({ token: v1, method: 'PUT', path: `/posts/l${i}`, body: { data: {} } });
      expect(r.status).toBe(200);
    }
    const refused = await call({
      token: v1,
      method: 'PUT',
      path: '/posts/l30',
      body: { data: {} },
    });
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({
      code: 'rate_limited',
      details: { bucket: 'shared-write' },
      rateLimit: {
        retryAfterSeconds: expect.any(Number),
        retryAt: expect.any(String),
        id: 'apps.doc-store',
        kind: 'abuse',
      },
    });
  });

  it('🔴 resolver review branch: a review token minted on red writes as origin red', async () => {
    const pr = { id: 'pubreq_01JREVIEWORIGIN00000000000', status: 'pending', manifest: MANIFEST };
    publishRequests.push(pr);
    const token = await mint({
      app: { id: pr.id, appId: 'appblk-review-origin', blockId: 'review-origin' },
      uid: VIEWER_IDS.v1,
      scopes: contract.defaultScopes,
      dev: true,
      reviewRunForReal: true,
      domain: 'red',
    });
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    const access = await resolveStorageAccess(claims, { consentUnavailable: false });
    expect(access.tokenKind).toBe('review');
    expect(access.ctx.writerOrigin).toBe('red');
  });

  // Hand-signed review tokens, so each resolver gate below is reached on its own (the REAL
  // run-for-real mint is exercised above).
  it('resolver review branch (hand-signed): rev namespace, author capability, sign-in, pending request', async () => {
    {
      const pr = { id: 'pubreq_01JREVIEWNAMESPACE00000000', status: 'pending', manifest: MANIFEST };
      publishRequests.push(pr);
      const t = await mint({
        app: { id: pr.id, appId: 'appblk-review', blockId: 'review-slug' },
        uid: VIEWER_IDS.v1,
        scopes: contract.defaultScopes,
        dev: true,
        reviewRunForReal: true,
      });
      const put = await call({ token: t, method: 'PUT', path: '/prefs/k', body: { data: {} } });
      expect(put.status).toBe(200);
      const rows = await harness.raw(
        `SELECT app_id, ns FROM appdata.doc WHERE key = 'k' AND app_id = $1`,
        [pr.id]
      );
      expect(rows).toEqual([{ app_id: pr.id, ns: `rev:${pr.id}:${VIEWER_IDS.v1}` }]);
    }
    freshApps();
    const pubreq = { id: 'pubreq_01JREVIEWGATES0000000000', status: 'pending', manifest: MANIFEST };
    publishRequests.push(pubreq);
    const app = { id: pubreq.id, appId: 'appblk-review-gates', blockId: 'review-gates' };
    const review = (uid: number | null, a = app) =>
      mint({ app: a, uid, scopes: contract.defaultScopes, dev: true, reviewRunForReal: true });

    h.authorEnabled = false;
    const notAuthor = await call({
      token: await review(VIEWER_IDS.v1),
      method: 'GET',
      path: '/prefs/k',
    });
    expect(notAuthor.body).toMatchObject({
      code: 'not_eligible',
      details: { reason: 'author_required' },
    });
    h.authorEnabled = true;
    const ok = await call({ token: await review(VIEWER_IDS.v1), method: 'GET', path: '/prefs/k' });
    expect(ok.status).toBe(404);

    const anon = await call({ token: await review(null), method: 'GET', path: '/prefs/k' });
    expect(anon.body).toMatchObject({ code: 'sign_in_required' });

    const missing = { ...app, id: 'pubreq_01JREVIEWMISSING000000000' };
    const gone = await call({
      token: await review(VIEWER_IDS.v1, missing),
      method: 'GET',
      path: '/prefs/k',
    });
    expect(gone.body).toMatchObject({
      code: 'not_eligible',
      details: { reason: 'review_inactive' },
    });
  });

  it('the preflight from an ALLOWLISTED origin allows PUT and DELETE too', async () => {
    const { _internalsForTests } = await import('~/server/middleware/block-scope.middleware');
    _internalsForTests.resetOriginCache();
    dbMock.dbRead.oauthClient.findMany.mockResolvedValue([
      { allowedOrigins: ['https://contract-app.example'] },
    ]);
    const r = await call({
      token: null,
      method: 'OPTIONS',
      path: '/prefs/k',
      origin: 'https://contract-app.example',
    });
    expect(r.status).toBe(204);
    expect(r.headers['access-control-allow-origin']).toBe('https://contract-app.example');
    expect(r.headers['access-control-allow-methods']).toBe('GET, POST, PUT, DELETE, OPTIONS');
    _internalsForTests.resetOriginCache();
  });

  it('moderators keep their pattern-list exemption: the scanner is told who is writing', async () => {
    const { scanSharedData, scanCounterKey } = await import(
      '~/server/services/apps/shared-data-moderation'
    );
    const { A } = freshApps();
    h.users.set(VIEWER_IDS.v3, { ...user('v3', true), isModerator: true });
    const mod = await mint({ app: A, uid: VIEWER_IDS.v3, scopes: contract.defaultScopes });
    const plain = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    vi.mocked(scanSharedData).mockClear();
    vi.mocked(scanCounterKey).mockClear();
    expect(
      (await call({ token: mod, method: 'PUT', path: '/posts/m', body: { data: {} } })).status
    ).toBe(200);
    expect(vi.mocked(scanSharedData).mock.calls.at(-1)?.[1]).toEqual({ isModerator: true });
    expect(vi.mocked(scanCounterKey).mock.calls.at(-1)?.[1]).toEqual({ isModerator: true });
    expect(
      (await call({ token: plain, method: 'PUT', path: '/posts/p', body: { data: {} } })).status
    ).toBe(200);
    expect(vi.mocked(scanSharedData).mock.calls.at(-1)?.[1]).toEqual({ isModerator: false });
  });

  describe('a moderator viewing as the writer', () => {
    const IMP = { impersonatedBy: 5, impExp: Date.now() + 30 * 60_000, impId: 'imp-1' };

    it.each([
      [
        'a staff act-as token',
        { ...IMP, staffActAs: true as const },
        ['apps:storage', 'apps:storage:write'],
      ],
      ['a read-only impersonated token', IMP, ['apps:storage']],
    ])(
      '%s cannot write a shared collection, even text the scan would flag',
      async (_n, impersonation, scopes) => {
        const { scanSharedData } = await import('~/server/services/apps/shared-data-moderation');
        const { A } = freshApps();
        // A staff account that is itself a moderator: no exemption reaches the session acting as it.
        h.users.set(VIEWER_IDS.v3, { ...user('v3', true), isModerator: true });
        const token = await mint({ app: A, uid: VIEWER_IDS.v3, scopes, impersonation });
        vi.mocked(scanSharedData).mockClear();
        const r = await call({
          token,
          method: 'PUT',
          path: '/posts/imp',
          body: { data: { text: 'FLAGGED_BY_SCAN' } },
        });
        expect(r.status).toBe(403);
        expect(vi.mocked(scanSharedData)).not.toHaveBeenCalled();
        const plain = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
        expect((await call({ token: plain, method: 'GET', path: '/posts/imp' })).status).toBe(404);
      }
    );

    it('the staff act-as refusal is the document store’s own, after the token is accepted', async () => {
      envMock.set({ STAFF_ACT_AS_MODERATORS: [5], STAFF_ACT_AS_ACCOUNTS: [VIEWER_IDS.v3] });
      const { A } = freshApps();
      const token = await mint({
        app: A,
        uid: VIEWER_IDS.v3,
        scopes: ['apps:storage', 'apps:storage:write'],
        impersonation: { ...IMP, staffActAs: true },
      });
      const r = await call({ token, method: 'PUT', path: '/posts/imp', body: { data: {} } });
      expect(r.body).toMatchObject({ code: 'not_eligible', details: { reason: 'impersonated' } });
      // Its own private data it may write.
      expect(
        (await call({ token, method: 'PUT', path: '/prefs/imp', body: { data: {} } })).status
      ).toBe(200);
    });
  });

  it.each([
    ['a raw database error', () => new Error('connection refused')],
    ['storage_disabled', () => new DocStoreError('storage_disabled', 'disabled')],
    [
      'a database the store could not reach (service_unavailable)',
      () => new DocStoreError('service_unavailable', 'unavailable', { retryAfter: 1 }),
    ],
    [
      'lock contention',
      () => new DocStoreError('rate_limited', 'busy', { reason: 'contention', retryAfter: 1 }),
    ],
  ])(
    '%s on a shared write is our fault: refunded, never charged as a rejection',
    async (_n, make) => {
      const { A } = freshApps();
      const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
      h.store = { ...liveStore, put: async () => Promise.reject(make()) } as DocStore;
      for (let i = 0; i < 12; i++) {
        const r = await call({ token: v1, method: 'PUT', path: '/posts/x', body: { data: {} } });
        expect(r.status).toBeGreaterThanOrEqual(429);
      }
      h.store = liveStore;
      // 12 failures exceed the 10-token rejection bucket: had they been charged, this refuses.
      const after = await call({ token: v1, method: 'PUT', path: '/posts/x', body: { data: {} } });
      expect(after.status).toBe(200);
    }
  );

  it('every middleware refusal maps to a storage code whose status is the one the middleware sends', () => {
    const STATUS_SENT: Record<BlockScopeRefusalKind, number> = {
      invalid_token: 401,
      instance_revoked: 403,
      permission_state_unavailable: 503,
      consent_revoked: 403,
      app_not_approved: 403,
      approval_unavailable: 503,
      insufficient_scope: 403,
      context_binding: 403,
      delegate_refused: 403,
    };
    for (const [kind, status] of Object.entries(STATUS_SENT) as [BlockScopeRefusalKind, number][]) {
      const body = storageRefusalBody({ kind, status, error: `e-${kind}` }, {
        method: 'GET',
        query: {},
      } as unknown as NextApiRequest);
      expect(STORAGE_ERROR_STATUS[body.code], kind).toBe(status);
      expect(body.message, kind).toBe(`e-${kind}`);
      expect(body.error, kind).toBe(`e-${kind}`);
    }
  });

  it('a bad token on this route answers in the storage envelope', async () => {
    const r = await call({ token: 'aaa.bbb.ccc', method: 'GET', path: '/prefs/k' });
    // Not a JWT the middleware recognises → handed to the handler with no claims.
    expect(r.body).toMatchObject({ code: 'unauthenticated' });
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'x' })).toString(
      'base64url'
    );
    const forged = `${header}.${Buffer.from('{}').toString('base64url')}.c2ln`;
    const bad = await call({ token: forged, method: 'GET', path: '/prefs/k' });
    expect(bad.status).toBe(401);
    expect(bad.body).toEqual({
      code: 'unauthenticated',
      message: 'invalid block token',
      error: 'invalid block token',
    });
  });
});

describe('round 1: approved manifests, dot keys, CORS default, failures, deletes', () => {
  const BUDGETED = {
    scopes: contract.defaultScopes,
    storage: {
      collections: {
        prefs: { visibility: 'private' },
        posts: { visibility: 'shared', write: 'own' },
        budgeted: { visibility: 'shared', write: 'own', dailyWritesPerAuthor: 50 },
      },
    },
  };

  it('an approved manifest using a deferred field keeps every collection declared; only that one is refused, by the store', async () => {
    const { A } = freshApps('approved', BUDGETED);
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    expect(
      (await call({ token: t, method: 'PUT', path: '/prefs/k', body: { data: {} } })).status
    ).toBe(200);
    expect(
      (await call({ token: t, method: 'PUT', path: '/posts/k', body: { data: {} } })).status
    ).toBe(200);
    for (const [method, path] of [
      ['PUT', '/budgeted/k'],
      ['GET', '/budgeted/k'],
      ['GET', '/budgeted'],
    ] as const) {
      const r = await call({
        token: t,
        method,
        path,
        body: method === 'PUT' ? { data: {} } : undefined,
      });
      expect(r.status, `${method} ${path}`).toBe(400);
      expect(r.body).toMatchObject({
        code: 'invalid_request',
        message: 'dailyWritesPerAuthor is not supported yet',
        details: { collection: 'budgeted' },
      });
    }
    const info = (await call({ token: t, method: 'GET', path: '' })).body as {
      collections: Record<string, unknown>;
    };
    expect(Object.keys(info.collections).sort()).toEqual(['budgeted', 'posts', 'prefs']);
  });

  it('a manifest whose storage does not parse at all is a retryable 503, logged once per app, never "not declared"', async () => {
    const { A } = freshApps('approved', {
      scopes: contract.defaultScopes,
      storage: { collections: { prefs: { visibility: 'nope' } } },
    });
    const { ensureRegisterAppBlockRuntimeMetrics } = await import(
      '~/server/metrics/app-block-runtime.metrics'
    );
    const counter = ensureRegisterAppBlockRuntimeMetrics().storageManifestUnparseableTotal;
    const before = (await counter.get()).values[0]?.value ?? 0;
    loggingMock.logToAxiom.mockClear();
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    for (let i = 0; i < 3; i++) {
      const r = await call({ token: t, method: 'GET', path: '/prefs/k' });
      expect(r.status).toBe(503);
      expect(r.body).toMatchObject({ code: 'service_unavailable', details: { retryAfter: 30 } });
      expect(r.headers['retry-after']).toBe('30');
    }
    expect((await counter.get()).values[0]?.value).toBe(before + 3);
    const logged = loggingMock.logToAxiom.mock.calls.filter(
      (c: unknown[]) =>
        (c[0] as { name?: string }).name === 'app-blocks-doc-store-manifest-unparseable'
    );
    expect(logged).toHaveLength(1);
  });

  it('a failed database read in the resolver is a retryable 503 with Retry-After', async () => {
    const { A } = freshApps();
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const real = dbMock.dbRead.appBlock.findUnique.getMockImplementation();
    dbMock.dbRead.appBlock.findUnique.mockImplementation(
      async (args: { where: { id?: string } }) => {
        if (args.where.id) throw new Error('replica unreachable');
        return real?.(args);
      }
    );
    const r = await call({ token: t, method: 'GET', path: '/prefs/k' });
    expect(r.status).toBe(503);
    expect(r.body).toMatchObject({ code: 'service_unavailable' });
    expect(r.headers['retry-after']).toBe('1');
  });

  it('dot-only keys: why they cannot be addressed, and that the store refuses them', async () => {
    // A URL client resolves dot segments before sending: this DELETE of a mark on key `..`
    // arrives as a DELETE of key `vote` in collection `marks`.
    expect(new URL('https://h.example/api/v1/blocks/storage/posts/../marks/vote').pathname).toBe(
      '/api/v1/blocks/storage/marks/vote'
    );
    expect(matchStorageRoute('DELETE', ['marks', 'vote'])).toEqual({
      route: { op: 'delete', collection: 'marks', key: 'vote' },
    });
    const app = { appId: 'ab_DOTKEYS', ns: 'prod', viewerUid: VIEWER_IDS.v1 };
    const prefs = {
      name: 'prefs',
      config: parseManifestStorage(MANIFEST).collections.get('prefs')!,
    };
    for (const key of ['.', '..', '...', '.'.repeat(128)]) {
      await expect(liveStore.put(app, prefs, key, {})).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
    // Dots inside a key are fine.
    expect((await liveStore.put(app, prefs, 'a..b', {})).key).toBe('a..b');
  });

  it('a route that does not opt into extraCorsMethods keeps GET, POST, OPTIONS on its preflight', async () => {
    const { withBlockScope } = await import('~/server/middleware/block-scope.middleware');
    const plain = withBlockScope(async () => undefined, {
      endpoint: 'storage_read',
      requiredScope: 'apps:storage',
      allowOpaqueOrigin: true,
    });
    const headers: Record<string, unknown> = {};
    let status = 0;
    const res = {
      setHeader: (k: string, v: unknown) => {
        headers[k.toLowerCase()] = v;
      },
      status: (c: number) => {
        status = c;
        return { end: () => undefined };
      },
    };
    await plain(
      { method: 'OPTIONS', headers: { origin: 'null' }, query: {} } as unknown as NextApiRequest,
      res as unknown as NextApiResponse
    );
    expect(status).toBe(204);
    expect(headers['access-control-allow-methods']).toBe('GET, POST, OPTIONS');
  });

  it('a malformed or oversized body is answered in the envelope, with the CORS headers set', async () => {
    const { A } = freshApps();
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const bad = await call({
      token: t,
      method: 'PUT',
      path: '/prefs/k',
      rawBody: '{not json',
      origin: 'null',
    });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({
      code: 'invalid_request',
      message: 'request body is not valid JSON',
    });
    expect(bad.headers['access-control-allow-origin']).toBe('null');
    const big = await call({
      token: t,
      method: 'PUT',
      path: '/prefs/k',
      rawBody: 'x'.repeat(STORAGE_BODY_LIMIT_BYTES + 1),
      origin: 'null',
    });
    expect(big.status).toBe(413);
    expect(big.body).toMatchObject({
      code: 'too_large',
      details: { limit: STORAGE_BODY_LIMIT_BYTES },
    });
    expect(big.headers['access-control-allow-origin']).toBe('null');
    const declared = await call({
      token: t,
      method: 'PUT',
      path: '/prefs/k',
      rawBody: '{}',
      contentLength: STORAGE_BODY_LIMIT_BYTES + 1,
    });
    expect(declared.status).toBe(413);
  });

  it('a viewer can always delete their own shared documents with apps:storage alone; creating and updating still need publish and trust', async () => {
    const { A } = freshApps();
    const full = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    for (const k of ['a', 'b', 'c']) {
      expect(
        (await call({ token: full, method: 'PUT', path: `/posts/${k}`, body: { data: {} } })).status
      ).toBe(200);
    }
    // Publish never granted on this token.
    const baseOnly = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: ['apps:storage'] });
    expect((await call({ token: baseOnly, method: 'DELETE', path: '/posts/a' })).body).toEqual({
      deleted: true,
    });
    expect(
      (await call({ token: baseOnly, method: 'PUT', path: '/posts/a', body: { data: {} } })).body
    ).toMatchObject({
      code: 'consent_required',
    });
    // Publish revoked while the token still carries it.
    kv.set(`${REDIS_KEYS.BLOCKS.CONSENT_REVOKED_SCOPES}:${VIEWER_IDS.v1}:${A.id}`, {
      value: JSON.stringify(['apps:storage:publish']),
      ttl: -1,
    });
    expect((await call({ token: full, method: 'DELETE', path: '/posts/b' })).body).toEqual({
      deleted: true,
    });
    expect(
      (await call({ token: full, method: 'PUT', path: '/posts/b', body: { data: {} } })).body
    ).toMatchObject({
      code: 'consent_required',
    });
    kv.clear();
    // Muted (fails the trust gate).
    h.users.set(VIEWER_IDS.v1, { ...user('v1', true), muted: true });
    expect((await call({ token: full, method: 'DELETE', path: '/posts/c' })).body).toEqual({
      deleted: true,
    });
    expect(
      (await call({ token: full, method: 'PUT', path: '/posts/c', body: { data: {} } })).body
    ).toMatchObject({
      code: 'not_eligible',
    });
    // Still only one's own: another viewer's document is not deletable.
    const v2 = await mint({ app: A, uid: VIEWER_IDS.v2, scopes: contract.defaultScopes });
    expect(
      (await call({ token: v2, method: 'PUT', path: '/posts/theirs', body: { data: {} } })).status
    ).toBe(200);
    expect(
      (await call({ token: baseOnly, method: 'DELETE', path: '/posts/theirs' })).body
    ).toMatchObject({
      code: 'not_author',
    });
  });

  it('a request body aborted mid-stream is refused quietly: no fault log, nothing written to the dead socket', async () => {
    const { A } = freshApps();
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    // The client disconnects while the route is reading: the first pull gets part of the
    // body, the next one finds the connection reset.
    let pulls = 0;
    const stream = new Readable({
      read() {
        pulls += 1;
        if (pulls === 1) this.push(Buffer.from('{"data":{"partial":'));
        else this.destroy(Object.assign(new Error('aborted'), { code: 'ECONNRESET' }));
      },
    });
    loggingMock.logToAxiom.mockClear();
    const r = await call({ token: t, method: 'PUT', path: '/prefs/k', stream });
    expect(pulls).toBeGreaterThanOrEqual(2);
    // Nothing written: no status set and no body.
    expect(r.status).toBe(0);
    expect(r.body).toBeUndefined();
    const faults = loggingMock.logToAxiom.mock.calls.filter(
      (c: unknown[]) => (c[0] as { name?: string }).name === 'app-blocks-doc-store-route-fault'
    );
    expect(faults).toEqual([]);
    // Nothing reached the store.
    expect(await harness.raw(`SELECT 1 FROM appdata.doc WHERE app_id = $1`, [A.id])).toEqual([]);
  });

  it('a collection using a deferred feature is refused at the route: no rate charge, no write budget, no moderation scan', async () => {
    const { scanSharedData, scanCounterKey } = await import(
      '~/server/services/apps/shared-data-moderation'
    );
    const { A } = freshApps('approved', {
      scopes: contract.defaultScopes,
      storage: {
        collections: {
          budgeted: {
            visibility: 'shared',
            write: 'own',
            counters: ['n'],
            dailyWritesPerAuthor: 50,
          },
        },
      },
    });
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    vi.mocked(scanSharedData).mockClear();
    vi.mocked(scanCounterKey).mockClear();
    const evalsBefore = lua.calls.length;
    const put = await call({
      token: t,
      method: 'PUT',
      path: '/budgeted/k',
      body: { data: { t: 'x' } },
    });
    const create = await call({
      token: t,
      method: 'POST',
      path: '/budgeted',
      body: { data: { t: 'x' } },
    });
    for (const r of [put, create]) {
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({
        code: 'invalid_request',
        details: { collection: 'budgeted' },
      });
    }
    expect([...kv.keys()].filter((k) => k.includes(':docs-'))).toEqual([]);
    expect(lua.calls.length).toBe(evalsBefore);
    expect(vi.mocked(scanSharedData)).not.toHaveBeenCalled();
    expect(vi.mocked(scanCounterKey)).not.toHaveBeenCalled();
  });
});

describe('the App Store card follows the author deleting a shared document', () => {
  beforeEach(() => {
    cardSync.calls = [];
    cardSync.fail = false;
  });
  const put = (token: string, path: string) =>
    call({ token, method: 'PUT', path, body: { data: { title: path } } });
  const del = (token: string, path: string) => call({ token, method: 'DELETE', path });

  it("withdraws the author's card for that key in that app", async () => {
    const { A } = freshApps();
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    expect((await put(t, '/posts/card-1')).status).toBe(200);
    const out = await del(t, '/posts/card-1');
    expect(out).toMatchObject({ status: 200, body: { deleted: true } });
    expect(cardSync.calls).toEqual([
      { appBlockId: A.id, itemKey: 'card-1', change: 'withdrawn', authorUserId: VIEWER_IDS.v1 },
    ]);
  });

  it("another app's delete of the same key names only that app's card", async () => {
    const { A, B } = freshApps();
    const ta = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const tb = await mint({ app: B, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    expect((await put(ta, '/posts/card-2')).status).toBe(200);
    expect((await put(tb, '/posts/card-2')).status).toBe(200);
    expect((await del(tb, '/posts/card-2')).body).toEqual({ deleted: true });
    expect(cardSync.calls).toEqual([
      { appBlockId: B.id, itemKey: 'card-2', change: 'withdrawn', authorUserId: VIEWER_IDS.v1 },
    ]);
  });

  it('a private document, a dev-namespace document and a delete that removed nothing leave cards alone', async () => {
    const { A } = freshApps();
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    expect((await put(t, '/prefs/card-3')).status).toBe(200);
    expect((await del(t, '/prefs/card-3')).body).toEqual({ deleted: true });
    const dev = await mintDevReal(A, VIEWER_IDS.v1, contract.defaultScopes);
    expect((await put(dev, '/posts/card-4')).status).toBe(200);
    expect((await del(dev, '/posts/card-4')).body).toEqual({ deleted: true });
    expect((await del(t, '/posts/never-written')).body).toEqual({ deleted: false });
    expect(cardSync.calls).toEqual([]);
    // Positive control: the same token's shared prod delete does sync.
    expect((await put(t, '/posts/card-5')).status).toBe(200);
    expect((await del(t, '/posts/card-5')).body).toEqual({ deleted: true });
    expect(cardSync.calls).toHaveLength(1);
  });

  it('a failing card sync never fails the delete', async () => {
    const { A } = freshApps();
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    expect((await put(t, '/posts/card-6')).status).toBe(200);
    cardSync.fail = true;
    expect(await del(t, '/posts/card-6')).toMatchObject({ status: 200, body: { deleted: true } });
    expect(cardSync.calls).toHaveLength(1);
    expect((await call({ token: t, method: 'GET', path: '/posts/card-6' })).status).toBe(404);
  });
});

describe('a key a moderator deleted stays closed until a moderator releases it', () => {
  const MODERATOR = 9_731;
  const put = (token: string, path: string) =>
    call({ token, method: 'PUT', path, body: { data: { title: path } } });

  it('the author gets 409 moderator_removed and anyone else 404; release reopens it', async () => {
    const { A, B } = freshApps();
    const mod = createDocStoreModeration({ db: harness.db });
    const author = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const other = await mint({ app: A, uid: VIEWER_IDS.v2, scopes: contract.defaultScopes });
    expect((await put(author, '/posts/closed-1')).status).toBe(200);
    await mod.delete(A.id, PUBLISHED_NS, 'posts', 'closed-1', MODERATOR);

    expect(await put(author, '/posts/closed-1')).toMatchObject({
      status: 409,
      body: { code: 'moderator_removed' },
    });
    expect(await put(other, '/posts/closed-1')).toMatchObject({
      status: 404,
      body: { code: 'not_found' },
    });
    // The same key in another app is its own key.
    const inB = await mint({ app: B, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    expect((await put(inB, '/posts/closed-1')).status).toBe(200);

    await mod.release(A.id, PUBLISHED_NS, 'posts', 'closed-1');
    expect((await put(author, '/posts/closed-1')).status).toBe(200);
  });
});

// INVARIANT GUARD (green before the store's writes answered a seq, and must stay green): the store
// now answers each write's `seq` and `recordId` and each delete's tombstone `seq` (`WrittenDocRecord`,
// `DocDeleteResult`), for the app-data service's internal route. The public route answers none of
// them: every write's body is exactly the fields it always had.
describe('the public write answers carry no store seq or record id', () => {
  afterEach(() => {
    h.unchangedWritesApps = new Set();
  });
  // A presented document, levels off: exactly these top-level fields (no `counters`, `marks` or
  // `viewer`: section (a)).
  const DOC_FIELDS = ['author', 'createdAt', 'data', 'key', 'updatedAt', 'version'];
  const expectPublicDoc = (r: Reply, status: number) => {
    expect(r.status).toBe(status);
    expect(Object.keys(r.body as object).sort()).toEqual(DOC_FIELDS);
    expect(JSON.stringify(r.body)).not.toMatch(/"(seq|recordId|record_id)"/);
  };

  it('create, put (private and shared), an unchanged put, and delete', async () => {
    const { A } = freshApps();
    h.unchangedWritesApps = new Set([A.id]);
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    expectPublicDoc(
      await call({ token: t, method: 'POST', path: '/prefs', body: { data: { n: 1 } } }),
      201
    );
    expectPublicDoc(
      await call({ token: t, method: 'POST', path: '/notes', body: { data: { t: 'one' } } }),
      201
    );
    expectPublicDoc(
      await call({ token: t, method: 'PUT', path: '/prefs/p7', body: { data: { n: 2 } } }),
      200
    );
    const put = { token: t, method: 'PUT', path: '/notes/n7', body: { data: { t: 'two' } } };
    expectPublicDoc(await call(put), 200);
    const before = await harness.raw(
      `SELECT u.last_seq FROM appdata.usage_app u WHERE u.app_id = $1 AND u.ns = 'prod'`,
      [A.id]
    );
    // The same body again, the unchanged-writes flag on: answered by `putIfUnchanged`, which
    // writes nothing (the head stays), and presented the same way.
    expectPublicDoc(await call(put), 200);
    expect(
      await harness.raw(
        `SELECT u.last_seq FROM appdata.usage_app u WHERE u.app_id = $1 AND u.ns = 'prod'`,
        [A.id]
      )
    ).toEqual(before);
    for (const path of ['/prefs/p7', '/notes/n7']) {
      const del = await call({ token: t, method: 'DELETE', path });
      expect({ status: del.status, body: del.body }).toEqual({
        status: 200,
        body: { deleted: true },
      });
    }
    expect((await call({ token: t, method: 'DELETE', path: '/notes/n7' })).body).toEqual({
      deleted: false,
    });
  });
});

describe('ownedModelVersions: a manifest-declared ownership rule on document data', () => {
  const POINTER = '/workflow/modelVersionId';
  // Model version id → owner. Distinct from every viewer id, and from each other.
  const V1_OWN = 4401;
  const V1_OWN_2 = 4402;
  const V2_OWN = 4403;
  const V1_DELETED_MODEL = 4404;
  const ruled = {
    visibility: 'shared',
    write: 'own',
    marks: ['vote'],
    counters: ['views'],
    ownedModelVersions: [POINTER],
  };
  const MANIFEST_OWNED = {
    scopes: contract.defaultScopes,
    storage: {
      collections: {
        picks: ruled,
        plain: { visibility: 'shared', write: 'own' },
      },
    },
  };
  const pick = (id: unknown) => ({ data: { title: 'mine', workflow: { modelVersionId: id } } });

  let lookups: number[][];
  beforeEach(() => {
    lookups = [];
    const rows = [
      { id: V1_OWN, owner: VIEWER_IDS.v1, deletedAt: null },
      { id: V1_OWN_2, owner: VIEWER_IDS.v1, deletedAt: null },
      { id: V2_OWN, owner: VIEWER_IDS.v2, deletedAt: null },
      { id: V1_DELETED_MODEL, owner: VIEWER_IDS.v1, deletedAt: new Date('2030-01-01Z') },
    ];
    dbMock.dbRead.modelVersion.findMany.mockImplementation((async ({
      where,
    }: {
      where: { id: { in: number[] } };
    }) => {
      lookups.push(where.id.in);
      return rows
        .filter((r) => where.id.in.includes(r.id))
        .map((r) => ({
          id: r.id,
          status: 'Published',
          model: { userId: r.owner, status: 'Published', deletedAt: r.deletedAt },
        }));
    }) as never);
  });

  async function setup() {
    const { scanSharedData } = await import('~/server/services/apps/shared-data-moderation');
    const { A } = freshApps('approved', MANIFEST_OWNED);
    const tokenOf = (uid: number) => mint({ app: A, uid, scopes: contract.defaultScopes });
    const scans = vi.mocked(scanSharedData);
    /** What a request spent: moderation scans, write-budget evals, rate-limit counters. */
    const spend = async <T>(fn: () => Promise<T>) => {
      scans.mockClear();
      const evals = lua.calls.length;
      const counters = [...kv.keys()].filter((k) => k.includes(':docs-')).length;
      const result = await fn();
      return {
        result,
        spent: {
          scans: scans.mock.calls.length,
          budgetEvals: lua.calls.length - evals,
          rateCounters: [...kv.keys()].filter((k) => k.includes(':docs-')).length - counters,
        },
      };
    };
    return { A, tokenOf, spend };
  }

  const NOTHING_SPENT = { scans: 0, budgetEvals: 0, rateCounters: 0 };
  const refusedBody = {
    code: 'resource_not_owned',
    message: 'the model version at this field is not one the author owns',
    error: 'the model version at this field is not one the author owns',
    details: { pointer: POINTER },
  };

  it("create: another user's version is refused 403 before moderation or any budget; the author's own lands", async () => {
    const { A, tokenOf, spend } = await setup();
    const v1 = await tokenOf(VIEWER_IDS.v1);

    for (const [method, path] of [
      ['POST', '/picks'],
      ['PUT', '/picks/new-key'],
    ] as const) {
      const { result, spent } = await spend(() =>
        call({ token: v1, method, path, body: pick(V2_OWN) })
      );
      expect(result.status, `${method} ${path}`).toBe(403);
      expect(result.body).toEqual(refusedBody);
      expect(spent, `${method} ${path}`).toEqual(NOTHING_SPENT);
    }
    expect(await harness.raw(`SELECT 1 FROM appdata.doc WHERE app_id = $1`, [A.id])).toEqual([]);

    // Positive control: the same instruments see an accepted shared write spend.
    const { result, spent } = await spend(() =>
      call({ token: v1, method: 'POST', path: '/picks', body: pick(V1_OWN) })
    );
    expect(result.status).toBe(201);
    expect(spent.scans).toBe(1);
    expect(spent.budgetEvals).toBeGreaterThan(0);
    expect(lookups).toContainEqual([V1_OWN]);
  });

  it("update: swapping someone else's version into the author's own document is refused, and the document is unchanged", async () => {
    const { tokenOf, spend } = await setup();
    const v1 = await tokenOf(VIEWER_IDS.v1);
    const created = await call({ token: v1, method: 'PUT', path: '/picks/k', body: pick(V1_OWN) });
    expect(created.status).toBe(200);

    const { result, spent } = await spend(() =>
      call({ token: v1, method: 'PUT', path: '/picks/k', body: { ...pick(V2_OWN), ifVersion: 1 } })
    );
    expect(result.status).toBe(403);
    expect(result.body).toEqual(refusedBody);
    expect(spent).toEqual(NOTHING_SPENT);
    const after = await call({ token: v1, method: 'GET', path: '/picks/k' });
    expect(after.body).toMatchObject({ version: 1, data: pick(V1_OWN).data });

    const swapOwn = await call({
      token: v1,
      method: 'PUT',
      path: '/picks/k',
      body: pick(V1_OWN_2),
    });
    expect(swapOwn.status).toBe(200);
    expect(swapOwn.body).toMatchObject({ version: 2, data: pick(V1_OWN_2).data });
  });

  it('an ownership lookup that fails is a retryable 503 with Retry-After: nothing written, nothing spent', async () => {
    const { A, tokenOf, spend } = await setup();
    const v1 = await tokenOf(VIEWER_IDS.v1);
    dbMock.dbRead.modelVersion.findMany.mockRejectedValueOnce(new Error('replica unreachable'));
    const { result, spent } = await spend(() =>
      call({ token: v1, method: 'POST', path: '/picks', body: pick(V1_OWN) })
    );
    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({
      code: 'service_unavailable',
      details: { retryAfter: 1 },
    });
    expect(result.headers['retry-after']).toBe('1');
    expect(spent).toEqual(NOTHING_SPENT);
    expect(await harness.raw(`SELECT 1 FROM appdata.doc WHERE app_id = $1`, [A.id])).toEqual([]);
    // Control: the same write lands once the lookup answers.
    const ok = await call({ token: v1, method: 'POST', path: '/picks', body: pick(V1_OWN) });
    expect(ok.status).toBe(201);
  });

  it('a missing version, a deleted model and a value that is not an id are refused exactly like a stranger', async () => {
    const { tokenOf } = await setup();
    const v1 = await tokenOf(VIEWER_IDS.v1);
    const stranger = await call({ token: v1, method: 'POST', path: '/picks', body: pick(V2_OWN) });
    expect(stranger.status).toBe(403);
    lookups = [];
    for (const id of [
      987_654,
      V1_DELETED_MODEL,
      String(V1_OWN),
      V1_OWN + 0.5,
      -V1_OWN,
      0,
      2_147_483_648,
      null,
      true,
      [V1_OWN],
      { id: V1_OWN },
    ]) {
      const r = await call({ token: v1, method: 'POST', path: '/picks', body: pick(id) });
      expect({ status: r.status, body: r.body }, JSON.stringify(id)).toEqual({
        status: stranger.status,
        body: stranger.body,
      });
    }
    // Only well-formed ids reach the database; every malformed value was refused before it.
    expect(lookups).toEqual([[987_654], [V1_DELETED_MODEL]]);
  });

  it('a document without the declared field is accepted, without a lookup', async () => {
    const { tokenOf } = await setup();
    const v1 = await tokenOf(VIEWER_IDS.v1);
    const r = await call({
      token: v1,
      method: 'POST',
      path: '/picks',
      body: { data: { title: 'no workflow yet' } },
    });
    expect(r.status).toBe(201);
    expect(lookups).toEqual([]);
  });

  it('refuses before the trust gate: an untrusted viewer gets resource_not_owned, not not_eligible', async () => {
    const { tokenOf } = await setup();
    const newbie = await tokenOf(VIEWER_IDS.newbie);
    const refused = await call({
      token: newbie,
      method: 'POST',
      path: '/picks',
      body: pick(V2_OWN),
    });
    expect(refused.status).toBe(403);
    expect(refused.body).toEqual(refusedBody);
    // Control: without a declared field the same viewer reaches the trust gate.
    const gated = await call({ token: newbie, method: 'POST', path: '/picks', body: { data: {} } });
    expect(gated.status).toBe(403);
    expect(gated.body).toMatchObject({ code: 'not_eligible' });
  });

  it('a moderator writing is not exempt', async () => {
    const { tokenOf } = await setup();
    h.users.set(VIEWER_IDS.v3, { ...user('v3', true), isModerator: true });
    const mod = await tokenOf(VIEWER_IDS.v3);
    const r = await call({ token: mod, method: 'POST', path: '/picks', body: pick(V1_OWN) });
    expect(r.status).toBe(403);
    expect(r.body).toEqual(refusedBody);
  });

  it("[invariant guard] a collection that does not declare the rule stores another user's version unchecked", async () => {
    const { tokenOf } = await setup();
    const v1 = await tokenOf(VIEWER_IDS.v1);
    const r = await call({ token: v1, method: 'POST', path: '/plain', body: pick(V2_OWN) });
    expect(r.status).toBe(201);
    expect(lookups).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Shared-data moderation follows the per-app shadow/enforce flags
// ---------------------------------------------------------------------------

describe('shared-data moderation follows the per-app shadow / enforce flags', () => {
  const HITS_TABLE = 'appBlocksSharedDataHits';
  const SCANS_TABLE = 'appBlocksSharedDataScans';
  const BLOCK_ALERTS = [
    'app-blocks-shared-storage-legal-block',
    'app-blocks-shared-storage-content-block',
  ];
  const rowsOf = (table: string) =>
    h.ch.inserts.filter((i) => i.table === table).flatMap((i) => i.values) as Record<
      string,
      unknown
    >[];
  const eventNames = () =>
    loggingMock.logToAxiom.mock.calls.map((c) => String((c[0] as { name?: string }).name));
  const flushImmediates = async () => {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  const scanner = async () => {
    const m = await import('~/server/services/apps/shared-data-moderation');
    return { data: vi.mocked(m.scanSharedData), key: vi.mocked(m.scanCounterKey) };
  };

  async function setup(mode: 'off' | 'shadow' | 'enforce') {
    h.moderationMode = mode;
    h.ch.capture = true;
    const { A } = freshApps();
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    loggingMock.logToAxiom.mockClear();
    h.isFlipt.mockClear();
    const s = await scanner();
    s.data.mockClear();
    s.key.mockClear();
    return { A, v1, ...s };
  }

  describe('SHADOW', () => {
    it('🔴 REGRESSION: a hit on a shared PUT does not refuse the write; it is recorded as shadow, unblocked, with no alert', async () => {
      const { A, v1 } = await setup('shadow');
      const r = await call({
        token: v1,
        method: 'PUT',
        path: '/posts/p1',
        body: { data: { t: 'contract-blocked-term' } },
      });
      expect(r.status).toBe(200);
      const stored = await call({ token: v1, method: 'GET', path: '/posts/p1' });
      expect(stored.status).toBe(200);
      expect(stored.body).toMatchObject({ data: { t: 'contract-blocked-term' } });

      await vi.waitFor(() => expect(rowsOf(HITS_TABLE).length).toBeGreaterThan(0));
      // The legacy surface's own row shape: shadow keeps the user text (the leaf, the matched term).
      expect(rowsOf(HITS_TABLE)).toEqual([
        expect.objectContaining({
          appBlockId: A.id,
          rowKey: 'p1',
          surface: 'update',
          mode: 'shadow',
          blocked: 0,
          category: 'audit_regex',
          matched: 'scanner-matched-text-zq81',
          leafText: 'contract-blocked-term',
        }),
      ]);
      // One denominator row per scan: the data blob, and the app-chosen key.
      await vi.waitFor(() => expect(rowsOf(SCANS_TABLE)).toHaveLength(2));
      expect(rowsOf(SCANS_TABLE)).toEqual([
        expect.objectContaining({ surface: 'update', mode: 'shadow', blocked: 0 }),
        expect.objectContaining({ surface: 'update', mode: 'shadow', blocked: 0 }),
      ]);
      await flushImmediates();
      for (const alert of BLOCK_ALERTS) expect(eventNames()).not.toContain(alert);
    });

    it('🔴 REGRESSION: a hit on a create and on an app-chosen key is recorded after the write, never refused', async () => {
      const { v1 } = await setup('shadow');
      const created = await call({
        token: v1,
        method: 'POST',
        path: '/posts',
        body: { data: { 'contract-blocked-term': 'in a key' } },
      });
      expect(created.status).toBe(201);
      const createdKey = (created.body as { key: string }).key;
      const keyed = await call({
        token: v1,
        method: 'PUT',
        path: '/notes/contract-blocked-term',
        body: { data: { t: 'clean' } },
      });
      expect(keyed.status).toBe(200);

      await vi.waitFor(() => expect(rowsOf(HITS_TABLE)).toHaveLength(2));
      expect(rowsOf(HITS_TABLE)).toEqual(
        expect.arrayContaining([
          // A create's row carries the key the store gave it, once it exists.
          expect.objectContaining({
            rowKey: createdKey,
            surface: 'append',
            mode: 'shadow',
            blocked: 0,
          }),
          expect.objectContaining({
            rowKey: 'contract-blocked-term',
            surface: 'update',
            mode: 'shadow',
            blocked: 0,
          }),
        ])
      );
      await flushImmediates();
      for (const alert of BLOCK_ALERTS) expect(eventNames()).not.toContain(alert);
    });

    it('🔴 REGRESSION: a scanner outage does not refuse the write (no 503); it is only logged', async () => {
      const { v1 } = await setup('shadow');
      const r = await call({
        token: v1,
        method: 'PUT',
        path: '/posts/p1',
        body: { data: { t: 'contract-scanner-down' } },
      });
      expect(r.status).toBe(200);
      await vi.waitFor(() =>
        expect(eventNames()).toContain('app-blocks-shared-data-moderation-shadow-failed')
      );
      expect(rowsOf(HITS_TABLE)).toEqual([]);
    });

    it('the write does not wait for the scan — a scanner that never settles cannot hold it', async () => {
      const { v1, data } = await setup('shadow');
      data.mockImplementationOnce(() => new Promise<SharedTextScan>(() => undefined));
      try {
        const r = await call({ token: v1, method: 'PUT', path: '/posts/p1', body: { data: {} } });
        expect(r.status).toBe(200);
      } finally {
        // Drops the never-settling scanner if it went unused, back to the mock's own verdicts.
        data.mockReset();
      }
    }, 5_000);

    it('a write that fails in the store schedules no scan', async () => {
      const { A, v1, data, key } = await setup('shadow');
      const v2 = await mint({ app: A, uid: VIEWER_IDS.v2, scopes: contract.defaultScopes });
      expect(
        (await call({ token: v1, method: 'PUT', path: '/posts/owned', body: { data: {} } })).status
      ).toBe(200);
      await flushImmediates();
      data.mockClear();
      key.mockClear();
      // v2 is not the author: the store refuses, so nothing landed and nothing is scanned.
      const refused = await call({
        token: v2,
        method: 'PUT',
        path: '/posts/owned',
        body: { data: { t: 'contract-blocked-term' } },
      });
      expect(refused.status).toBe(403);
      await flushImmediates();
      expect(data).not.toHaveBeenCalled();
      expect(key).not.toHaveBeenCalled();
    });

    it('a create or a keyed put that fails in the store schedules no scan', async () => {
      const { v1, data, key } = await setup('shadow');
      h.store = {
        ...liveStore,
        create: async () => {
          throw new Error('store create failed');
        },
        put: async () => {
          throw new Error('store put failed');
        },
      } as DocStore;
      const created = await call({
        token: v1,
        method: 'POST',
        path: '/posts',
        body: { data: { t: 'contract-blocked-term' } },
      });
      expect(created.status).toBe(500);
      const keyed = await call({
        token: v1,
        method: 'PUT',
        path: '/notes/contract-blocked-term',
        body: { data: { t: 'clean' } },
      });
      expect(keyed.status).toBe(500);
      await flushImmediates();
      expect(data).not.toHaveBeenCalled();
      expect(key).not.toHaveBeenCalled();
    });

    it('INVARIANT GUARD: moderators keep their pattern-list exemption in shadow too', async () => {
      const { A, data, key } = await setup('shadow');
      h.users.set(VIEWER_IDS.v3, { ...user('v3', true), isModerator: true });
      const mod = await mint({ app: A, uid: VIEWER_IDS.v3, scopes: contract.defaultScopes });
      expect(
        (await call({ token: mod, method: 'PUT', path: '/posts/m', body: { data: {} } })).status
      ).toBe(200);
      await vi.waitFor(() => expect(key).toHaveBeenCalled());
      expect(data.mock.calls.at(-1)?.[1]).toEqual({ isModerator: true });
      expect(key.mock.calls.at(-1)?.[1]).toEqual({ isModerator: true });
    });
  });

  describe('OFF', () => {
    it('nothing is scanned or recorded, and a would-be hit is stored', async () => {
      const { v1, data, key } = await setup('off');
      const put = await call({
        token: v1,
        method: 'PUT',
        path: '/posts/p1',
        body: { data: { t: 'contract-blocked-term' } },
      });
      expect(put.status).toBe(200);
      const keyed = await call({
        token: v1,
        method: 'PUT',
        path: '/notes/contract-blocked-term',
        body: { data: { t: 'clean' } },
      });
      expect(keyed.status).toBe(200);
      await flushImmediates();
      expect(data).not.toHaveBeenCalled();
      expect(key).not.toHaveBeenCalled();
      expect(h.ch.inserts).toEqual([]);
      expect(eventNames()).not.toContain('app-blocks-shared-data-moderation-scan');
    });
  });

  describe('ENFORCE (unchanged)', () => {
    it('INVARIANT GUARD: a hit is refused with 422 content_rejected and raises the block alert', async () => {
      const { v1 } = await setup('enforce');
      const r = await call({
        token: v1,
        method: 'PUT',
        path: '/posts/p1',
        body: { data: { t: 'contract-blocked-term' } },
      });
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'content_rejected' });
      expect(eventNames()).toContain('app-blocks-shared-storage-content-block');
      expect((await call({ token: v1, method: 'GET', path: '/posts/p1' })).status).toBe(404);
    });

    it('INVARIANT GUARD: a scanner outage is refused with 503 moderation_unavailable', async () => {
      const { v1 } = await setup('enforce');
      const r = await call({
        token: v1,
        method: 'PUT',
        path: '/posts/p1',
        body: { data: { t: 'contract-scanner-down' } },
      });
      expect(r.status).toBe(503);
      expect(r.body).toMatchObject({ code: 'moderation_unavailable' });
    });
  });

  it('the mode is resolved per APP: entity id = the app block id, no context', async () => {
    const { A, v1 } = await setup('shadow');
    await call({ token: v1, method: 'PUT', path: '/posts/p1', body: { data: {} } });
    expect(h.isFlipt).toHaveBeenCalledWith(SHADOW_FLAG, A.id, undefined);
    expect(h.isFlipt).toHaveBeenCalledWith(ENFORCE_FLAG, A.id, undefined);
  });
});

// ---------------------------------------------------------------------------
// Cross-app imports: `?from=<source blockId>` on a collection route
// ---------------------------------------------------------------------------

describe('cross-app imports: a consumer acts as the viewer in the source app', () => {
  const IMPORT_SCOPE = 'apps:storage:import';
  const PUBLISH_SCOPE = 'apps:storage:publish';
  const CONSUMER_SCOPES = ['apps:storage', IMPORT_SCOPE];

  // The per-source ledger is raw SQL on the primary (`storage-import-grant.service.ts`). It runs
  // for real, on its own in-process Postgres with the real hand-applied migration; only the two
  // tables its foreign keys name are stand-ins.
  let ledger: PGlite;
  beforeAll(async () => {
    ledger = new PGlite();
    await ledger.exec(`
      CREATE TABLE "User" ("id" integer PRIMARY KEY);
      CREATE TABLE "app_blocks" ("id" text PRIMARY KEY);
    `);
    await ledger.exec(readFileSync(GRANTS_MIGRATION, 'utf8'));
  });
  afterAll(async () => {
    await ledger?.close();
  });

  /** (viewer, source app id) pairs holding `apps:storage:publish` in the SOURCE app's own grant. */
  let publishGrants: Set<string>;
  beforeEach(async () => {
    await ledger.exec(`TRUNCATE "app_storage_import_grants"`);
    publishGrants = new Set();
    dbMock.dbWrite.$queryRaw.mockImplementation(
      async (strings: TemplateStringsArray, ...values: unknown[]) =>
        strings.join('?').includes('app_storage_import_grants')
          ? pgliteRaw(ledger).queryRaw(strings, ...values)
          : []
    );
    // The scope ledger (`getGrantedScopes`), for the source app's own publish consent.
    dbMock.dbWrite.appUserScopeGrant.findUnique.mockImplementation(
      async ({
        where,
      }: {
        where: { userId_appBlockId: { userId: number; appBlockId: string } };
      }) => {
        const { userId, appBlockId } = where.userId_appBlockId;
        return publishGrants.has(`${userId}|${appBlockId}`)
          ? { grantedScopes: ['apps:storage', PUBLISH_SCOPE], revokedAt: null, revokedScopes: [] }
          : null;
      }
    );
    // The approved apps a manifest's imports name (`resolveDeclaredImports`, the mint's read).
    dbMock.dbRead.appBlock.findMany.mockImplementation(
      async ({ where }: { where: { blockId?: { in: string[] }; status?: string } }) =>
        apps.filter(
          (a) =>
            (where.blockId?.in ?? []).includes(a.blockId) &&
            (where.status === undefined || a.status === where.status)
        )
    );
  });

  let seq = 0;
  /** A source app, a consumer importing from it, and an app that imports nothing. */
  function importApps(access: 'read' | 'readwrite' = 'readwrite') {
    seq += 1;
    const row = (label: string, manifest: unknown): AppRow => {
      const r = {
        id: `apb_imp${label}${seq}`,
        appId: `appblk-imp${label}${seq}`,
        blockId: `imp-${label}-${seq}`,
        status: 'approved',
        manifest,
      };
      apps.push(r);
      return r;
    };
    const S = row('src', {
      scopes: ['apps:storage', PUBLISH_SCOPE],
      storage: {
        collections: {
          notes: { visibility: 'private' },
          board: { visibility: 'shared', write: 'own' },
          secret: { visibility: 'private', exportable: false },
          extra: { visibility: 'private' },
        },
      },
    });
    const C = row('fork', consumerManifest(S, ['notes', 'board', 'secret'], access));
    const N = row('none', {
      scopes: CONSUMER_SCOPES,
      storage: { collections: { notes: { visibility: 'private' } } },
    });
    return { S, C, N };
  }
  /** The consumer's manifest at some version: its own `notes`, and one import from S (or none). */
  function consumerManifest(
    S: AppRow,
    collections: string[] | null,
    access: 'read' | 'readwrite' = 'readwrite'
  ) {
    return {
      scopes: collections ? CONSUMER_SCOPES : ['apps:storage'],
      storage: {
        // The consumer's own `notes` is a different collection from the source's.
        collections: { notes: { visibility: 'private' } },
        ...(collections ? { imports: [{ from: S.blockId, collections, access }] } : {}),
      },
    };
  }
  /** What the consent modal showed the viewer for S: the consumer's CURRENT import of S. */
  function shownImport(C: AppRow, S: AppRow) {
    const decl = parseManifestStorage(C.manifest).imports.get(S.blockId);
    if (!decl) throw new Error(`${C.blockId} does not import from ${S.blockId}`);
    return { collections: [...decl.collections], access: decl.access };
  }
  /** The prompted consent for S, through the real ledger write. */
  async function grant(
    uid: number,
    C: AppRow,
    S: AppRow,
    shown: { collections: string[]; access: 'read' | 'readwrite' } = shownImport(C, S)
  ) {
    await ledger.query(`INSERT INTO "User" VALUES ($1) ON CONFLICT DO NOTHING`, [uid]);
    await ledger.exec(
      `INSERT INTO "app_blocks" VALUES ('${C.id}'), ('${S.id}') ON CONFLICT DO NOTHING`
    );
    await recordStorageImportGrants({
      userId: uid,
      consumerAppBlockId: C.id,
      grants: [{ sourceAppBlockId: S.id, ...shown }],
    });
  }
  /** The viewer's own `apps:storage:publish` consent in the SOURCE app. */
  const grantPublishInSource = (uid: number, S: AppRow) => publishGrants.add(`${uid}|${S.id}`);
  const as = (app: AppRow, uid: number, scopes = CONSUMER_SCOPES) => mint({ app, uid, scopes });
  const sourceToken = (S: AppRow, uid: number) =>
    mint({ app: S, uid, scopes: ['apps:storage', PUBLISH_SCOPE] });

  it('with a grant, a declared import reads and writes the source data as that viewer', async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    const c = await as(C, VIEWER_IDS.v1);
    const s = await sourceToken(S, VIEWER_IDS.v1);

    // The viewer's own note in the source, read through the import.
    await call({
      token: s,
      method: 'PUT',
      path: '/notes/n1',
      body: { data: { text: 'from source' } },
    });
    const read = await call({
      token: c,
      method: 'GET',
      path: '/notes/n1',
      query: { from: S.blockId },
    });
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ key: 'n1', data: { text: 'from source' } });

    // A write through the import lands in the SOURCE app, under the source's namespace.
    const put = await call({
      token: c,
      method: 'PUT',
      path: '/notes/n2',
      query: { from: S.blockId },
      body: { data: { text: 'from fork' } },
    });
    expect(put.status).toBe(200);
    const back = await call({ token: s, method: 'GET', path: '/notes/n2' });
    expect(back.body).toMatchObject({ data: { text: 'from fork' } });
    const rows = await harness.raw(`SELECT app_id, ns FROM appdata.doc WHERE key = 'n2'`);
    expect(rows).toEqual([{ app_id: S.id, ns: 'prod' }]);

    // Without `from`, the consumer's own `notes` is untouched: a different collection.
    const own = await call({ token: c, method: 'GET', path: '/notes/n1' });
    expect(own.status).toBe(404);

    // A shared write follows the SOURCE's policy and is read by other viewers of the source. It
    // needs the viewer's own publish consent in the source (the next test refuses without it).
    grantPublishInSource(VIEWER_IDS.v1, S);
    const created = await call({
      token: c,
      method: 'PUT',
      path: '/board/b1',
      query: { from: S.blockId },
      body: { data: { title: 'hello' } },
    });
    expect(created.status).toBe(200);
    const other = await call({
      token: await sourceToken(S, VIEWER_IDS.v2),
      method: 'GET',
      path: '/board/b1',
    });
    expect(other.body).toMatchObject({
      data: { title: 'hello' },
      author: { kind: 'user', isViewer: false },
    });
  });

  it("the unchanged-writes flag is the REQUESTING app's: an identical put through an import follows the consumer's flag, not the source's", async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    grantPublishInSource(VIEWER_IDS.v1, S);
    const c = await as(C, VIEWER_IDS.v1);
    const put = (key: string) =>
      call({
        token: c,
        method: 'PUT',
        path: `/board/${key}`,
        query: { from: S.blockId },
        body: { data: { title: 'same' } },
      });
    const evaluated = () =>
      h.isFlipt.mock.calls.filter(([flag]) => flag === UNCHANGED_WRITES_FLAG).map(([, e]) => e);
    try {
      // On for the consumer only: the second identical put is answered without writing.
      h.unchangedWritesApps = new Set([C.id]);
      h.isFlipt.mockClear();
      expect((await put('u1')).status).toBe(200);
      const free = await put('u1');
      expect(free.status).toBe(200);
      expect((free.body as { version: number }).version).toBe(1);
      expect(evaluated()).toEqual([C.id, C.id]);

      // On for the source only: the consumer's flag is off, so the identical put writes.
      h.unchangedWritesApps = new Set([S.id]);
      h.isFlipt.mockClear();
      expect((await put('u2')).status).toBe(200);
      const written = await put('u2');
      expect(written.status).toBe(200);
      expect((written.body as { version: number }).version).toBe(2);
      expect(evaluated()).toEqual([C.id, C.id]);
    } finally {
      h.unchangedWritesApps = new Set();
    }
  });

  it('a write and a read through an import carry no counters, marks or viewer', async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    grantPublishInSource(VIEWER_IDS.v1, S);
    const c = await as(C, VIEWER_IDS.v1);
    const from = { from: S.blockId };
    const put = await call({
      token: c,
      method: 'PUT',
      path: '/board/i1',
      query: from,
      body: { data: { title: 'x' } },
    });
    const got = await call({ token: c, method: 'GET', path: '/board/i1', query: from });
    const legacy = (b: unknown) =>
      ['counters', 'marks', 'viewer'].filter((k) => k in (b as object));
    expect([put.status, got.status, (got.body as { data: unknown }).data]).toEqual([
      200,
      200,
      { title: 'x' },
    ]);
    expect([legacy(put.body), legacy(got.body)]).toEqual([[], []]);
  });

  it('without a grant: 403 consent_required naming the scope and the source', async () => {
    const { S, C } = importApps();
    const r = await call({
      token: await as(C, VIEWER_IDS.v1),
      method: 'GET',
      path: '/notes/n1',
      query: { from: S.blockId },
    });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({
      code: 'consent_required',
      details: { scope: IMPORT_SCOPE, from: S.blockId },
    });
    // A grant row without the scope on the token (the ledger withheld it) is refused the same way.
    await grant(VIEWER_IDS.v1, C, S);
    const noScope = await call({
      token: await as(C, VIEWER_IDS.v1, ['apps:storage']),
      method: 'GET',
      path: '/notes/n1',
      query: { from: S.blockId },
    });
    expect(noScope.status).toBe(403);
    expect(noScope.body).toMatchObject({ code: 'consent_required' });
  });

  it('an undeclared import: 403 import_not_declared (an undeclared collection, or an app that imports nothing)', async () => {
    const { S, C, N } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    await grant(VIEWER_IDS.v1, N, S, { collections: ['notes'], access: 'read' });
    const notListed = await call({
      token: await as(C, VIEWER_IDS.v1),
      method: 'GET',
      path: '/extra/e1',
      query: { from: S.blockId },
    });
    expect(notListed.status).toBe(403);
    expect(notListed.body).toMatchObject({ code: 'import_not_declared' });
    const noImports = await call({
      token: await as(N, VIEWER_IDS.v1),
      method: 'GET',
      path: '/notes/n1',
      query: { from: S.blockId },
    });
    expect(noImports.status).toBe(403);
    expect(noImports.body).toMatchObject({ code: 'import_not_declared' });
  });

  it('consent state unreadable: 503 consent_unavailable, not consent_required', async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    // The consent marker cannot be read, so the middleware strips every consent-gated scope.
    failingGet = (key) => key.startsWith(REDIS_KEYS.BLOCKS.CONSENT_REVOKED_SCOPES);
    const r = await call({
      token: await as(C, VIEWER_IDS.v1),
      method: 'GET',
      path: '/notes/n1',
      query: { from: S.blockId },
    });
    expect(r.status).toBe(503);
    expect(r.body).toMatchObject({ code: 'consent_unavailable' });
    // Control: the marker readable again, the same call passes consent (no such document).
    failingGet = null;
    const back = await call({
      token: await as(C, VIEWER_IDS.v1),
      method: 'GET',
      path: '/notes/n1',
      query: { from: S.blockId },
    });
    expect(back.status).toBe(404);
  });

  it('an app naming itself in from reads its own storage, even with a self-import declared', async () => {
    // A manifest declaring an import from itself is refused at submit; this one reached the store
    // anyway. Through the route, from=<its own blockId> is an own call, so the import (and the
    // predicate's `import_self` refusal) is never consulted, and no grant is read.
    seq += 1;
    const blockId = `imp-self-${seq}`;
    const X: AppRow = {
      id: `apb_impself${seq}`,
      appId: `appblk-impself${seq}`,
      blockId,
      status: 'approved',
      manifest: {
        scopes: CONSUMER_SCOPES,
        storage: {
          collections: { notes: { visibility: 'private' } },
          imports: [{ from: blockId, collections: ['notes'], access: 'read' }],
        },
      },
    };
    apps.push(X);
    const token = await as(X, VIEWER_IDS.v1);
    await call({ token, method: 'PUT', path: '/notes/n1', body: { data: { t: 'self' } } });
    const r = await call({ token, method: 'GET', path: '/notes/n1', query: { from: blockId } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ data: { t: 'self' } });
    // The predicate still refuses a self-import when asked directly (a resolver caller other than
    // this route): the refusal is kept, it is only no longer reachable through `from`.
    const own = await resolveStorageAccess(
      {
        iss: 'civitai',
        aud: 'civitai-app-block',
        sub: `user:${VIEWER_IDS.v1}`,
        iat: 0,
        exp: Math.floor(Date.now() / 1000) + 900,
        jti: 'jti-self-check',
        blockId,
        appId: X.appId,
        appBlockId: X.id,
        blockInstanceId: `bki_${X.id}`,
        ctx: { entityType: 'none' },
        scopes: CONSUMER_SCOPES,
        maxBrowsingLevel: 1,
      },
      { consentUnavailable: false }
    );
    await expect(
      resolveImportAccess(own, { from: blockId, collection: 'notes', op: 'read' })
    ).rejects.toMatchObject({
      code: 'import_not_declared',
      message: 'an app cannot import from itself',
    });
  });

  it('a source collection declared exportable: false: 403 not_exportable', async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    const r = await call({
      token: await as(C, VIEWER_IDS.v1),
      method: 'GET',
      path: '/secret/s1',
      query: { from: S.blockId },
    });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'not_exportable' });
  });

  it('access: read refuses every write, and still reads', async () => {
    const { S, C } = importApps('read');
    await grant(VIEWER_IDS.v1, C, S);
    const c = await as(C, VIEWER_IDS.v1);
    const put = await call({
      token: c,
      method: 'PUT',
      path: '/notes/n1',
      query: { from: S.blockId },
      body: { data: { text: 'x' } },
    });
    expect(put.status).toBe(403);
    expect(put.body).toMatchObject({
      code: 'write_policy',
      details: { reason: 'import_read_only' },
    });
    const del = await call({
      token: c,
      method: 'DELETE',
      path: '/notes/n1',
      query: { from: S.blockId },
    });
    expect(del.status).toBe(403);
    expect((await harness.raw(`SELECT 1 FROM appdata.doc WHERE app_id = $1`, [S.id])).length).toBe(
      0
    );
    const get = await call({
      token: c,
      method: 'GET',
      path: '/notes/n1',
      query: { from: S.blockId },
    });
    expect(get.status).toBe(404);
    expect(get.body).toMatchObject({ code: 'not_found' });
  });

  it("viewer isolation: viewer B cannot reach viewer A's private source documents through the import", async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    await grant(VIEWER_IDS.v2, C, S);
    await call({
      token: await sourceToken(S, VIEWER_IDS.v1),
      method: 'PUT',
      path: '/notes/mine',
      body: { data: { text: 'v1 private' } },
    });
    const b = await as(C, VIEWER_IDS.v2);
    const get = await call({
      token: b,
      method: 'GET',
      path: '/notes/mine',
      query: { from: S.blockId },
    });
    expect(get.status).toBe(404);
    const list = await call({
      token: b,
      method: 'GET',
      path: '/notes',
      query: { from: S.blockId },
    });
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ items: [] });
    // And B's grant does not make A's documents B's: A still reads its own.
    const a = await call({
      token: await as(C, VIEWER_IDS.v1),
      method: 'GET',
      path: '/notes/mine',
      query: { from: S.blockId },
    });
    expect(a.body).toMatchObject({ data: { text: 'v1 private' } });
  });

  it("usage counts against the source app and the viewer's ceilings there, not the consumer's", async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    const c = await as(C, VIEWER_IDS.v1);
    for (const key of ['u1', 'u2']) {
      const r = await call({
        token: c,
        method: 'PUT',
        path: `/notes/${key}`,
        query: { from: S.blockId },
        body: { data: { n: key } },
      });
      expect(r.status).toBe(200);
    }
    const sourceInfo = await call({
      token: await sourceToken(S, VIEWER_IDS.v1),
      method: 'GET',
      path: '',
    });
    expect(sourceInfo.body).toMatchObject({ usage: { viewer: { docs: 2 } } });
    const consumerInfo = await call({ token: c, method: 'GET', path: '' });
    expect(consumerInfo.body).toMatchObject({ usage: { viewer: { docs: 0 } } });
    // The source's per-viewer document ceiling binds the import (contract limit: viewerDocs).
    for (let i = 2; i < contract.limits.viewerDocs; i++) {
      await call({
        token: c,
        method: 'PUT',
        path: `/notes/f${i}`,
        query: { from: S.blockId },
        body: { data: {} },
      });
    }
    const over = await call({
      token: c,
      method: 'PUT',
      path: '/notes/over',
      query: { from: S.blockId },
      body: { data: {} },
    });
    expect(over.status).toBe(413);
    expect(over.body).toMatchObject({ code: 'quota_exceeded' });
  });

  /**
   * A hub token: the claims `withBlockScope` builds for a hub-issued OAuth bearer of an approved
   * app (`resolveHubTokenClaims`: `hub_<api key id>` jti, no `dev`). `scopes` is what it carries
   * after the viewer's scope ledger: `apps:storage:import` only when the viewer granted it.
   */
  const hubClaims = (C: AppRow, uid: number, scopes = CONSUMER_SCOPES): BlockTokenClaims => {
    const iat = Math.floor(Date.now() / 1000);
    return {
      iss: 'civitai',
      aud: 'civitai-app-block',
      sub: `user:${uid}`,
      iat,
      exp: iat + 900,
      jti: `${HUB_TOKEN_JTI_PREFIX}7713`,
      blockId: C.blockId,
      appId: C.appId,
      appBlockId: C.id,
      blockInstanceId: `page_${C.id}`,
      ctx: { entityType: 'none' },
      scopes,
      maxBrowsingLevel: 1,
    };
  };
  const hubImport = async (
    C: AppRow,
    S: AppRow,
    collection: string,
    opts: { uid?: number; scopes?: string[]; op?: 'read' | 'delete' | 'author' } = {}
  ) => {
    const own = await resolveStorageAccess(hubClaims(C, opts.uid ?? VIEWER_IDS.v1, opts.scopes), {
      consentUnavailable: false,
    });
    expect(own.tokenKind).toBe('hub');
    return resolveImportAccess(own, { from: S.blockId, collection, op: opts.op ?? 'read' });
  };

  it.each([
    ['red', 'red'],
    ['green', 'com'],
    [undefined, 'com'],
  ] as const)(
    '🔴 a signed token minted on domain %s writes as origin %s',
    async (domain, origin) => {
      const { C } = importApps();
      const claims = {
        ...hubClaims(C, VIEWER_IDS.v1),
        jti: '0123456789abcdef0123456789abcdef',
        ...(domain ? { domain } : {}),
      };
      const access = await resolveStorageAccess(claims, { consentUnavailable: false });
      expect(access.tokenKind).toBe('app');
      expect(access.ctx.writerOrigin).toBe(origin);
    }
  );

  it.each(['red', 'green', undefined] as const)(
    '🔴 a hub token whatever its domain (%s) writes as origin red',
    async (domain) => {
      const { C } = importApps();
      const claims = { ...hubClaims(C, VIEWER_IDS.v1), ...(domain ? { domain } : {}) };
      const access = await resolveStorageAccess(claims, { consentUnavailable: false });
      expect(access.tokenKind).toBe('hub');
      expect(access.ctx.writerOrigin).toBe('red');
    }
  );

  it('🔴 a hub token whose request named the green site imports as origin red', async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    const own = await resolveStorageAccess(
      { ...hubClaims(C, VIEWER_IDS.v1), domain: 'green' },
      { consentUnavailable: false }
    );
    const access = await resolveImportAccess(own, {
      from: S.blockId,
      collection: 'notes',
      op: 'author',
    });
    expect(access.ctx).toMatchObject({ appId: S.id, writerOrigin: 'red' });
  });

  it("🔴 a write through an import keeps the importing token's origin", async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    const own = await resolveStorageAccess(
      { ...hubClaims(C, VIEWER_IDS.v1), domain: 'red' },
      { consentUnavailable: false }
    );
    const access = await resolveImportAccess(own, {
      from: S.blockId,
      collection: 'notes',
      op: 'author',
    });
    expect(access.ctx).toMatchObject({ appId: S.id, writerOrigin: 'red' });
  });

  it("🔴 a hub token with the viewer's full grant imports, as the viewer, into the source app", async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    const access = await hubImport(C, S, 'notes');
    expect(access).toMatchObject({
      ctx: { appId: S.id, ns: 'prod', viewerUid: VIEWER_IDS.v1 },
      blockId: S.blockId,
      tokenKind: 'hub',
      importedFrom: S.blockId,
      importer: C.blockId,
      importAccess: 'readwrite',
      // No publish consent in the source was given, so none is carried.
      scopes: ['apps:storage'],
    });
    // Another viewer's grant is not this viewer's.
    await expect(hubImport(C, S, 'notes', { uid: VIEWER_IDS.v2 })).rejects.toMatchObject({
      code: 'consent_required',
    });
  });

  it('🔴 a hub token is refused exactly as a block token is, at every check the import rests on', async () => {
    const { S, C, N } = importApps();
    const blockRefusal = async (app: AppRow, collection: string, scopes = CONSUMER_SCOPES) =>
      (
        await call({
          token: await as(app, VIEWER_IDS.v1, scopes),
          method: 'GET',
          path: `/${collection}/k1`,
          query: { from: S.blockId },
        })
      ).body as { code: string; details?: unknown };
    const hubRefusal = async (app: AppRow, collection: string, scopes = CONSUMER_SCOPES) => {
      const err = (await hubImport(app, S, collection, { scopes }).then(
        () => null,
        (e: unknown) => e
      )) as { code: string; details?: unknown } | null;
      expect(err, `${app.blockId}/${collection} was not refused`).not.toBeNull();
      return { code: err!.code, details: err!.details };
    };

    // No per-source grant: the same consent_required, naming the scope and the source.
    const noGrant = await hubRefusal(C, 'notes');
    expect(noGrant).toEqual({
      code: 'consent_required',
      details: { scope: IMPORT_SCOPE, from: S.blockId },
    });
    expect(await blockRefusal(C, 'notes')).toMatchObject(noGrant);

    await grant(VIEWER_IDS.v1, C, S);
    // The viewer never granted apps:storage:import itself (the ledger withheld it from the token).
    const noScope = await hubRefusal(C, 'notes', ['apps:storage']);
    expect(noScope.code).toBe('consent_required');
    expect(await blockRefusal(C, 'notes', ['apps:storage'])).toMatchObject({ code: noScope.code });
    // A collection the source does not export.
    const secret = await hubRefusal(C, 'secret');
    expect(secret.code).toBe('not_exportable');
    expect(await blockRefusal(C, 'secret')).toMatchObject({ code: secret.code });
    // A collection the consumer's manifest does not import, and an app that imports nothing.
    expect((await hubRefusal(C, 'extra')).code).toBe('import_not_declared');
    expect((await hubRefusal(N, 'notes')).code).toBe('import_not_declared');
    // The source no longer approved.
    const source = apps.find((a) => a.id === S.id)!;
    source.status = 'suspended';
    try {
      expect(await hubRefusal(C, 'notes')).toEqual({
        code: 'not_eligible',
        details: { reason: 'source_not_approved' },
      });
    } finally {
      source.status = 'approved';
    }
    // POSITIVE CONTROL: with the grant and the scope, the same hub import resolves.
    await expect(hubImport(C, S, 'notes')).resolves.toMatchObject({ importedFrom: S.blockId });
  });

  it('🔴 a hub token writing through a readwrite import needs the source publish consent, as a block token does', async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    expect((await hubImport(C, S, 'board', { op: 'author' })).scopes).toEqual(['apps:storage']);
    grantPublishInSource(VIEWER_IDS.v1, S);
    expect((await hubImport(C, S, 'board', { op: 'author' })).scopes).toEqual([
      'apps:storage',
      PUBLISH_SCOPE,
    ]);
    // A read import refuses every write, for a hub token too.
    const { S: S2, C: C2 } = importApps('read');
    await grant(VIEWER_IDS.v1, C2, S2);
    await expect(hubImport(C2, S2, 'notes', { op: 'author' })).rejects.toMatchObject({
      code: 'write_policy',
      details: { reason: 'import_read_only' },
    });
  });

  it('a dev or review token cannot import: 403 not_eligible, before any grant is read', async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    await call({
      token: await sourceToken(S, VIEWER_IDS.v1),
      method: 'PUT',
      path: '/notes/live',
      body: { data: { text: 'production' } },
    });
    const refused = (reason: string) => ({
      code: 'not_eligible',
      details: { reason },
    });

    // A dev token (the bearer dev-token route, scopes passed straight through to the signer so
    // the refusal is the route's own and not the allowlist's).
    const { token: dev } = await signDevScopedPageToken({
      userId: VIEWER_IDS.v1,
      signBlockId: C.blockId,
      signAppId: C.appId,
      signAppBlockId: C.id,
      blockInstanceId: `page_${C.id}`,
      granted: CONSUMER_SCOPES,
      buzzBudget: undefined,
    });
    for (const [method, p] of [
      ['GET', '/notes/live'],
      ['PUT', '/notes/devdoc'],
    ] as const) {
      const r = await call({
        token: dev,
        method,
        path: p,
        query: { from: S.blockId },
        ...(method === 'PUT' ? { body: { data: { text: 'dev' } } } : {}),
      });
      expect(r.status).toBe(403);
      expect(r.body).toMatchObject(refused('import_dev_token'));
      expect((r.body as { message: string }).message).toBe(
        'a development token cannot reach another app'
      );
    }
    expect(
      await harness.raw(`SELECT 1 FROM appdata.doc WHERE app_id = $1 AND key = 'devdoc'`, [S.id])
    ).toEqual([]);

    // A review token reaches no other app at all.
    const pr = {
      id: `pubreq_01JIMPORTREVIEW${seq}000000`,
      status: 'pending',
      manifest: C.manifest,
    };
    publishRequests.push(pr);
    const review = await mint({
      app: { id: pr.id, appId: 'appblk-imp-review', blockId: 'imp-review' },
      uid: VIEWER_IDS.v1,
      scopes: CONSUMER_SCOPES,
      dev: true,
      reviewRunForReal: true,
    });
    const r = await call({
      token: review,
      method: 'GET',
      path: '/notes/live',
      query: { from: S.blockId },
    });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject(refused('import_in_review'));

    // Control: the same viewer's production token reaches it.
    const prod = await call({
      token: await as(C, VIEWER_IDS.v1),
      method: 'GET',
      path: '/notes/live',
      query: { from: S.blockId },
    });
    expect(prod.status).toBe(200);
  });

  // ── The grant covers what the viewer was SHOWN ───────────────────────────────────────────

  /** A read through the import of S's `notes` — the collection every version below imports. */
  async function readNotes(C: AppRow, S: AppRow) {
    return call({
      token: await as(C, VIEWER_IDS.v1),
      method: 'GET',
      path: '/notes/n1',
      query: { from: S.blockId },
    });
  }
  const consentRequiredFor = (S: AppRow) => ({
    code: 'consent_required',
    details: { scope: IMPORT_SCOPE, from: S.blockId },
  });

  it('a later version importing another collection is refused until the viewer is asked again', async () => {
    const { S, C } = importApps();
    C.manifest = consumerManifest(S, ['notes'], 'read');
    await grant(VIEWER_IDS.v1, C, S);
    await call({
      token: await sourceToken(S, VIEWER_IDS.v1),
      method: 'PUT',
      path: '/notes/n1',
      body: { data: { text: 'mine' } },
    });
    expect((await readNotes(C, S)).status).toBe(200);
    // v2 widens the import to `extra` — still `read`, and `notes` is unchanged.
    C.manifest = consumerManifest(S, ['notes', 'extra'], 'read');
    const r = await readNotes(C, S);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject(consentRequiredFor(S));
    expect(
      await isImportScopeCovered({
        userId: VIEWER_IDS.v1,
        consumerAppBlockId: C.id,
        manifest: C.manifest,
        host: '',
      })
    ).toBe(false);
    // The prompt for v2, accepted: covered again.
    await grant(VIEWER_IDS.v1, C, S);
    expect((await readNotes(C, S)).status).toBe(200);
  });

  it('a later version turning read into readwrite is refused until the viewer is asked again', async () => {
    const { S, C } = importApps();
    C.manifest = consumerManifest(S, ['notes'], 'read');
    await grant(VIEWER_IDS.v1, C, S);
    C.manifest = consumerManifest(S, ['notes'], 'readwrite');
    const r = await readNotes(C, S);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject(consentRequiredFor(S));
    const put = await call({
      token: await as(C, VIEWER_IDS.v1),
      method: 'PUT',
      path: '/notes/n2',
      query: { from: S.blockId },
      body: { data: { text: 'x' } },
    });
    expect(put.status).toBe(403);
    expect(put.body).toMatchObject(consentRequiredFor(S));
    expect(await harness.raw(`SELECT 1 FROM appdata.doc WHERE app_id = $1`, [S.id])).toEqual([]);
  });

  // Pins that a later version declaring less is not over-refused.
  it('INVARIANT GUARD: a later version that narrows is still allowed', async () => {
    const { S, C } = importApps();
    C.manifest = consumerManifest(S, ['notes', 'extra'], 'readwrite');
    await grant(VIEWER_IDS.v1, C, S);
    C.manifest = consumerManifest(S, ['notes'], 'read');
    await call({
      token: await sourceToken(S, VIEWER_IDS.v1),
      method: 'PUT',
      path: '/notes/n1',
      body: { data: { text: 'mine' } },
    });
    const r = await readNotes(C, S);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ data: { text: 'mine' } });
  });

  it('a source dropped and added back is prompted for again', async () => {
    const { S, C } = importApps();
    C.manifest = consumerManifest(S, ['notes'], 'read');
    await grant(VIEWER_IDS.v1, C, S);
    // v2 drops the import; the viewer opens the app, so the mint runs under v2.
    C.manifest = consumerManifest(S, null);
    expect(
      await isImportScopeCovered({
        userId: VIEWER_IDS.v1,
        consumerAppBlockId: C.id,
        manifest: C.manifest,
        host: '',
      })
    ).toBe(true);
    // v3 declares exactly what v1 did.
    C.manifest = consumerManifest(S, ['notes'], 'read');
    const r = await readNotes(C, S);
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject(consentRequiredFor(S));
  });

  // ── Writes to the source's SHARED collections need the source's own publish consent ──────

  it("a shared write through a readwrite import needs the viewer's apps:storage:publish in the source", async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    const c = await as(C, VIEWER_IDS.v1);
    const board = () =>
      call({
        token: c,
        method: 'PUT',
        path: '/board/b1',
        query: { from: S.blockId },
        body: { data: { title: 'hello' } },
      });
    const refused = await board();
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({
      code: 'consent_required',
      details: { scope: PUBLISH_SCOPE, from: S.blockId },
    });
    expect(
      await harness.raw(`SELECT 1 FROM appdata.doc WHERE app_id = $1 AND key = 'b1'`, [S.id])
    ).toEqual([]);
    // A private source collection needs only the import grant.
    const priv = await call({
      token: c,
      method: 'PUT',
      path: '/notes/n1',
      query: { from: S.blockId },
      body: { data: { text: 'private' } },
    });
    expect(priv.status).toBe(200);
    // With the viewer's own publish consent in the source, the same write lands.
    grantPublishInSource(VIEWER_IDS.v1, S);
    expect((await board()).status).toBe(200);
    // The consumer's OWN publish consent is not the source's.
    grantPublishInSource(VIEWER_IDS.v2, C);
    await grant(VIEWER_IDS.v2, C, S);
    const otherConsumer = await call({
      token: await as(C, VIEWER_IDS.v2, [...CONSUMER_SCOPES, PUBLISH_SCOPE]),
      method: 'PUT',
      path: '/board/b2',
      query: { from: S.blockId },
      body: { data: { title: 'x' } },
    });
    expect(otherConsumer.status).toBe(403);
    expect(otherConsumer.body).toMatchObject({
      code: 'consent_required',
      details: { scope: PUBLISH_SCOPE, from: S.blockId },
    });
  });

  it("the host's publish prompt for the source records the grant the import's create then needs", async () => {
    const { S, C } = importApps();
    // What a moderator approved for the source: its manifest's scopes, publish included.
    Object.assign(S, { approvedScopes: ['apps:storage', PUBLISH_SCOPE], version: '1.0.0' });
    await grant(VIEWER_IDS.v1, C, S);
    // The scope ledger's first write for (viewer, app), feeding the same reads the route makes.
    dbMock.dbWrite.appUserScopeGrant.create.mockImplementation((async ({
      data,
    }: {
      data: { userId: number; appBlockId: string; grantedScopes: string[] };
    }) => {
      if (data.grantedScopes.includes(PUBLISH_SCOPE)) {
        grantPublishInSource(data.userId, { id: data.appBlockId } as AppRow);
      }
      return {};
    }) as never);
    const create = async () =>
      call({
        token: await as(C, VIEWER_IDS.v1),
        method: 'POST',
        path: '/board',
        query: { from: S.blockId },
        body: { data: { title: 'from the fork' } },
      });
    const before = await create();
    expect(before.status).toBe(403);
    expect(before.body).toMatchObject({
      code: 'consent_required',
      details: { scope: PUBLISH_SCOPE, from: S.blockId },
    });

    // Allow, in the prompt the consumer's block asked for (`blocks.grantScopes` with `from`).
    await grantImportSourcePublish({
      userId: VIEWER_IDS.v1,
      // What a moderator approved for the consumer: its manifest's scopes, the import included.
      consumer: { id: C.id, manifest: C.manifest, approvedScopes: CONSUMER_SCOPES },
      from: S.blockId,
      host: '',
    });
    expect(publishGrants.has(`${VIEWER_IDS.v1}|${S.id}`)).toBe(true);
    expect(publishGrants.has(`${VIEWER_IDS.v1}|${C.id}`)).toBe(false);

    const after = await create();
    expect(after.status).toBe(201);
    expect(
      await harness.raw(`SELECT data FROM appdata.doc WHERE app_id = $1 AND coll = 'board'`, [S.id])
    ).toEqual([{ data: { title: 'from the fork' } }]);
  });

  // ── Import calls are charged to the consumer's read bucket before resolution ────────────

  /** The consumer's own `read` bucket counter for a viewer. */
  const readBucket = (app: AppRow, uid: number) =>
    `${REDIS_KEYS.BLOCKS.TOKEN_RATE_LIMIT}:docs-read:${app.id}:u:${uid}`;

  it("a refused import call is charged to the consumer's read bucket", async () => {
    const { S, N } = importApps();
    const r = await call({
      token: await as(N, VIEWER_IDS.v1),
      method: 'GET',
      path: '/notes/n1',
      query: { from: S.blockId },
    });
    expect(r.body).toMatchObject({ code: 'import_not_declared' });
    expect(kv.get(readBucket(N, VIEWER_IDS.v1))?.value).toBe('1');
  });

  // ── `from` naming the token's own app is an own call (the app-data service always sends it) ──

  /** A response with what varies per call taken out (ids and timestamps stay: same documents). */
  const shape = (r: { status: number; body: unknown }) => ({ status: r.status, body: r.body });

  /** The same call made without `from` and with `from` = the token's own blockId, in that order. */
  async function withAndWithoutOwnFrom(
    app: AppRow,
    call1: (query: Record<string, string>) => Promise<{ status: number; body: unknown }>
  ) {
    const bare = await call1({});
    const named = await call1({ from: app.blockId });
    return { bare, named };
  }

  it('🔴 a block token: from=<its own app> reads exactly what omitting from reads', async () => {
    const { C } = importApps();
    const token = await as(C, VIEWER_IDS.v1);
    await call({ token, method: 'PUT', path: '/notes/own1', body: { data: { t: 'mine' } } });
    for (const p of ['/notes/own1', '/notes', '/notes/missing']) {
      const { bare, named } = await withAndWithoutOwnFrom(C, (query) =>
        call({ token, method: 'GET', path: p, query })
      );
      expect(named.status, p).toBe(bare.status);
      expect(shape(named), p).toEqual(shape(bare));
    }
    // A write through from=<own> lands in the app's own storage, as one without from does.
    const put = await call({
      token,
      method: 'PUT',
      path: '/notes/own2',
      query: { from: C.blockId },
      body: { data: { t: 'also mine' } },
    });
    expect(put.status).toBe(200);
    expect(
      await harness.raw(`SELECT data FROM appdata.doc WHERE app_id = $1 AND key = 'own2'`, [C.id])
    ).toEqual([{ data: { t: 'also mine' } }]);
  });

  it('🔴 a hub token: from=<its own app> reads exactly what omitting from reads', async () => {
    const { C } = importApps();
    await call({
      token: await as(C, VIEWER_IDS.v1),
      method: 'PUT',
      path: '/notes/hub1',
      body: { data: { t: 'hub reads me' } },
    });
    const iat = Math.floor(Date.now() / 1000);
    const hub: BlockTokenClaims = {
      iss: 'civitai',
      aud: 'civitai-app-block',
      sub: `user:${VIEWER_IDS.v1}`,
      iat,
      exp: iat + 900,
      jti: `${HUB_TOKEN_JTI_PREFIX}6402`,
      blockId: C.blockId,
      appId: C.appId,
      appBlockId: C.id,
      blockInstanceId: `page_${C.id}`,
      ctx: { entityType: 'none' },
      scopes: ['apps:storage'],
      maxBrowsingLevel: 1,
    };
    const { bare, named } = await withAndWithoutOwnFrom(C, (query) =>
      call({ token: null, claims: hub, method: 'GET', path: '/notes/hub1', query })
    );
    expect(bare.status).toBe(200);
    expect(bare.body).toMatchObject({ data: { t: 'hub reads me' } });
    expect(shape(named)).toEqual(shape(bare));
  });

  it('🔴 a dev token: from=<its own app> is its own dev namespace, as omitting from is', async () => {
    const { C } = importApps();
    const dev = await mint({ app: C, uid: VIEWER_IDS.v1, scopes: ['apps:storage'], dev: true });
    await call({ token: dev, method: 'PUT', path: '/notes/d1', body: { data: { t: 'dev' } } });
    const { bare, named } = await withAndWithoutOwnFrom(C, (query) =>
      call({ token: dev, method: 'GET', path: '/notes/d1', query })
    );
    expect(bare.status).toBe(200);
    expect(shape(named)).toEqual(shape(bare));
    // Still the dev namespace: the production namespace holds nothing under this key.
    expect(
      await harness.raw(`SELECT ns FROM appdata.doc WHERE app_id = $1 AND key = 'd1'`, [C.id])
    ).toEqual([{ ns: `dev:${VIEWER_IDS.v1}` }]);
  });

  it('🔴 a review token: from=<its own app> is its own review namespace, as omitting from is', async () => {
    const { C } = importApps();
    const pr = {
      id: `pubreq_01JFROMOWNREVIEW${seq}00000`,
      status: 'pending',
      manifest: C.manifest,
    };
    publishRequests.push(pr);
    const reviewApp = { id: pr.id, appId: 'appblk-fromown-review', blockId: `fromown-rev-${seq}` };
    const review = await mint({
      app: reviewApp,
      uid: VIEWER_IDS.v1,
      scopes: ['apps:storage'],
      dev: true,
      reviewRunForReal: true,
    });
    await call({ token: review, method: 'PUT', path: '/notes/r1', body: { data: { t: 'rev' } } });
    const bare = await call({ token: review, method: 'GET', path: '/notes/r1' });
    const named = await call({
      token: review,
      method: 'GET',
      path: '/notes/r1',
      query: { from: reviewApp.blockId },
    });
    expect(bare.status).toBe(200);
    expect(shape(named)).toEqual(shape(bare));
  });

  it('dev and review tokens still cannot reach ANOTHER app through from', async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    const dev = await mint({ app: C, uid: VIEWER_IDS.v1, scopes: CONSUMER_SCOPES, dev: true });
    const r = await call({
      token: dev,
      method: 'GET',
      path: '/notes/x',
      query: { from: S.blockId },
    });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ code: 'not_eligible', details: { reason: 'import_dev_token' } });

    // A review token of the consumer's pending request, naming the same source.
    const pr = {
      id: `pubreq_01JFROMOWNOTHER${seq}000000`,
      status: 'pending',
      manifest: C.manifest,
    };
    publishRequests.push(pr);
    const review = await mint({
      app: { id: pr.id, appId: C.appId, blockId: C.blockId },
      uid: VIEWER_IDS.v1,
      scopes: CONSUMER_SCOPES,
      dev: true,
      reviewRunForReal: true,
    });
    const rr = await call({
      token: review,
      method: 'GET',
      path: '/notes/x',
      query: { from: S.blockId },
    });
    expect(rr.status).toBe(403);
    expect(rr.body).toMatchObject({
      code: 'not_eligible',
      details: { reason: 'import_in_review' },
    });
  });

  it("🔴 a resubmission's review token: from=<its slug>, which is also the LIVE app's blockId, reads the review namespace, never production", async () => {
    // The live, approved app and the viewer's production document in it.
    const { C: live } = importApps();
    await call({
      token: await as(live, VIEWER_IDS.v1),
      method: 'PUT',
      path: '/notes/same',
      body: { data: { t: 'LIVE-PROD-CANARY' } },
    });
    // A resubmission of that app: its pending request carries the SAME blockId.
    const pr = {
      id: `pubreq_01JFROMOWNRESUB${seq}000000`,
      status: 'pending',
      manifest: live.manifest,
    };
    publishRequests.push(pr);
    const review = await mint({
      app: { id: pr.id, appId: live.appId, blockId: live.blockId },
      uid: VIEWER_IDS.v1,
      scopes: ['apps:storage'],
      dev: true,
      reviewRunForReal: true,
    });
    await call({
      token: review,
      method: 'PUT',
      path: '/notes/same',
      body: { data: { t: 'REVIEW-CANARY' } },
    });
    const named = await call({
      token: review,
      method: 'GET',
      path: '/notes/same',
      query: { from: live.blockId },
    });
    expect(named.status).toBe(200);
    expect(named.body).toMatchObject({ data: { t: 'REVIEW-CANARY' } });
    expect(JSON.stringify(named.body)).not.toContain('LIVE-PROD-CANARY');
    expect(shape(named)).toEqual(
      shape(await call({ token: review, method: 'GET', path: '/notes/same' }))
    );
    // POSITIVE CONTROL: the live app's own token does read the production document.
    const prod = await call({
      token: await as(live, VIEWER_IDS.v1),
      method: 'GET',
      path: '/notes/same',
      query: { from: live.blockId },
    });
    expect(prod.body).toMatchObject({ data: { t: 'LIVE-PROD-CANARY' } });
  });

  it('from=<another app> is still judged as an import (unchanged)', async () => {
    const { S, C, N } = importApps();
    // No grant: the import refusal, naming the source.
    const noGrant = await call({
      token: await as(C, VIEWER_IDS.v1),
      method: 'GET',
      path: '/notes/n1',
      query: { from: S.blockId },
    });
    expect(noGrant.body).toMatchObject({
      code: 'consent_required',
      details: { scope: IMPORT_SCOPE, from: S.blockId },
    });
    // An app that imports nothing: import_not_declared, as before.
    const undeclared = await call({
      token: await as(N, VIEWER_IDS.v1),
      method: 'GET',
      path: '/notes/n1',
      query: { from: S.blockId },
    });
    expect(undeclared.body).toMatchObject({ code: 'import_not_declared' });
  });

  it('🔴 charging: an own read via from=<own> is charged exactly like one without from', async () => {
    const { C } = importApps();
    const token = await as(C, VIEWER_IDS.v1);
    await call({ token, method: 'PUT', path: '/notes/c1', body: { data: { t: 'charged' } } });
    const reads = () => Number(kv.get(readBucket(C, VIEWER_IDS.v1))?.value ?? 0);
    const before = reads();
    const bare = await call({ token, method: 'GET', path: '/notes/c1' });
    const afterBare = reads();
    const named = await call({
      token,
      method: 'GET',
      path: '/notes/c1',
      query: { from: C.blockId },
    });
    const afterNamed = reads();
    // Both are the same successful own read...
    expect([bare.status, named.status]).toEqual([200, 200]);
    // ...and each spends exactly one unit of the app's own read bucket (an import call is charged
    // once before it is resolved and again when read: that would be two).
    expect([afterBare - before, afterNamed - afterBare]).toEqual([1, 1]);
  });

  it('an exhausted consumer read bucket refuses an import before it is resolved', async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    kv.set(readBucket(C, VIEWER_IDS.v1), { value: String(DOC_STORE_READ_RATE_LIMIT_MAX), ttl: 30 });
    // The source's bucket for this viewer is untouched, so a 429 here is the consumer's.
    for (const path of ['/notes/n1', '/extra/e1']) {
      const r = await call({
        token: await as(C, VIEWER_IDS.v1),
        method: 'GET',
        path,
        query: { from: S.blockId },
      });
      expect(r.status).toBe(429);
      expect(r.body).toMatchObject({ code: 'rate_limited', details: { bucket: 'read' } });
    }
    expect(kv.get(readBucket(S, VIEWER_IDS.v1))).toBeUndefined();
  });

  // ── A mature-rated source is reached only from a token whose ceiling allows mature ──────────

  it('a mature-rated source is refused to a SFW-ceiling consumer token, before any grant is read', async () => {
    const pair = (rating: string) => {
      seq += 1;
      const app = (label: string, manifest: unknown): AppRow => {
        const r = {
          id: `apb_imprating${label}${seq}`,
          appId: `appblk-imprating${label}${seq}`,
          blockId: `imp-rating-${label}-${seq}`,
          status: 'approved',
          manifest,
        };
        apps.push(r);
        return r;
      };
      const S = app('src', {
        contentRating: rating,
        scopes: ['apps:storage'],
        storage: { collections: { notes: { visibility: 'private' } } },
      });
      const C = app('fork', {
        contentRating: 'g',
        scopes: CONSUMER_SCOPES,
        storage: {
          collections: { own: { visibility: 'private' } },
          imports: [{ from: S.blockId, collections: ['notes'], access: 'readwrite' }],
        },
      });
      return { S, C };
    };
    const SFW_CEILING = 1;
    const read = async (S: AppRow, C: AppRow, maxBrowsingLevel: number) =>
      call({
        token: await mint({
          app: C,
          uid: VIEWER_IDS.v1,
          scopes: CONSUMER_SCOPES,
          maxBrowsingLevel,
        }),
        method: 'GET',
        path: '/notes/n1',
        query: { from: S.blockId },
      });
    const ledgerReads = () =>
      dbMock.dbWrite.$queryRaw.mock.calls.filter((c) =>
        (c[0] as unknown as string[]).join('?').includes('app_storage_import_grants')
      ).length;

    const mature = pair('x');
    await grant(VIEWER_IDS.v1, mature.C, mature.S);
    await call({
      token: await sourceToken(mature.S, VIEWER_IDS.v1),
      method: 'PUT',
      path: '/notes/n1',
      body: { data: { text: 'mature source' } },
    });
    dbMock.dbWrite.$queryRaw.mockClear();
    const refused = await read(mature.S, mature.C, SFW_CEILING);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({
      code: 'not_eligible',
      details: { reason: 'import_source_rating' },
    });
    expect(JSON.stringify(refused.body)).not.toContain('mature source');
    expect(ledgerReads()).toBe(0);
    // A red-host token (its ceiling allows mature) reaches it.
    const red = await read(mature.S, mature.C, allBrowsingLevelsFlag);
    expect(red.status).toBe(200);
    expect(red.body).toMatchObject({ data: { text: 'mature source' } });

    // A SFW source is reached from both.
    const sfw = pair('g');
    await grant(VIEWER_IDS.v1, sfw.C, sfw.S);
    await call({
      token: await sourceToken(sfw.S, VIEWER_IDS.v1),
      method: 'PUT',
      path: '/notes/n1',
      body: { data: { text: 'sfw source' } },
    });
    for (const ceiling of [SFW_CEILING, allBrowsingLevelsFlag]) {
      const r = await read(sfw.S, sfw.C, ceiling);
      expect(r.status, `ceiling ${ceiling}`).toBe(200);
    }
  });

  it('through a readwrite import, a removed tally path is no route, and a write: none source collection stays read-only', async () => {
    seq += 1;
    const app = (label: string, manifest: unknown): AppRow => {
      const r = {
        id: `apb_imptally${label}${seq}`,
        appId: `appblk-imptally${label}${seq}`,
        blockId: `imp-tally-${label}-${seq}`,
        status: 'approved',
        manifest,
      };
      apps.push(r);
      return r;
    };
    const S = app('src', {
      scopes: ['apps:storage', PUBLISH_SCOPE],
      storage: {
        collections: {
          board: { visibility: 'shared', write: 'own', marks: ['vote'] },
          plays: { visibility: 'shared', write: 'none', counters: ['plays'] },
        },
      },
    });
    const C = app('fork', {
      scopes: CONSUMER_SCOPES,
      storage: {
        collections: { own: { visibility: 'private' } },
        imports: [{ from: S.blockId, collections: ['board', 'plays'], access: 'readwrite' }],
      },
    });
    await grant(VIEWER_IDS.v1, C, S);
    const made = await call({
      token: await sourceToken(S, VIEWER_IDS.v2),
      method: 'PUT',
      path: '/board/b1',
      body: { data: { title: 'hi' } },
    });
    expect(made.status).toBe(200);
    const c = await as(C, VIEWER_IDS.v1);
    grantPublishInSource(VIEWER_IDS.v1, S);
    const removed = [
      { method: 'POST', path: '/plays/p1/counters/plays', body: { by: 1 } },
      { method: 'PUT', path: '/board/b1/marks/vote' },
      { method: 'DELETE', path: '/board/b1/marks/vote' },
    ];
    for (const t of removed) {
      const r = await call({ token: c, ...t, query: { from: S.blockId } });
      expect({
        at: `${t.method} ${t.path}`,
        status: r.status,
        code: (r.body as { code?: unknown }).code,
      }).toEqual({
        at: `${t.method} ${t.path}`,
        status: 404,
        code: 'not_found',
      });
    }
    // The report mark alias is the one mark path kept: through the import it files the report in
    // the SOURCE, as the report API does.
    const reported = await call({
      token: c,
      method: 'PUT',
      path: '/board/b1/marks/report',
      query: { from: S.blockId },
    });
    expect({ status: reported.status, body: reported.body }).toEqual({
      status: 200,
      body: { marked: true },
    });
    const reporters = await harness.raw(
      `SELECT user_id FROM appdata.doc_mark WHERE app_id = $1 AND name = 'report'`,
      [S.id]
    );
    expect(reporters.map((r) => Number(r.user_id))).toEqual([VIEWER_IDS.v1]);
    // With the source's publish consent held, a document write to its `write: "none"`
    // collection is still refused: the policy is read-only, never `own`.
    const none = await call({
      token: c,
      method: 'PUT',
      path: '/plays/p1',
      body: { data: {} },
      query: { from: S.blockId },
    });
    expect({ status: none.status, code: (none.body as { code?: unknown }).code }).toEqual({
      status: 403,
      code: 'write_policy',
    });
    expect(
      await harness.raw(`SELECT 1 FROM appdata.doc WHERE app_id = $1 AND key = 'p1'`, [S.id])
    ).toEqual([]);
    // Control: the same consent lands a write to the source's `own` collection.
    const own = await call({
      token: c,
      method: 'PUT',
      path: '/board/b2',
      body: { data: { title: 'mine' } },
      query: { from: S.blockId },
    });
    expect(own.status).toBe(200);
  });

  it('a read or a delete through an import never reads the source publish consent', async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    const c = await as(C, VIEWER_IDS.v1);
    await call({
      token: c,
      method: 'PUT',
      path: '/notes/d1',
      query: { from: S.blockId },
      body: { data: { text: 'x' } },
    });
    const lookups = dbMock.dbWrite.appUserScopeGrant.findUnique;
    lookups.mockClear();
    for (const t of [
      { method: 'GET', path: '/notes/d1' },
      { method: 'DELETE', path: '/notes/d1' },
    ]) {
      const r = await call({ token: c, ...t, query: { from: S.blockId } });
      expect(r.status, `${t.method} ${t.path}`).toBe(200);
    }
    expect(lookups).not.toHaveBeenCalled();
    // Control: a put does read it.
    await call({
      token: c,
      method: 'PUT',
      path: '/notes/d2',
      query: { from: S.blockId },
      body: { data: { text: 'x' } },
    });
    expect(lookups).toHaveBeenCalled();
  });

  // INVARIANT GUARD, not regression coverage: deletes were never publish-gated. It pins that a
  // delete through an import, even in a SHARED source collection, is gated only by the import
  // grant and the source's own write policy, so the publish prompt is never needed for one.
  it('INVARIANT GUARD: a delete in a SHARED source collection needs no publish grant in the source', async () => {
    const { S, C } = importApps();
    await grant(VIEWER_IDS.v1, C, S);
    const c = await as(C, VIEWER_IDS.v1);
    // The viewer's own entry, written while they held publish in the source.
    grantPublishInSource(VIEWER_IDS.v1, S);
    const created = await call({
      token: c,
      method: 'PUT',
      path: '/board/del1',
      query: { from: S.blockId },
      body: { data: { title: 'bye' } },
    });
    expect(created.status).toBe(200);
    // Publish is now revoked in the source; a create there is refused again (the control).
    publishGrants.delete(`${VIEWER_IDS.v1}|${S.id}`);
    const refused = await call({
      token: c,
      method: 'POST',
      path: '/board',
      query: { from: S.blockId },
      body: { data: { title: 'again' } },
    });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({
      code: 'consent_required',
      details: { scope: PUBLISH_SCOPE, from: S.blockId },
    });
    const del1 = () =>
      harness.raw(`SELECT key FROM appdata.doc WHERE app_id = $1 AND key = 'del1'`, [S.id]);
    expect(await del1()).toEqual([{ key: 'del1' }]);
    const del = await call({
      token: c,
      method: 'DELETE',
      path: '/board/del1',
      query: { from: S.blockId },
    });
    expect(del.status).toBe(200);
    expect(await del1()).toEqual([]);
  });

  // ── Writes through an import are validated against the SOURCE collection's schema ───────

  it("a write through an import is checked against the source's schema, never the consumer's", async () => {
    seq += 1;
    const app = (label: string, manifest: unknown): AppRow => {
      const r = {
        id: `apb_impschema${label}${seq}`,
        appId: `appblk-impschema${label}${seq}`,
        blockId: `imp-schema-${label}-${seq}`,
        status: 'approved',
        manifest,
      };
      apps.push(r);
      return r;
    };
    // The source's `notes`: `text` is required and at most 5 characters; anything else is free.
    const S = app('src', {
      scopes: ['apps:storage'],
      storage: {
        collections: {
          notes: {
            visibility: 'private',
            schema: { type: 'object', required: ['text'], properties: { text: { maxLength: 5 } } },
          },
        },
      },
    });
    // The consumer's OWN `notes` has a different schema: `title` is required.
    const C = app('fork', {
      scopes: CONSUMER_SCOPES,
      storage: {
        collections: {
          notes: { visibility: 'private', schema: { type: 'object', required: ['title'] } },
        },
        imports: [{ from: S.blockId, collections: ['notes'], access: 'readwrite' }],
      },
    });
    await grant(VIEWER_IDS.v1, C, S);
    const c = await as(C, VIEWER_IDS.v1);
    const put = (key: string, data: unknown) =>
      call({
        token: c,
        method: 'PUT',
        path: `/notes/${key}`,
        query: { from: S.blockId },
        body: { data },
      });
    const inSource = async (key: string) =>
      harness.raw(`SELECT 1 FROM appdata.doc WHERE app_id = $1 AND key = $2`, [S.id, key]);

    // Violates the source schema at /text, and satisfies the consumer's: refused, nothing written.
    const refused = await put('bad', { title: 'x', text: 'too long' });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({
      code: 'schema_violation',
      details: { collection: 'notes', pointer: '/text', keyword: 'maxLength' },
    });
    expect(await inSource('bad')).toEqual([]);

    // Satisfies the source schema and violates the consumer's (no `title`): accepted, in the source.
    const accepted = await put('good', { text: 'short' });
    expect(accepted.status).toBe(200);
    expect(await inSource('good')).toEqual([{ '?column?': 1 }]);

    // Control: the consumer's own schema still binds its own collection, without `from`.
    const own = await call({
      token: c,
      method: 'PUT',
      path: '/notes/own',
      body: { data: { text: 'short' } },
    });
    expect(own.status).toBe(400);
    expect(own.body).toMatchObject({ code: 'schema_violation', details: { keyword: 'required' } });
  });

  it("🔴 a write through an import is stamped with the SOURCE app's major, derived against the source's manifest", async () => {
    const { S, C } = importApps();
    // The source's `notes` had a schema and lost it at the enforced manifest: @v2. The consumer's
    // own `notes` has no history: @v1. Only the source's manifest declares the imported `notes`
    // collection with a history that mints, so @v2 can come from nowhere but the source.
    const sourceCollections = (S.manifest as { storage: { collections: Record<string, object> } })
      .storage.collections;
    const sourceV1 = {
      ...(S.manifest as object),
      storage: {
        collections: {
          ...sourceCollections,
          notes: { ...sourceCollections.notes, schema: { type: 'object' } },
        },
      },
    };
    // The consumer's own `notes` keeps that schema, so against the source's history the
    // CONSUMER's manifest would give @v1: deriving against the wrong manifest is visible too.
    const consumer = C.manifest as { storage: { collections: Record<string, object> } };
    consumer.storage.collections.notes = {
      ...consumer.storage.collections.notes,
      schema: { type: 'object' },
    };
    dbMock.dbWrite.appBlockPublishRequest.findMany.mockImplementation(
      async ({ where }: { where: { appBlockId: string } }) =>
        where.appBlockId === S.id
          ? [
              {
                id: `pubreq_${S.id}_a`,
                manifest: sourceV1,
                reviewedAt: new Date('2026-10-01T00:00:00Z'),
              },
            ]
          : []
    );
    await grant(VIEWER_IDS.v1, C, S);
    const c = await as(C, VIEWER_IDS.v1);
    const put = await call({
      token: c,
      method: 'PUT',
      path: '/notes/stamped',
      query: { from: S.blockId },
      body: { data: { text: 'from fork' } },
    });
    expect(put.status).toBe(200);
    const rows = await harness.raw(
      `SELECT d.app_id, d.ns, d.schema_major FROM appdata.doc d WHERE d.key = 'stamped'`
    );
    expect(rows).toEqual([{ app_id: S.id, ns: 'prod', schema_major: 2 }]);

    // Control: the consumer's own `notes` (no `from`) is stamped with the consumer's major.
    expect(
      (await call({ token: c, method: 'PUT', path: '/notes/own-stamp', body: { data: { t: 1 } } }))
        .status
    ).toBe(200);
    const own = await harness.raw(
      `SELECT d.app_id, d.schema_major FROM appdata.doc d WHERE d.key = 'own-stamp'`
    );
    expect(own).toEqual([{ app_id: C.id, schema_major: 1 }]);
  });

  it("🔴 a read through an import is served at the SOURCE app's current major, under the SOURCE app's flag", async () => {
    const { S, C } = importApps();
    const closed = (properties: Record<string, unknown>) => ({
      type: 'object',
      additionalProperties: false,
      properties,
    });
    const R1 = closed({ name: { type: 'string' }, keep: { type: 'number' } });
    const R2 = closed({ title: { type: 'string' }, keep: { type: 'number' } });
    const source = S.manifest as { storage: { collections: Record<string, object> } };
    const sourceV1 = {
      ...(S.manifest as object),
      storage: {
        collections: {
          ...source.storage.collections,
          notes: { visibility: 'private', schema: R1 },
        },
      },
    };
    source.storage.collections.notes = {
      visibility: 'private',
      schema: R2,
      migrations: [{ op: 'rename', from: '/name', to: '/title' }],
    };
    dbMock.dbWrite.appBlockPublishRequest.findMany.mockImplementation(
      async ({ where }: { where: { appBlockId: string } }) =>
        where.appBlockId === S.id
          ? [{ id: `pubreq_${S.id}_v1`, manifest: sourceV1, reviewedAt: new Date('2026-10-01') }]
          : []
    );
    const config = parseManifestStorage(sourceV1).collections.get('notes');
    if (!config) throw new Error('sourceV1 does not declare notes');
    await liveStore.put(
      { appId: S.id, ns: 'prod', viewerUid: VIEWER_IDS.v1 },
      { name: 'notes', config, schemaMajor: 1 },
      'n-served',
      { name: 'Sage', keep: 37 }
    );
    await grant(VIEWER_IDS.v1, C, S);
    const c = await as(C, VIEWER_IDS.v1);
    const read = () =>
      call({ token: c, method: 'GET', path: '/notes/n-served', query: { from: S.blockId } });

    // The CONSUMER's flag does not serve the source's documents.
    h.serveTimeApps = new Set([C.id]);
    expect((await read()).body).toMatchObject({ data: { name: 'Sage', keep: 37 } });

    h.serveTimeApps = new Set([S.id]);
    const served = await read();
    expect(served.status).toBe(200);
    expect(served.body).toMatchObject({ key: 'n-served', data: { title: 'Sage', keep: 37 } });
  });
});

describe('collection schemas: a violating write is refused before anything is spent on it', () => {
  const MANIFEST_SCHEMA = {
    scopes: contract.defaultScopes,
    storage: {
      collections: {
        board: {
          visibility: 'shared',
          write: 'own',
          schema: {
            type: 'object',
            required: ['body'],
            properties: { body: { type: 'string', maxLength: 18 } },
          },
        },
      },
    },
  };

  async function setup() {
    const { scanSharedData } = await import('~/server/services/apps/shared-data-moderation');
    const { A } = freshApps('approved', MANIFEST_SCHEMA);
    const tokenOf = (uid: number) => mint({ app: A, uid, scopes: contract.defaultScopes });
    const scans = vi.mocked(scanSharedData);
    const spend = async <T>(fn: () => Promise<T>) => {
      scans.mockClear();
      const evals = lua.calls.length;
      const counters = [...kv.keys()].filter((k) => k.includes(':docs-')).length;
      const result = await fn();
      return {
        result,
        spent: {
          scans: scans.mock.calls.length,
          budgetEvals: lua.calls.length - evals,
          rateCounters: [...kv.keys()].filter((k) => k.includes(':docs-')).length - counters,
        },
      };
    };
    return { tokenOf, spend };
  }

  const REFUSAL =
    'document does not match the schema of collection board at "/body": must be at most 18 characters';

  it('a shared create that violates the schema is a 400 with no scan, no budget and no rate counter; a conforming one lands', async () => {
    const { tokenOf, spend } = await setup();
    const v1 = await tokenOf(VIEWER_IDS.v1);
    const refused = await spend(() =>
      call({ token: v1, method: 'POST', path: '/board', body: { data: { body: 'x'.repeat(19) } } })
    );
    expect(refused.result.status).toBe(400);
    expect(refused.result.body).toEqual({
      code: 'schema_violation',
      message: REFUSAL,
      error: REFUSAL,
      details: { collection: 'board', pointer: '/body', keyword: 'maxLength' },
    });
    expect(refused.spent).toEqual({ scans: 0, budgetEvals: 0, rateCounters: 0 });
    // Control: the conforming body does spend, so the zeros above can move.
    const landed = await spend(() =>
      call({ token: v1, method: 'POST', path: '/board', body: { data: { body: 'x'.repeat(18) } } })
    );
    expect(landed.result.status).toBe(201);
    expect(landed.spent.budgetEvals).toBeGreaterThan(0);
  });

  it('refuses before the trust gate: an untrusted viewer gets schema_violation, not not_eligible', async () => {
    const { tokenOf } = await setup();
    const newbie = await tokenOf(VIEWER_IDS.newbie);
    const refused = await call({
      token: newbie,
      method: 'POST',
      path: '/board',
      body: { data: {} },
    });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ code: 'schema_violation', details: { pointer: '/body' } });
    // Control: a conforming body from the same viewer reaches the trust gate.
    const gated = await call({
      token: newbie,
      method: 'POST',
      path: '/board',
      body: { data: { body: 'ok' } },
    });
    expect(gated.status).toBe(403);
    expect(gated.body).toMatchObject({ code: 'not_eligible' });
  });
});

describe('content levels (app-blocks-shared-doc-levels): read gate and read-only metadata', () => {
  /** Set a document's rating directly: the rater (build 3) does not exist yet. */
  async function rate(appId: string, key: string, level: number, status: string) {
    await harness.raw(
      `UPDATE appdata.doc d SET level = $3, rating_status = $4, rated_at = now(),
         rated_version = d.version
       WHERE d.app_id = $1 AND d.ns = 'prod' AND d.coll = 'posts' AND d.key = $2`,
      [appId, key, level, status]
    );
  }
  async function stored(appId: string, key: string) {
    const [row] = await harness.raw(
      `SELECT d.level, d.rating_status FROM appdata.doc d
       WHERE d.app_id = $1 AND d.ns = 'prod' AND d.coll = 'posts' AND d.key = $2`,
      [appId, key]
    );
    return row;
  }
  const scopes = contract.defaultScopes;

  it('INVARIANT GUARD: flag off, a document read has exactly the fields it had before', async () => {
    const { A } = freshApps();
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes });
    expect(
      (await call({ token: v1, method: 'PUT', path: '/posts/p1', body: { data: { t: 1 } } })).status
    ).toBe(200);
    const v2 = await mint({ app: A, uid: VIEWER_IDS.v2, scopes });
    const got = await call({ token: v2, method: 'GET', path: '/posts/p1' });
    expect(got.status).toBe(200);
    expect(Object.keys(got.body as object).sort()).toEqual([
      'author',
      'createdAt',
      'data',
      'key',
      'updatedAt',
      'version',
    ]);
    expect(await stored(A.id, 'p1')).toEqual({ level: null, rating_status: null });
  });

  it('🔴 flag on: a write is pending, hidden from another viewer and shown to its author with read-only metadata', async () => {
    h.docLevels = true;
    const { A } = freshApps();
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes });
    const put = await call({
      token: v1,
      method: 'PUT',
      path: '/posts/p1',
      body: { data: { t: 1 } },
    });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ key: 'p1', version: 1, level: null, ratingStatus: 'pending' });
    const v2 = await mint({
      app: A,
      uid: VIEWER_IDS.v2,
      scopes,
      maxBrowsingLevel: 31,
      viewerBrowsingLevel: 31,
    });
    expect((await call({ token: v2, method: 'GET', path: '/posts/p1' })).status).toBe(404);
    expect((await call({ token: v2, method: 'GET', path: '/posts' })).body).toMatchObject({
      items: [],
    });
    const own = await call({ token: v1, method: 'GET', path: '/posts/p1' });
    expect(own.body).toMatchObject({ key: 'p1', level: null, ratingStatus: 'pending' });
  });

  it('🔴 flag on: the reader’s level is the token’s domain ceiling AND the viewer’s own level', async () => {
    h.docLevels = true;
    const { A } = freshApps();
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes });
    await call({ token: v1, method: 'PUT', path: '/posts/p13', body: { data: { t: 1 } } });
    await rate(A.id, 'p13', 2, 'rated'); // PG-13
    const read = async (maxBrowsingLevel: number, viewerBrowsingLevel?: number) =>
      call({
        token: await mint({
          app: A,
          uid: VIEWER_IDS.v2,
          scopes,
          maxBrowsingLevel,
          ...(viewerBrowsingLevel !== undefined ? { viewerBrowsingLevel } : {}),
        }),
        method: 'GET',
        path: '/posts/p13',
      });
    // A ceiling that admits PG-13 but a viewer who browses PG only: hidden.
    expect((await read(31, 1)).status).toBe(404);
    // No viewer claim: fails closed to PG.
    expect((await read(31)).status).toBe(404);
    // Both admit PG-13.
    const shown = await read(7, 3);
    expect(shown.status).toBe(200);
    expect(shown.body).toMatchObject({ level: 2, ratingStatus: 'rated' });
  });

  it('🔴 flag on: an author’s own rated document is capped by the token’s domain, not their setting', async () => {
    h.docLevels = true;
    const { A } = freshApps();
    const author = (maxBrowsingLevel: number, viewerBrowsingLevel: number) =>
      mint({ app: A, uid: VIEWER_IDS.v1, scopes, maxBrowsingLevel, viewerBrowsingLevel });
    await call({
      token: await author(31, 1),
      method: 'PUT',
      path: '/posts/mine-r',
      body: { data: { t: 1 } },
    });
    await rate(A.id, 'mine-r', 4, 'rated'); // R
    const read = async (max: number, own: number) =>
      (await call({ token: await author(max, own), method: 'GET', path: '/posts/mine-r' })).status;
    // Red domain, own setting PG only: shown.
    expect(await read(31, 1)).toBe(200);
    // SFW domain, own setting everything: hidden.
    expect(await read(3, 31)).toBe(404);
  });

  it('🔴 flag on: an app cannot write level or ratingStatus', async () => {
    h.docLevels = true;
    const { A } = freshApps();
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes });
    // Inside `data` they are the app's own fields: stored as data, never read as the rating.
    const put = await call({
      token: v1,
      method: 'PUT',
      path: '/posts/m1',
      body: { data: { level: 1, ratingStatus: 'rated' } },
    });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({
      data: { level: 1, ratingStatus: 'rated' },
      level: null,
      ratingStatus: 'pending',
    });
    expect(await stored(A.id, 'm1')).toEqual({ level: null, rating_status: 'pending' });
    // Beside `data` they are refused.
    for (const extra of [{ level: 1 }, { ratingStatus: 'rated' }]) {
      const r = await call({
        token: v1,
        method: 'PUT',
        path: '/posts/m1',
        body: { data: {}, ...extra },
      });
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ code: 'invalid_request' });
    }
    expect(await stored(A.id, 'm1')).toEqual({ level: null, rating_status: 'pending' });
    // And another viewer does not see it as rated.
    const v2 = await mint({
      app: A,
      uid: VIEWER_IDS.v2,
      scopes,
      maxBrowsingLevel: 31,
      viewerBrowsingLevel: 31,
    });
    expect((await call({ token: v2, method: 'GET', path: '/posts/m1' })).status).toBe(404);
  });
});

describe('per-app refusal attribution: which limit, for which app', () => {
  type Series = { labels: Record<string, string>; value: number };
  async function series(name: string): Promise<Series[]> {
    const metric = promClient.register.getSingleMetric(name) as
      | { get(): Promise<{ values: Series[] }> }
      | undefined;
    return metric ? (await metric.get()).values : [];
  }
  async function refusals(app: string, bucket: string): Promise<number> {
    const values = await series('civitai_app_block_rate_limit_refusals_total');
    return (
      values.find(
        (v) =>
          v.labels.app_block_id === app &&
          v.labels.surface === 'doc_store' &&
          v.labels.bucket === bucket
      )?.value ?? 0
    );
  }
  async function conflicts(app: string): Promise<number> {
    // Folded into the refusal counter: {surface="doc_store", bucket="version_conflict"}.
    return refusals(app, 'version_conflict');
  }
  function refusalLogs() {
    return loggingMock.logToAxiom.mock.calls
      .map(([data]) => data as Record<string, unknown>)
      .filter((d) => d.name === 'app-blocks-rate-limit-refusal');
  }

  // Every case mints fresh app ids (`freshApps`), so no case shares a log-throttle key with
  // another and no reset is needed.
  beforeEach(() => {
    loggingMock.logToAxiom.mockClear();
  });

  it('a read refusal is counted under {app, doc_store, read}, and only for that app', async () => {
    const { A, B } = freshApps();
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const beforeA = await refusals(A.id, 'read');
    const beforeB = await refusals(B.id, 'read');
    for (let i = 0; i < DOC_STORE_READ_RATE_LIMIT_MAX; i++) {
      await call({ token: v1, method: 'GET', path: '/posts/x' });
    }
    expect(await refusals(A.id, 'read')).toBe(beforeA);
    expect((await call({ token: v1, method: 'GET', path: '/posts/x' })).status).toBe(429);
    expect((await call({ token: v1, method: 'GET', path: '/posts/x' })).status).toBe(429);

    expect((await refusals(A.id, 'read')) - beforeA).toBe(2);
    expect((await refusals(B.id, 'read')) - beforeB).toBe(0);
    // ONE log line for the two refusals (the throttle), naming app, bucket, viewer and status.
    const logs = refusalLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      appBlockId: A.id,
      surface: 'doc_store',
      bucket: 'read',
      endpoint: 'storage_read',
      status: 429,
      retryAfter: 60,
      userId: VIEWER_IDS.v1,
      suppressed: 0,
    });
  });

  it('a private write refusal is {doc_store, write}; a shared-write burst refusal is {doc_store, shared-write}', async () => {
    const { A } = freshApps();
    h.store = createDocStore({ db: harness.db, limits: DEFAULT_DOC_STORE_LIMITS });
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const v2 = await mint({ app: A, uid: VIEWER_IDS.v2, scopes: contract.defaultScopes });
    const before = {
      write: await refusals(A.id, 'write'),
      shared: await refusals(A.id, 'shared-write'),
    };
    for (let i = 0; i < 30; i++) {
      await call({ token: v1, method: 'PUT', path: `/posts/s${i}`, body: { data: {} } });
    }
    expect(
      (await call({ token: v1, method: 'PUT', path: '/posts/s30', body: { data: {} } })).status
    ).toBe(429);
    for (let i = 0; i < 120; i++) {
      await call({ token: v2, method: 'PUT', path: '/prefs/same', body: { data: { i } } });
    }
    expect(
      (await call({ token: v2, method: 'PUT', path: '/prefs/same', body: { data: {} } })).status
    ).toBe(429);

    expect((await refusals(A.id, 'shared-write')) - before.shared).toBe(1);
    expect((await refusals(A.id, 'write')) - before.write).toBe(1);
  });

  it('a shared write refused by the rejection allowance is labelled with the bucket the app is told: shared-write', async () => {
    const { A } = freshApps();
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const v2 = await mint({ app: A, uid: VIEWER_IDS.v2, scopes: contract.defaultScopes });
    expect(
      (await call({ token: v1, method: 'PUT', path: '/posts/owned', body: { data: {} } })).status
    ).toBe(200);
    // not_author lands after the reservation: each is charged to the rejection allowance (10).
    for (let i = 0; i < 10; i++) {
      await call({ token: v2, method: 'PUT', path: '/posts/owned', body: { data: {} } });
    }
    const before = await refusals(A.id, 'shared-write');
    const refused = await call({
      token: v2,
      method: 'PUT',
      path: '/posts/other',
      body: { data: {} },
    });
    expect(refused.body).toMatchObject({
      code: 'rate_limited',
      details: { bucket: 'shared-write' },
    });
    expect((await refusals(A.id, 'shared-write')) - before).toBe(1);
  });

  it('a 409 version_conflict is one {app, doc_store, version_conflict} refusal, with its log line', async () => {
    const { A, B } = freshApps();
    const v1 = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const beforeA = await conflicts(A.id);
    const beforeB = await conflicts(B.id);
    expect(
      (await call({ token: v1, method: 'PUT', path: '/prefs/v', body: { data: {} } })).status
    ).toBe(200);
    const stale = await call({
      token: v1,
      method: 'PUT',
      path: '/prefs/v',
      body: { data: {}, ifVersion: 7 },
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'version_conflict' });

    expect((await conflicts(A.id)) - beforeA).toBe(1);
    expect((await conflicts(B.id)) - beforeB).toBe(0);
    const logs = refusalLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      appBlockId: A.id,
      surface: 'doc_store',
      bucket: 'version_conflict',
      endpoint: 'storage_write',
      status: 409,
      userId: VIEWER_IDS.v1,
    });
  });
});

describe('orchestrator media links in shared data are refused in every moderation mode', () => {
  const BLOB =
    'https://orchestration.civitai.com/v2/consumer/blobs/ABC123DEF.png?sig=s1&exp=2099-01-01';
  const PUBLIC = 'https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/abc-123/width=450/1.jpeg';

  const CONTENT_REDIRECT = 'https://orchestration-new.civitai.com/v2/consumer/blobs/content/Tk9x2Q';

  async function put(data: Record<string, unknown>, key = 'p1') {
    const { A } = freshApps();
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    return call({ token: t, method: 'PUT', path: `/posts/${key}`, body: { data } });
  }

  it.each(['off', 'shadow', 'enforce'] as const)(
    'a consumer-blob url is refused (%s)',
    async (mode) => {
      h.moderationMode = mode;
      const r = await put({ caption: 'mine', img: BLOB });
      expect(r.status).toBe(422);
      expect(r.body).toMatchObject({ code: 'content_rejected' });
      expect((r.body as { details: unknown }).details).toEqual({
        category: 'link',
        field: 'data.img',
        fieldKind: 'value',
      });
      expect(JSON.stringify(r.body)).not.toContain('ABC123DEF');
    }
  );

  it.each(['off', 'shadow', 'enforce'] as const)(
    'a resolved blob content redirect url is refused (%s)',
    async (mode) => {
      h.moderationMode = mode;
      const r = await put({ img: CONTENT_REDIRECT });
      expect(r.status).toBe(422);
      expect((r.body as { details: unknown }).details).toMatchObject({
        category: 'link',
        field: 'data.img',
      });
    }
  );

  it('a percent-encoded orchestrator link is refused', async () => {
    h.moderationMode = 'off';
    const r = await put({ img: encodeURIComponent(BLOB) });
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'content_rejected' });
  });

  it('a create carrying a consumer-blob url is refused', async () => {
    h.moderationMode = 'off';
    const { A } = freshApps();
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const r = await call({
      token: t,
      method: 'POST',
      path: '/posts',
      body: { data: { img: BLOB } },
    });
    expect(r.status).toBe(422);
    expect((r.body as { details: unknown }).details).toMatchObject({
      category: 'link',
      field: 'data.img',
    });
  });

  it.each([
    ['a document key', 'PUT', '/posts/orchestration.civitai.com', { data: { caption: 'fine' } }],
    ['a key in another collection', 'PUT', '/notes/orchestration.civitai.com', { data: {} }],
  ] as const)('an orchestrator host as %s is refused', async (_label, method, path, body) => {
    h.moderationMode = 'off';
    const { A } = freshApps();
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const r = await call({ token: t, method, path, ...(body ? { body } : {}) });
    expect(r.status).toBe(422);
    expect((r.body as { details: unknown }).details).toMatchObject({
      category: 'link',
      field: 'key',
    });
  });

  it('a refused write stores nothing', async () => {
    h.moderationMode = 'off';
    const { A } = freshApps();
    const t = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    const r = await call({
      token: t,
      method: 'PUT',
      path: '/posts/p9',
      body: { data: { img: BLOB } },
    });
    expect(r.status).toBe(422);
    expect((await call({ token: t, method: 'GET', path: '/posts/p9' })).status).toBe(404);
  });

  it.each([
    ['tab', 'https://orches\ttration.civitai.com/x'],
    ['newline', 'https://orchestration.civitai\n.com/x'],
    ['carriage return', 'https://orchestration.civi\rtai.com/x'],
  ])('a host split by a %s is refused', async (_label, url) => {
    h.moderationMode = 'off';
    const r = await put({ img: url });
    expect(r.status).toBe(422);
    expect((r.body as { details: unknown }).details).toMatchObject({ category: 'link' });
  });

  it('a link in a document too large for the leaf walk is still refused', async () => {
    h.moderationMode = 'off';
    const pad = Array.from({ length: 1200 }, (_, i) => `p${i}`);
    const r = await put({ pad, img: 'https://orchestration.civitai\n.com/x' });
    expect(r.status).toBe(422);
    expect((r.body as { details: unknown }).details).toMatchObject({ category: 'link' });
  });

  it('names the nested field that holds the link', async () => {
    h.moderationMode = 'off';
    const r = await put({ a: 'ok', b: { c: BLOB } });
    expect((r.body as { details: unknown }).details).toMatchObject({ field: 'data.b.c' });
  });

  it('enforce: a minor hit in the same write still takes precedence over the link', async () => {
    h.moderationMode = 'enforce';
    const r = await put({ t: 'contract-minor-term', img: BLOB });
    expect(r.status).toBe(422);
    expect((r.body as { details: unknown }).details).toMatchObject({ field: 'data.t' });
    expect((r.body as { details: { category: string } }).details.category).not.toBe('link');
  });

  it('a public image url saves', async () => {
    h.moderationMode = 'off';
    expect((await put({ img: PUBLIC })).status).toBe(200);
  });

  it('plain text saves', async () => {
    h.moderationMode = 'off';
    expect((await put({ caption: 'a cat on a windowsill' })).status).toBe(200);
  });
});

describe('the app-data shadow read: handed each list after the response, never able to change it', () => {
  /** An App Block token's claims, as `withBlockScope` resolves them (no hub jti, no `dev`). */
  const blockClaims = (app: AppRow, uid: number): BlockTokenClaims => {
    const iat = Math.floor(Date.now() / 1000);
    return {
      iss: 'civitai',
      aud: 'civitai-app-block',
      sub: `user:${uid}`,
      iat,
      exp: iat + 900,
      jti: 'shadow-read-jti-5150',
      blockId: app.blockId,
      appId: app.appId,
      appBlockId: app.id,
      blockInstanceId: `bki_${app.id}`,
      ctx: {},
      scopes: contract.defaultScopes,
      maxBrowsingLevel: 1,
    };
  };

  async function twoPrivateDocs(manifest: unknown = MANIFEST) {
    const { A } = freshApps('approved', manifest);
    const token = await mint({ app: A, uid: VIEWER_IDS.v1, scopes: contract.defaultScopes });
    for (const [key, n] of [
      ['k1', 'shadow-doc-3a1'],
      ['k2', 'shadow-doc-7f9'],
    ]) {
      const put = await call({
        token,
        method: 'PUT',
        path: `/prefs/${key}`,
        body: { data: { n } },
      });
      expect(put.status).toBe(200);
    }
    return { A, token, claims: blockClaims(A, VIEWER_IDS.v1) };
  }

  it('a list hands the shadow the served answer and what it decides on; a document read does not', async () => {
    const { A, token, claims } = await twoPrivateDocs();
    const seen: AppDataShadowInput[] = [];
    const deps: StorageApiDeps = { store: () => h.store, shadow: (input) => seen.push(input) };
    const list = await call({
      token,
      claims,
      deps,
      method: 'GET',
      path: '/prefs',
      query: { limit: '50' },
    });
    expect(list.status).toBe(200);
    expect((list.body as { items: unknown[] }).items).toHaveLength(2);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      authorization: `Bearer ${token}`,
      own: true,
      published: true,
      tokenKind: 'app',
      signedIn: true,
      visibility: 'private',
      queryKeys: ['limit'],
      appBlockId: A.id,
      blockId: A.blockId,
      collection: 'prefs',
    });
    expect(seen[0].served).toEqual(list.body);
    // `from` naming the app itself is its own read too.
    await call({ token, claims, deps, method: 'GET', path: '/prefs', query: { from: A.blockId } });
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ own: true, queryKeys: [], keyPrefix: undefined });
    // A key prefix is handed on with its value, and the served answer is the filtered one.
    const prefixed = await call({
      token,
      claims,
      deps,
      method: 'GET',
      path: '/prefs',
      query: { keyPrefix: 'k2' },
    });
    expect(prefixed.status).toBe(200);
    expect(seen).toHaveLength(3);
    expect(seen[2]).toMatchObject({ queryKeys: ['keyPrefix'], keyPrefix: 'k2' });
    expect(seen[2].served.items.map((d) => d.key)).toEqual(['k2']);
    const doc = await call({ token, claims, deps, method: 'GET', path: '/prefs/k1' });
    expect(doc.status).toBe(200);
    expect(seen).toHaveLength(3);
  });

  /** The contract manifest with a `readHook` declared on `collection`. */
  const readHookedOn = (collection: string) => ({
    ...MANIFEST,
    storage: {
      ...contract.storage,
      collections: {
        ...contract.storage.collections,
        [collection]: {
          ...(contract.storage.collections[collection] as Record<string, unknown>),
          readHook: { file: 'hooks/prefs-view.js', sha256: '7d'.repeat(32) },
        },
      },
    },
  });

  // A SERVED (200) list of a read-hooked collection never reaching the shadow needs a read runner,
  // which this file has none of: that case is `doc-store-api.hooks.test.ts` ("the app-data
  // shadow is skipped for a read-hooked list"). Here the hook cannot run, so the read fails closed.
  it('a list of a read-hooked collection with no read runner fails closed, and the shadow is handed nothing', async () => {
    const { token, claims } = await twoPrivateDocs(readHookedOn('prefs'));
    const seen: AppDataShadowInput[] = [];
    const list = await call({
      token,
      claims,
      deps: { store: () => h.store, shadow: (input) => seen.push(input) },
      method: 'GET',
      path: '/prefs',
    });
    expect(list.status).toBe(503);
    expect((list.body as { code: string }).code).toBe('hook_unavailable');
    expect(seen).toHaveLength(0);
  });

  it('control: a readHook on ANOTHER collection still hands this list to the shadow', async () => {
    const other = Object.keys(contract.storage.collections).find((c) => c !== 'prefs') as string;
    const { token, claims } = await twoPrivateDocs(readHookedOn(other));
    const seen: AppDataShadowInput[] = [];
    const list = await call({
      token,
      claims,
      deps: { store: () => h.store, shadow: (input) => seen.push(input) },
      method: 'GET',
      path: '/prefs',
    });
    expect(list.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ collection: 'prefs' });
  });

  it('🔴 a shadow that throws, or never settles, leaves the list exactly as it is without one', async () => {
    const { token, claims } = await twoPrivateDocs();
    const list = (shadow: StorageApiDeps['shadow']) =>
      call({
        token,
        claims,
        deps: { store: () => h.store, shadow },
        method: 'GET',
        path: '/prefs',
      });
    const plain = await list(() => undefined);
    expect(plain.status).toBe(200);
    expect((plain.body as { items: unknown[] }).items).toHaveLength(2);
    const throwing = await list(() => {
      throw new Error('shadow exploded');
    });
    expect(throwing.status).toBe(200);
    expect(throwing.body).toEqual(plain.body);
    const hanging = await list(() => {
      void new Promise<never>(() => undefined);
    });
    expect(hanging.status).toBe(200);
    expect(hanging.body).toEqual(plain.body);
  });
});

// ---------------------------------------------------------------------------
// VIEWER-KEYED DOCUMENTS (docs/app-storage-generic-core.md, "Viewer-keyed documents"): `keyedBy`
// collections and the `/:c/@me[/:parent]` routes, end to end through this file's harness. The
// fixtures are pairwise distinct: two viewers whose ids appear nowhere else, parents that are not
// prefixes of each other, collections whose names match no parent.
// ---------------------------------------------------------------------------

const VK_SCOPES = ['apps:storage', 'apps:storage:publish'];
const VK_SECRET = 'viewer-keyed-test-secret-5f0c9a7e2b';
const VK_OPEN_FLAG = 'app-blocks-storage-viewer-keyed-open';
const VK_P1 = '01JD3Q8M5Z4X2V7K9C6B1N0RTA';
const VK_P2 = 'record-two';
const VK_DIGEST = /^[a-z2-7]{26}$/;
const VK_MANIFEST = {
  scopes: VK_SCOPES,
  storage: {
    collections: {
      votes: { visibility: 'shared', write: 'own', keyedBy: 'parent+viewer' },
      likes: { visibility: 'shared', write: 'own', keyedBy: 'viewer' },
      clips: { visibility: 'shared', write: 'own', keyedBy: 'author', showAuthor: true },
      takes: { visibility: 'shared', write: 'own', keyedBy: 'author', showAuthor: true },
      records: { visibility: 'shared', write: 'own' },
      drafts: { visibility: 'private' },
      plays: { visibility: 'shared', write: 'none', counters: ['plays'] },
    },
  },
};
type VkDoc = { key: string; data: Record<string, unknown>; version: number };

const vkApp = () => freshApps('approved', VK_MANIFEST).A;
const vkMint = (app: AppRow, uid: number | null) => mint({ app, uid, scopes: VK_SCOPES });
const vkCall = (
  token: string,
  method: string,
  segments: string[],
  opts: { body?: unknown; query?: Record<string, string> } = {}
) => call({ token, method, path: `/${segments.join('/')}`, body: opts.body, query: opts.query });
const vkMe = (coll: string, parent?: string) =>
  parent === undefined ? [coll, '@me'] : [coll, '@me', parent];
const vkPutMine = (
  t: string,
  coll: string,
  parent: string | undefined,
  data: object,
  ifVersion?: number
) =>
  vkCall(t, 'PUT', vkMe(coll, parent), {
    body: ifVersion === undefined ? { data } : { data, ifVersion },
  });
const vkGetMine = (t: string, coll: string, parent?: string) =>
  vkCall(t, 'GET', vkMe(coll, parent));
const vkDeleteMine = (t: string, coll: string, parent?: string) =>
  vkCall(t, 'DELETE', vkMe(coll, parent));
async function vkOk(p: Promise<Reply>, status = 200): Promise<Reply> {
  const r = await p;
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r;
}
async function vkRefused(p: Promise<Reply>, status: number, code: string, reason?: string) {
  const r = await p;
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  expect(r.body).toMatchObject({ code, ...(reason ? { details: { reason } } : {}) });
  return r;
}
/** Every stored shared row of a collection: key, data, version, author. */
const vkRows = (app: AppRow, coll: string) =>
  harness.raw(
    `SELECT key, data, version::int AS version, author_uid::int AS author_uid
       FROM appdata.doc WHERE app_id = $1 AND ns = 'prod' AND coll = $2 AND scope_uid = 0
       ORDER BY key`,
    [app.id, coll]
  );
/** Every (entityId, context) the viewer-keyed switch was evaluated with. */
const vkOpenEvaluations = () =>
  h.isFlipt.mock.calls
    .filter(([flag]) => flag === VK_OPEN_FLAG)
    .map(([, entityId, context]) => ({ entityId, context }));
/** Every key handed to the key scan since the case began. */
async function vkKeyScans(): Promise<string[]> {
  const m = await import('~/server/services/apps/shared-data-moderation');
  return vi.mocked(m.scanCounterKey).mock.calls.map((c) => c[0]);
}

describe('viewer-keyed documents', () => {
  let VK_V1 = 0;
  let VK_V2 = 0;
  beforeEach(async () => {
    VK_V1 = VIEWER_IDS.v1;
    VK_V2 = VIEWER_IDS.v2;
    h.vkOpen = new Map([
      ['votes', true],
      ['likes', true],
      ['clips', true],
      ['takes', true],
    ]);
    h.isFlipt.mockClear();
    const m = await import('~/server/services/apps/shared-data-moderation');
    vi.mocked(m.scanCounterKey).mockClear();
    envMock.set({ APP_STORAGE_VIEWER_KEY_SECRET: VK_SECRET });
  });
  afterEach(() => {
    h.vkOpen = new Map();
    envMock.set({ APP_STORAGE_VIEWER_KEY_SECRET: undefined });
  });

  describe('parent+viewer: one document per viewer per parent', () => {
    it('🔴 two viewers on one parent get different keys, and neither can touch the other’s', async () => {
      const A = vkApp();
      const [t1, t2] = [await vkMint(A, VK_V1), await vkMint(A, VK_V2)];
      const mine1 = (await vkOk(vkPutMine(t1, 'votes', VK_P1, { value: 1 }))).body as VkDoc;
      const mine2 = (await vkOk(vkPutMine(t2, 'votes', VK_P1, { value: -1 }))).body as VkDoc;
      expect(mine1.key.startsWith(`${VK_P1}:`)).toBe(true);
      expect(mine2.key.startsWith(`${VK_P1}:`)).toBe(true);
      expect(mine1.key.slice(VK_P1.length + 1)).toMatch(VK_DIGEST);
      expect(mine2.key.slice(VK_P1.length + 1)).toMatch(VK_DIGEST);
      expect(mine1.key).not.toBe(mine2.key);
      // No response carries a numeric user id: the key is a digest of it.
      for (const uid of [VK_V1, VK_V2])
        expect(JSON.stringify([mine1, mine2])).not.toContain(String(uid));

      // Each `@me` reaches only its own viewer's document.
      expect(((await vkOk(vkGetMine(t1, 'votes', VK_P1))).body as VkDoc).data).toEqual({
        value: 1,
      });
      expect(((await vkOk(vkGetMine(t2, 'votes', VK_P1))).body as VkDoc).data).toEqual({
        value: -1,
      });

      // Viewer 2 cannot reach viewer 1's document by its key: writes by key are refused outright.
      await vkRefused(
        vkCall(t2, 'PUT', ['votes', mine1.key], { body: { data: { value: -1 } } }),
        400,
        'invalid_request',
        'viewer_keyed'
      );
      await vkRefused(
        vkCall(t2, 'DELETE', ['votes', mine1.key]),
        400,
        'invalid_request',
        'viewer_keyed'
      );

      // Viewer 2 deleting their own leaves viewer 1's.
      expect((await vkOk(vkDeleteMine(t2, 'votes', VK_P1))).body).toEqual({ deleted: true });
      await vkRefused(vkGetMine(t2, 'votes', VK_P1), 404, 'not_found');
      expect(await vkRows(A, 'votes')).toEqual([
        { key: mine1.key, data: { value: 1 }, version: 1, author_uid: VK_V1 },
      ]);
    });

    it('the same viewer and parent address one stable document; ifVersion applies as to a put', async () => {
      const A = vkApp();
      const t1 = await vkMint(A, VK_V1);
      const first = (await vkOk(vkPutMine(t1, 'votes', VK_P1, { value: 1 }))).body as VkDoc;
      const again = (await vkOk(vkPutMine(t1, 'votes', VK_P1, { value: 0 }))).body as VkDoc;
      expect(again.key).toBe(first.key);
      expect(again.version).toBe(2);
      // A second token for the same viewer derives the same key.
      const fresh = (await vkOk(vkGetMine(await vkMint(A, VK_V1), 'votes', VK_P1))).body as VkDoc;
      expect(fresh).toMatchObject({ key: first.key, data: { value: 0 }, version: 2 });
      await vkRefused(vkPutMine(t1, 'votes', VK_P1, { value: 1 }, 0), 409, 'version_conflict');
      // Another parent is another document.
      const other = (await vkOk(vkPutMine(t1, 'votes', VK_P2, { value: 1 }))).body as VkDoc;
      expect(other.key.startsWith(`${VK_P2}:`)).toBe(true);
      expect((await vkRows(A, 'votes')).map((r) => r.key).sort()).toEqual(
        [first.key, other.key].sort()
      );
    });

    it('keyPrefix=<parent>: lists exactly one parent’s documents, author=me the viewer’s own', async () => {
      const A = vkApp();
      const [t1, t2] = [await vkMint(A, VK_V1), await vkMint(A, VK_V2)];
      const a = (await vkOk(vkPutMine(t1, 'votes', VK_P1, { value: 1 }))).body as VkDoc;
      const b = (await vkOk(vkPutMine(t2, 'votes', VK_P1, { value: 1 }))).body as VkDoc;
      const c = (await vkOk(vkPutMine(t1, 'votes', VK_P2, { value: -1 }))).body as VkDoc;
      const keysOf = (r: Reply) => (r.body as { items: VkDoc[] }).items.map((d) => d.key).sort();
      const byParent = await vkOk(
        vkCall(await vkMint(A, null), 'GET', ['votes'], { query: { keyPrefix: `${VK_P1}:` } })
      );
      expect(keysOf(byParent)).toEqual([a.key, b.key].sort());
      const minePage = await vkOk(vkCall(t1, 'GET', ['votes'], { query: { author: 'me' } }));
      expect(keysOf(minePage)).toEqual([a.key, c.key].sort());
    });
  });

  describe('the parent grammar: [A-Za-z0-9._-]{1,96}, not only dots', () => {
    const at96 = `${'a1.B_-'.repeat(16)}`;
    it.each([
      ['one character', 'q'],
      ['a ULID', VK_P1],
      ['96 characters', at96],
      ['dots beside other characters', '.a.'],
    ])('accepted: %s', async (_label, parent) => {
      const A = vkApp();
      expect(parent.length).toBeLessThanOrEqual(96);
      await vkRefused(vkGetMine(await vkMint(A, VK_V1), 'votes', parent), 404, 'not_found');
    });

    it.each([
      ['97 characters', `${at96}z`],
      ['a colon (it would break keyPrefix=<parent>:)', 'a:b'],
      ['only dots', '..'],
      ['one dot', '.'],
      ['a space', 'a b'],
      ['non-ASCII', 'é'],
      ['an @', 'a@b'],
    ])('refused invalid_parent: %s', async (_label, parent) => {
      const A = vkApp();
      await vkRefused(
        vkGetMine(await vkMint(A, VK_V1), 'votes', parent),
        400,
        'invalid_request',
        'invalid_parent'
      );
    });

    it('a parent+viewer collection needs a parent; a viewer collection refuses one', async () => {
      const A = vkApp();
      const t1 = await vkMint(A, VK_V1);
      await vkRefused(vkGetMine(t1, 'votes'), 400, 'invalid_request', 'parent_required');
      await vkRefused(vkGetMine(t1, 'likes', VK_P1), 400, 'invalid_request', 'parent_not_allowed');
      await vkRefused(vkGetMine(t1, 'records'), 400, 'invalid_request', 'not_viewer_keyed');
    });
  });

  describe('author: any number of documents under the viewer’s own namespace', () => {
    const ns = (key: string) => key.slice(0, 26);

    it('🔴 a viewer writes only under their own namespace; anyone reads by the full key', async () => {
      const A = vkApp();
      const [t1, t2] = [await vkMint(A, VK_V1), await vkMint(A, VK_V2)];
      const a = (await vkOk(vkPutMine(t1, 'clips', 'slot:1', { v: 'a' }))).body as VkDoc;
      expect(ns(a.key)).toMatch(VK_DIGEST);
      expect(a.key).toBe(`${ns(a.key)}:slot:1`);

      // Viewer 2 naming the same key lands under viewer 2's namespace, never viewer 1's.
      const b = (await vkOk(vkPutMine(t2, 'clips', 'slot:1', { v: 'b' }))).body as VkDoc;
      expect(b.key).toBe(`${ns(b.key)}:slot:1`);
      expect(ns(b.key)).not.toBe(ns(a.key));

      // A write at viewer 1's full key is refused outright, create too: no squatting.
      await vkRefused(
        vkCall(t2, 'PUT', ['clips', `${ns(a.key)}:slot:2`], { body: { data: { v: 'squat' } } }),
        400,
        'invalid_request',
        'viewer_keyed'
      );
      await vkRefused(
        vkCall(t2, 'POST', ['clips'], { body: { data: { v: 'squat' } } }),
        400,
        'invalid_request',
        'viewer_keyed'
      );
      await vkRefused(
        vkCall(t2, 'DELETE', ['clips', a.key]),
        400,
        'invalid_request',
        'viewer_keyed'
      );

      // Viewer 2 (and anyone) reads viewer 1's document by its full key, and lists by namespace.
      expect(((await vkOk(vkCall(t2, 'GET', ['clips', a.key]))).body as VkDoc).data).toEqual({
        v: 'a',
      });
      const listed = (
        await vkOk(vkCall(t2, 'GET', ['clips'], { query: { keyPrefix: `${ns(a.key)}:` } }))
      ).body as { items: VkDoc[] };
      expect(listed.items.map((d) => d.key)).toEqual([a.key]);

      expect(await vkRows(A, 'clips')).toEqual(
        [
          { key: a.key, data: { v: 'a' }, version: 1, author_uid: VK_V1 },
          { key: b.key, data: { v: 'b' }, version: 1, author_uid: VK_V2 },
        ].sort((x, y) => (x.key < y.key ? -1 : 1))
      );
    });

    it('one namespace per viewer across the app’s author collections; many keys each', async () => {
      const A = vkApp();
      const t1 = await vkMint(A, VK_V1);
      const c1 = (await vkOk(vkPutMine(t1, 'clips', 'one', { v: 1 }))).body as VkDoc;
      const c2 = (await vkOk(vkPutMine(t1, 'clips', 'two', { v: 2 }))).body as VkDoc;
      const t = (await vkOk(vkPutMine(t1, 'takes', 'one', { v: 3 }))).body as VkDoc;
      expect(new Set([ns(c1.key), ns(c2.key), ns(t.key)]).size).toBe(1);
      expect(c1.key).not.toBe(c2.key);
      expect(JSON.stringify([c1, c2, t])).not.toContain(String(VK_V1));
    });

    it('🔴 the namespace is exactly 26 characters written first, so ":" in a client key cannot forge one', async () => {
      const A = vkApp();
      const [t1, t2] = [await vkMint(A, VK_V1), await vkMint(A, VK_V2)];
      const a = (await vkOk(vkPutMine(t1, 'clips', 'x:y', { v: 'a' }))).body as VkDoc;
      expect(a.key).toMatch(/^[a-z2-7]{26}:x:y$/);
      expect(a.key.indexOf(':')).toBe(26);
      const ns1 = a.key.slice(0, 26);

      // Viewer 2 names viewer 1's namespace inside its own client key: it lands under viewer 2's.
      const b = (await vkOk(vkPutMine(t2, 'clips', `${ns1}:x:y`, { v: 'b' }))).body as VkDoc;
      expect(b.key.indexOf(':')).toBe(26);
      expect(b.key.endsWith(`:${ns1}:x:y`)).toBe(true);
      expect(b.key.startsWith(`${ns1}:`)).toBe(false);

      const listed = (await vkOk(vkCall(t2, 'GET', ['clips'], { query: { keyPrefix: `${ns1}:` } })))
        .body as { items: VkDoc[] };
      expect(listed.items.map((d) => d.key)).toEqual([a.key]);
    });

    it('an author collection needs a key in the grammar', async () => {
      const A = vkApp();
      const t1 = await vkMint(A, VK_V1);
      await vkRefused(
        vkPutMine(t1, 'clips', undefined, { v: 1 }),
        400,
        'invalid_request',
        'key_required'
      );
      await vkRefused(
        vkPutMine(t1, 'clips', 'k'.repeat(102), { v: 1 }),
        400,
        'invalid_request',
        'invalid_key'
      );
      await vkOk(vkPutMine(t1, 'clips', 'k'.repeat(101), { v: 1 }));
      for (const bad of ['...', 'a b', 'a!b', 'é']) {
        await vkRefused(
          vkPutMine(t1, 'clips', bad, { v: 1 }),
          400,
          'invalid_request',
          'invalid_key'
        );
      }
      await vkRefused(vkGetMine(t1, 'clips'), 400, 'invalid_request', 'key_required');
      await vkRefused(vkDeleteMine(t1, 'clips'), 400, 'invalid_request', 'key_required');
    });

    it('GET and DELETE @me/:key read and delete the viewer’s own document only', async () => {
      const A = vkApp();
      const [t1, t2] = [await vkMint(A, VK_V1), await vkMint(A, VK_V2)];
      const a = (await vkOk(vkPutMine(t1, 'clips', 'k:1', { v: 'a' }))).body as VkDoc;
      expect(((await vkOk(vkGetMine(t1, 'clips', 'k:1'))).body as VkDoc).key).toBe(a.key);
      // Viewer 2's @me/k:1 is viewer 2's own (absent) document, never viewer 1's.
      await vkRefused(vkGetMine(t2, 'clips', 'k:1'), 404, 'not_found');
      expect((await vkOk(vkDeleteMine(t2, 'clips', 'k:1'))).body).toMatchObject({ deleted: false });
      expect((await vkOk(vkDeleteMine(t1, 'clips', 'k:1'))).body).toMatchObject({ deleted: true });
      await vkRefused(vkGetMine(t1, 'clips', 'k:1'), 404, 'not_found');
      expect(await vkRows(A, 'clips')).toEqual([]);
    });
  });

  describe('keyedBy viewer: one document per viewer', () => {
    it('the key is the bare digest, distinct per viewer', async () => {
      const A = vkApp();
      const k1 = (
        (await vkOk(vkPutMine(await vkMint(A, VK_V1), 'likes', undefined, { on: true })))
          .body as VkDoc
      ).key;
      const k2 = (
        (await vkOk(vkPutMine(await vkMint(A, VK_V2), 'likes', undefined, { on: true })))
          .body as VkDoc
      ).key;
      expect(k1).toMatch(VK_DIGEST);
      expect(k2).toMatch(VK_DIGEST);
      expect(k1).not.toBe(k2);
    });
  });

  describe('refusals', () => {
    it('🔴 anonymous: every @me op, reads included, is 401 sign_in_required; reads by key and list stay open', async () => {
      const A = vkApp();
      const mine = (await vkOk(vkPutMine(await vkMint(A, VK_V1), 'votes', VK_P1, { value: 1 })))
        .body as VkDoc;
      const anon = await vkMint(A, null);
      for (const r of [
        vkGetMine(anon, 'votes', VK_P1),
        vkPutMine(anon, 'votes', VK_P1, { value: 1 }),
        vkDeleteMine(anon, 'votes', VK_P1),
        vkGetMine(anon, 'likes'),
        vkPutMine(anon, 'likes', undefined, { on: true }),
      ]) {
        await vkRefused(r, 401, 'sign_in_required');
      }
      expect(((await vkOk(vkCall(anon, 'GET', ['votes', mine.key]))).body as VkDoc).key).toBe(
        mine.key
      );
      await vkOk(vkCall(anon, 'GET', ['votes']));
    });

    it('🔴 a raw-key create, put or delete on a viewer-keyed collection is 400 viewer_keyed; a plain collection is unaffected', async () => {
      const A = vkApp();
      const t1 = await vkMint(A, VK_V1);
      const raw = `${VK_P1}:${'a'.repeat(26)}`;
      await vkRefused(
        vkCall(t1, 'POST', ['votes'], { body: { data: { value: 1 } } }),
        400,
        'invalid_request',
        'viewer_keyed'
      );
      await vkRefused(
        vkCall(t1, 'PUT', ['votes', raw], { body: { data: { value: 1 } } }),
        400,
        'invalid_request',
        'viewer_keyed'
      );
      await vkRefused(vkCall(t1, 'DELETE', ['votes', raw]), 400, 'invalid_request', 'viewer_keyed');
      expect(await vkRows(A, 'votes')).toEqual([]);
      // Control: the same put on a collection without keyedBy writes.
      await vkOk(vkCall(t1, 'PUT', ['records', raw], { body: { data: { value: 1 } } }));
    });

    it('🔴 a declared write:"none" collection is read-only to every viewer document write (write_policy)', async () => {
      const A = vkApp();
      const t1 = await vkMint(A, VK_V1);
      await vkRefused(vkCall(t1, 'POST', ['plays'], { body: { data: {} } }), 403, 'write_policy');
      await vkRefused(
        vkCall(t1, 'PUT', ['plays', 'item-1'], { body: { data: {} } }),
        403,
        'write_policy'
      );
      await vkRefused(vkCall(t1, 'DELETE', ['plays', 'item-1']), 403, 'write_policy');
      expect(await vkRows(A, 'plays')).toEqual([]);
    });

    it('🔴 the derivation secret unset or blank: every @me op answers 503, nothing is written', async () => {
      const A = vkApp();
      const t1 = await vkMint(A, VK_V1);
      for (const value of [undefined, '   ']) {
        envMock.set({ APP_STORAGE_VIEWER_KEY_SECRET: value });
        await vkRefused(vkGetMine(t1, 'votes', VK_P1), 503, 'service_unavailable');
        await vkRefused(vkPutMine(t1, 'votes', VK_P1, { value: 1 }), 503, 'service_unavailable');
        await vkRefused(
          vkPutMine(t1, 'likes', undefined, { on: true }),
          503,
          'service_unavailable'
        );
        // GET / folds the secret in: with both switches open, neither collection reports open.
        const unset = (await vkOk(vkCall(t1, 'GET', []))).body as {
          collections: Record<string, Record<string, unknown>>;
        };
        expect([unset.collections.votes.open, unset.collections.likes.open]).toEqual([
          false,
          false,
        ]);
      }
      expect(await vkRows(A, 'votes')).toEqual([]);
      expect(await vkRows(A, 'likes')).toEqual([]);
      // Positive control: the same calls succeed, and GET / says open, once it is set.
      envMock.set({ APP_STORAGE_VIEWER_KEY_SECRET: VK_SECRET });
      await vkOk(vkPutMine(t1, 'votes', VK_P1, { value: 1 }));
      const info = (await vkOk(vkCall(t1, 'GET', []))).body as {
        collections: Record<string, Record<string, unknown>>;
      };
      expect([info.collections.votes.open, info.collections.likes.open]).toEqual([true, true]);
    });
  });

  describe('the per-collection switch', () => {
    it('🔴 a development namespace is always open: the closed switch is never evaluated there', async () => {
      h.vkOpen.set('votes', false);
      const A = vkApp();
      const dev = await mintDevReal(A, VK_V1, VK_SCOPES);
      const mine = (await vkOk(vkPutMine(dev, 'votes', VK_P1, { value: 1 }))).body as VkDoc;
      expect(mine.key.startsWith(`${VK_P1}:`)).toBe(true);
      await vkOk(vkDeleteMine(dev, 'votes', VK_P1));
      expect(vkOpenEvaluations()).toEqual([]);
      // Positive control: the same write with a production token is refused, and evaluated.
      await vkRefused(
        vkPutMine(await vkMint(A, VK_V1), 'votes', VK_P1, { value: 1 }),
        403,
        'write_policy',
        'viewer_keyed_closed'
      );
      expect(vkOpenEvaluations()).toEqual([{ entityId: A.id, context: { collection: 'votes' } }]);
    });

    it('🔴 closed: @me writes are 403 write_policy, reads work, and GET / says open: false', async () => {
      h.vkOpen.set('votes', false);
      const A = vkApp();
      const t1 = await vkMint(A, VK_V1);
      await vkRefused(
        vkPutMine(t1, 'votes', VK_P1, { value: 1 }),
        403,
        'write_policy',
        'viewer_keyed_closed'
      );
      await vkRefused(vkDeleteMine(t1, 'votes', VK_P1), 403, 'write_policy', 'viewer_keyed_closed');
      await vkRefused(vkGetMine(t1, 'votes', VK_P1), 404, 'not_found');
      expect(await vkRows(A, 'votes')).toEqual([]);
      // Evaluated for this app and this collection.
      expect(vkOpenEvaluations()).toContainEqual({
        entityId: A.id,
        context: { collection: 'votes' },
      });

      const info = (await vkOk(vkCall(t1, 'GET', []))).body as {
        collections: Record<string, Record<string, unknown>>;
      };
      expect(info.collections.votes).toMatchObject({ keyedBy: 'parent+viewer', open: false });
      expect(info.collections.likes).toMatchObject({ keyedBy: 'viewer', open: true });
      expect(info.collections.records).not.toHaveProperty('keyedBy');
      expect(info.collections.records).not.toHaveProperty('open');

      // Another collection's switch is its own: likes is open.
      await vkOk(vkPutMine(t1, 'likes', undefined, { on: true }));
      // Opened: the same write lands.
      h.vkOpen.set('votes', true);
      await vkOk(vkPutMine(t1, 'votes', VK_P1, { value: 1 }));
    });
  });

  describe('platform policies on @me writes', () => {
    it('🔴 the content scan sees the PARENT, never the derived key', async () => {
      const A = vkApp();
      const t1 = await vkMint(A, VK_V1);
      await vkOk(vkPutMine(t1, 'votes', VK_P1, { value: 1 }));
      expect(await vkKeyScans()).toEqual([VK_P1]);
      // keyedBy viewer has no parent: no key is scanned at all.
      await vkOk(vkPutMine(t1, 'likes', undefined, { on: true }));
      expect(await vkKeyScans()).toEqual([VK_P1]);
      // A blocked parent is refused as a blocked key would be, and nothing is written.
      const r = await vkRefused(
        vkPutMine(t1, 'votes', 'contract-blocked-term', { value: 1 }),
        422,
        'content_rejected'
      );
      expect((r.body as { details: { field: string } }).details.field).toBe('key');
      expect((await vkRows(A, 'votes')).map((d) => String(d.key).split(':')[0])).toEqual([VK_P1]);
    });

    it('a blocked body is refused as on any shared put', async () => {
      const A = vkApp();
      await vkRefused(
        vkPutMine(await vkMint(A, VK_V1), 'votes', VK_P1, { text: 'contract-blocked-term' }),
        422,
        'content_rejected'
      );
      expect(await vkRows(A, 'votes')).toEqual([]);
    });
  });

  describe('🔴 no path writes a viewer-keyed collection at a key the client names', () => {
    it('the route: the removed publish and tally paths are no route on a viewer-keyed collection either', async () => {
      const A = vkApp();
      const t1 = await vkMint(A, VK_V1);
      const key = `${VK_P1}:${'b'.repeat(26)}`;
      await vkOk(vkCall(t1, 'PUT', ['drafts', key], { body: { data: { value: 1 } } }));
      for (const r of [
        vkCall(t1, 'POST', ['_publish', 'votes'], { body: { from: 'drafts', keys: [key] } }),
        vkCall(t1, 'POST', ['_unpublish', 'votes'], { body: { keys: [key] } }),
        vkCall(t1, 'PUT', ['votes', key, 'marks', 'vote']),
        vkCall(t1, 'POST', ['likes', key, 'counters', 'plays'], { body: { by: 1 } }),
      ]) {
        await vkRefused(r, 404, 'not_found');
      }
      // The tally PATCH: the path exists, the method does not.
      const patch = await vkCall(t1, 'PATCH', ['votes', key], { body: { $mark: 'vote' } });
      expect({
        status: patch.status,
        allow: patch.headers.allow,
        code: (patch.body as { code?: unknown }).code,
      }).toEqual({
        status: 405,
        allow: 'GET, PUT, DELETE',
        code: 'method_not_allowed',
      });
      expect(await vkRows(A, 'votes')).toEqual([]);
    });

    it('the store: a report stays possible on a viewer-keyed document', async () => {
      const A = vkApp();
      const ctx = { appId: A.id, ns: 'prod', viewerUid: VK_V1 };
      const keyed: DocCollection = {
        name: 'votes',
        config: {
          kind: 'docs',
          visibility: 'shared',
          write: 'own',
          counters: [],
          marks: [],
          indexes: new Map(),
          showAuthor: false,
          keyedBy: 'parent+viewer',
        },
      };
      const reasonOf = (p: Promise<unknown>) =>
        p.then(
          () => 'resolved',
          (e: { code?: string; details?: { reason?: string } }) => `${e.code}:${e.details?.reason}`
        );
      // It passes the collection checks and finds no document.
      const key = `${VK_P2}:${'c'.repeat(26)}`;
      expect(await reasonOf(liveStore.report(ctx, keyed, key))).toBe('not_found:undefined');
    });
  });
});

// ---------------------------------------------------------------------------
// Rollout step 5 (docs/app-storage-generic-core.md): marks, counters, their tallies, counter
// documents and server-side publish are REMOVED. Pinned here:
//   (a) no document reply carries `counters`, `marks` or `viewer`. `@civitai/sdk` 0.14 through
//       0.32 refuses such a reply (its `toDocument`, the same code in each of those releases,
//       ported below as `sdk030ToDocument`), which is why an app that declares storage cannot be
//       submitted or approved on one (`storage-sdk-floor.ts`). An info reply's collections carry
//       no `counters` or `marks` either (see (b));
//   (b) approved manifests that still DECLARE marks, counters or `write: "none"` (the shapes two
//       approved apps hold) keep parsing and serving: their plain documents work, the
//       declarations are inert, and `write: "none"` is read-only, never `own`;
//   (c) every removed route answers exactly as an unknown route does, with no deprecation
//       header, and writes nothing.
// ---------------------------------------------------------------------------

/**
 * A LITERAL PORT of `toDocument` (and the `toCounts` / `toAuthor` / `toDate` it calls) from
 * `@civitai/sdk` 0.30.1, `dist/doc-store/index.js` (byte-identical in 0.14.0 and 0.32.0; 0.33.0
 * is the first lenient one): what every app bundle built on 0.14 to 0.32 does with
 * each document a storage call answers. It throws "malformed" on a reply without `counters` /
 * `marks` objects of numbers, or without `viewer` (null, or `{ marks: string[] }`). Kept as the
 * SDK wrote it, so a reply that passes here passes there.
 */
function sdk030ToDocument(reply: unknown, op: string): unknown {
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    v != null && typeof v === 'object' && !Array.isArray(v);
  const fail = (what: string) => new Error(`storage ${op}: ${what}`);
  const toDate = (value: unknown, field: string) => {
    const at = typeof value === 'string' ? new Date(value) : new Date(Number.NaN);
    if (Number.isNaN(at.getTime())) throw fail(`malformed \`${field}\``);
    return at;
  };
  const toAuthor = (value: unknown) => {
    if (isRecord(value)) {
      if (value.kind === 'app' || value.kind === 'counter') return { kind: value.kind };
      if (value.kind === 'user' && typeof value.isViewer === 'boolean') {
        return { kind: 'user', isViewer: value.isViewer };
      }
    }
    throw fail('malformed `author`');
  };
  const toCounts = (value: unknown, field: string) => {
    if (!isRecord(value) || Object.values(value).some((n) => typeof n !== 'number')) {
      throw fail(`malformed \`${field}\``);
    }
    return { ...value };
  };
  if (
    !isRecord(reply) ||
    typeof reply.key !== 'string' ||
    !isRecord(reply.data) ||
    typeof reply.version !== 'number'
  ) {
    throw fail('reply is not a document');
  }
  const viewer = reply.viewer;
  if (
    viewer !== null &&
    !(
      isRecord(viewer) &&
      Array.isArray(viewer.marks) &&
      viewer.marks.every((m) => typeof m === 'string')
    )
  ) {
    throw fail('malformed `viewer`');
  }
  return {
    key: reply.key,
    data: reply.data,
    version: reply.version,
    createdAt: toDate(reply.createdAt, 'createdAt'),
    updatedAt: toDate(reply.updatedAt, 'updatedAt'),
    author: toAuthor(reply.author),
    counters: toCounts(reply.counters, 'counters'),
    marks: toCounts(reply.marks, 'marks'),
    viewer: viewer === null ? null : { marks: [...(viewer as { marks: string[] }).marks] },
  };
}

const GONE_SCOPES = ['apps:storage', 'apps:storage:publish'];

/** A manifest exercising every shape: a private and a shared collection declaring nothing, and
 *  a shared one that still declares marks and counters. */
const GONE_MANIFEST = {
  scopes: GONE_SCOPES,
  storage: {
    collections: {
      prefs: { visibility: 'private' },
      board: { visibility: 'shared', write: 'own' },
      posts: { visibility: 'shared', write: 'own', marks: ['vote'], counters: ['views'] },
    },
  },
};

/**
 * The declarations the two approved apps that still declare removed primitives hold
 * (docs/app-storage-generic-core.md, "Inventory"): a counter-only `write: "none"` collection
 * (`plays`, counter `plays`) and a shared collection with a `vote` mark (`picks`). Each beside a
 * plain collection, as an app's manifest has.
 */
const COUNTER_APP_MANIFEST = {
  scopes: GONE_SCOPES,
  storage: {
    collections: {
      plays: { visibility: 'shared', write: 'none', counters: ['plays'] },
      saves: { visibility: 'private' },
    },
  },
};
const MARK_APP_MANIFEST = {
  scopes: GONE_SCOPES,
  storage: {
    collections: {
      picks: { visibility: 'shared', write: 'own', marks: ['vote'] },
      prefs: { visibility: 'private' },
    },
  },
};

const goneMint = (app: AppRow, uid: number | null) => mint({ app, uid, scopes: GONE_SCOPES });
const goneBody = (r: Reply) => r.body as Record<string, unknown>;

async function goneOk(p: Promise<Reply>, status = 200): Promise<Reply> {
  const r = await p;
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r;
}

/** Every row any removed primitive could have written for one app, by table. */
async function goneTallyRows(app: AppRow) {
  const count = async (table: string) =>
    Number(
      (
        await harness.raw(`SELECT count(*)::int AS n FROM appdata.${table} WHERE app_id = $1`, [
          app.id,
        ])
      )[0].n
    );
  return {
    doc_tally: await count('doc_tally'),
    doc_mark: await count('doc_mark'),
    mark_head: await count('mark_head'),
  };
}

const NO_TALLY_ROWS = { doc_tally: 0, doc_mark: 0, mark_head: 0 };

// ---------------------------------------------------------------------------
// (a) The SDK compatibility fields
// ---------------------------------------------------------------------------

describe('(a) no document reply carries counters, marks or viewer', () => {
  const LEGACY = ['counters', 'marks', 'viewer'];
  /** The legacy keys a reply body carries: `[]` is the contract. */
  const legacyKeys = (d: unknown) => LEGACY.filter((k) => k in (d as object));

  it('the port of the SDK parse refuses a reply without them (instrument control)', () => {
    const doc = {
      key: 'k',
      data: {},
      version: 1,
      createdAt: '2026-11-24T00:00:00.000Z',
      updatedAt: '2026-11-24T00:00:00.000Z',
      author: { kind: 'user', isViewer: true },
    };
    expect(() => sdk030ToDocument(doc, 'get')).toThrow('malformed `viewer`');
    expect(() => sdk030ToDocument({ ...doc, viewer: null }, 'get')).toThrow('malformed `counters`');
    expect(() => sdk030ToDocument({ ...doc, viewer: null, counters: {} }, 'get')).toThrow(
      'malformed `marks`'
    );
    // Positive control: with the three fields empty it parses.
    expect(
      sdk030ToDocument({ ...doc, viewer: null, counters: {}, marks: {} }, 'get')
    ).toMatchObject({ key: 'k', counters: {}, marks: {}, viewer: null });
  });

  it('create, put, an unchanged put, get, list and get-many (signed in) and an anonymous get carry none of them, on a declaring collection too', async () => {
    const app = freshApps('approved', GONE_MANIFEST).A;
    h.unchangedWritesApps = new Set([app.id]);
    try {
      const t = await goneMint(app, VIEWER_IDS.v1);
      const anon = await goneMint(app, null);
      const put = { token: t, method: 'PUT', path: '/posts/s1', body: { data: { n: 3 } } };
      const docs: [string, unknown][] = [
        [
          'create',
          goneBody(
            await goneOk(
              call({ token: t, method: 'POST', path: '/board', body: { data: {} } }),
              201
            )
          ),
        ],
        [
          'put private',
          goneBody(
            await goneOk(call({ token: t, method: 'PUT', path: '/prefs/p1', body: { data: {} } }))
          ),
        ],
        ['put shared', goneBody(await goneOk(call(put)))],
        ['unchanged put', goneBody(await goneOk(call(put)))],
        ['get', goneBody(await goneOk(call({ token: t, method: 'GET', path: '/posts/s1' })))],
        [
          'get private',
          goneBody(await goneOk(call({ token: t, method: 'GET', path: '/prefs/p1' }))),
        ],
        [
          'anonymous get',
          goneBody(await goneOk(call({ token: anon, method: 'GET', path: '/posts/s1' }))),
        ],
      ];
      const list = await goneOk(call({ token: t, method: 'GET', path: '/posts' }));
      const many = await goneOk(
        call({ token: t, method: 'POST', path: '/_get/posts', body: { keys: ['s1'] } })
      );
      for (const d of goneBody(list).items as unknown[]) docs.push(['list item', d]);
      for (const d of goneBody(many).items as unknown[]) docs.push(['get-many item', d]);
      // Every shape answered a document (the list and get-many each held one).
      expect(docs.map(([op]) => op)).toEqual([
        'create',
        'put private',
        'put shared',
        'unchanged put',
        'get',
        'get private',
        'anonymous get',
        'list item',
        'get-many item',
      ]);
      expect(docs.map(([op, d]) => [op, legacyKeys(d)])).toEqual(docs.map(([op]) => [op, []]));
    } finally {
      h.unchangedWritesApps = new Set();
    }
  });

  it('a viewer-keyed `@me` put and get carry none of them', async () => {
    h.vkOpen = new Map([['votes', true]]);
    envMock.set({ APP_STORAGE_VIEWER_KEY_SECRET: VK_SECRET });
    try {
      const t = await vkMint(vkApp(), VIEWER_IDS.v1);
      const put = (await vkOk(vkPutMine(t, 'votes', VK_P1, { value: 1 }))).body;
      const got = (await vkOk(vkGetMine(t, 'votes', VK_P1))).body;
      expect([(got as { data: unknown }).data, legacyKeys(put), legacyKeys(got)]).toEqual([
        { value: 1 },
        [],
        [],
      ]);
    } finally {
      h.vkOpen = new Map();
      envMock.set({ APP_STORAGE_VIEWER_KEY_SECRET: undefined });
    }
  });
});

// ---------------------------------------------------------------------------
// (b) Approved manifests that still declare the removed primitives
// ---------------------------------------------------------------------------

describe('(b) an approved manifest declaring marks, counters or write "none" keeps parsing and serving', () => {
  it('both manifests parse on the serving path (every feature on), with their declarations kept', () => {
    for (const manifest of [COUNTER_APP_MANIFEST, MARK_APP_MANIFEST]) {
      expect(parseManifestStorage(manifest, APP_STORAGE_ALL_FEATURES_ON).errors).toEqual([]);
    }
    const plays = parseManifestStorage(
      COUNTER_APP_MANIFEST,
      APP_STORAGE_ALL_FEATURES_ON
    ).collections.get('plays');
    expect([plays?.write, plays?.counters]).toEqual(['none', ['plays']]);
  });

  it('the mark app: its plain documents serve, info carries no marks or counters keys, and the declared mark is not a route', async () => {
    const app = freshApps('approved', MARK_APP_MANIFEST).A;
    const t = await goneMint(app, VIEWER_IDS.v1);
    const info = await goneOk(call({ token: t, method: 'GET', path: '' }));
    const collections = goneBody(info).collections as Record<string, Record<string, unknown>>;
    // The EXACT key set of a declaration: `counters` and `marks` are gone from info, even on a
    // collection whose manifest declares a mark (no SDK release reads them there). `toEqual`
    // alone would also pass a key present as `undefined`, so the keys are pinned separately.
    expect(collections.picks).toEqual({
      kind: 'docs',
      visibility: 'shared',
      write: 'own',
      indexes: {},
      showAuthor: false,
    });
    expect(Object.keys(collections.picks).sort()).toEqual([
      'indexes',
      'kind',
      'showAuthor',
      'visibility',
      'write',
    ]);
    expect(Object.keys(collections.prefs).sort()).toEqual([
      'indexes',
      'kind',
      'showAuthor',
      'visibility',
    ]);
    // Kept at 0, never dropped: every SDK from 0.14 to 0.32 types it as a required number.
    expect(
      (goneBody(info).limits as { rate: Record<string, unknown> }).rate.marksAndCountersPerMinute
    ).toBe(0);
    const put = await goneOk(
      call({ token: t, method: 'PUT', path: '/picks/pick-1', body: { data: { choice: 'b' } } })
    );
    expect([goneBody(put).key, goneBody(put).data, 'marks' in goneBody(put)]).toEqual([
      'pick-1',
      { choice: 'b' },
      false,
    ]);
    await goneOk(call({ token: t, method: 'PUT', path: '/prefs/me', body: { data: { a: 1 } } }));
    const listed = await goneOk(call({ token: t, method: 'GET', path: '/picks' }));
    expect((goneBody(listed).items as { key: string }[]).map((d) => d.key)).toEqual(['pick-1']);
    const vote = await call({ token: t, method: 'PUT', path: '/picks/pick-1/marks/vote' });
    expect([vote.status, goneBody(vote).code]).toEqual([404, 'not_found']);
    expect(await goneTallyRows(app)).toEqual(NO_TALLY_ROWS);
  });

  it('🔴 the counter app: write "none" stays read-only (never own), its private collection serves, and the counter is not a route', async () => {
    const app = freshApps('approved', COUNTER_APP_MANIFEST).A;
    const t = await goneMint(app, VIEWER_IDS.v1);
    const info = await goneOk(call({ token: t, method: 'GET', path: '' }));
    const plays = (goneBody(info).collections as Record<string, Record<string, unknown>>).plays;
    expect(plays.write).toBe('none');
    // A declared counter does not bring `counters` (or `marks`) back into info: the exact key set.
    expect(Object.keys(plays).sort()).toEqual([
      'indexes',
      'kind',
      'showAuthor',
      'visibility',
      'write',
    ]);
    for (const [method, path, body] of [
      ['PUT', '/plays/song-1', { data: { n: 1 } }],
      ['POST', '/plays', { data: { n: 1 } }],
      ['DELETE', '/plays/song-1', undefined],
    ] as const) {
      const r = await call({ token: t, method, path, body });
      expect({ method, status: r.status, code: goneBody(r).code }).toEqual({
        method,
        status: 403,
        code: 'write_policy',
      });
    }
    const inc = await call({
      token: t,
      method: 'POST',
      path: '/plays/song-1/counters/plays',
      body: { by: 1 },
    });
    expect([inc.status, goneBody(inc).code]).toEqual([404, 'not_found']);
    // Reads of the read-only collection answer as an empty collection does.
    expect(goneBody(await goneOk(call({ token: t, method: 'GET', path: '/plays' }))).items).toEqual(
      []
    );
    const miss = await call({ token: t, method: 'GET', path: '/plays/song-1' });
    expect([miss.status, goneBody(miss).code]).toEqual([404, 'not_found']);
    // Control: the app's plain collection takes writes.
    await goneOk(call({ token: t, method: 'PUT', path: '/saves/s1', body: { data: { a: 1 } } }));
    expect(
      Number(
        (
          await harness.raw(`SELECT count(*)::int AS n FROM appdata.doc WHERE app_id = $1`, [
            app.id,
          ])
        )[0].n
      )
    ).toBe(1);
    expect(await goneTallyRows(app)).toEqual(NO_TALLY_ROWS);
  });
});

// ---------------------------------------------------------------------------
// (c) The removed routes are unknown routes
// ---------------------------------------------------------------------------

describe('(c) every removed route answers exactly as an unknown route does', () => {
  it('the per-tally paths, the publish paths and the tally PATCH: the unknown-route answers, no deprecation header, nothing written', async () => {
    const app = freshApps('approved', GONE_MANIFEST).A;
    const t = await goneMint(app, VIEWER_IDS.v1);
    await goneOk(call({ token: t, method: 'PUT', path: '/posts/k1', body: { data: { n: 1 } } }));
    await goneOk(call({ token: t, method: 'PUT', path: '/prefs/k1', body: { data: { n: 1 } } }));
    const before = await harness.raw(
      `SELECT coll, key, version, seq FROM appdata.doc WHERE app_id = $1 ORDER BY coll, key`,
      [app.id]
    );

    // The controls: a path that never existed (404), and a method the key path never had (405).
    const unknownPath = await call({ token: t, method: 'GET', path: '/posts/k1/nothing/here' });
    expect([unknownPath.status, goneBody(unknownPath)]).toEqual([
      404,
      { code: 'not_found', message: 'no such storage route', error: 'no such storage route' },
    ]);
    const unknownMethod = await call({ token: t, method: 'POST', path: '/posts/k1' });
    expect([
      unknownMethod.status,
      unknownMethod.headers.allow,
      goneBody(unknownMethod).code,
    ]).toEqual([405, 'GET, PUT, DELETE', 'method_not_allowed']);

    const asUnknownPath = [
      ['POST', '/posts/k1/counters/views', { by: 1 }],
      ['PUT', '/posts/k1/marks/vote', undefined],
      ['DELETE', '/posts/k1/marks/vote', undefined],
      ['POST', '/_publish/posts', { from: 'prefs', keys: ['k1'] }],
      ['POST', '/_unpublish/posts', { keys: ['k1'] }],
    ] as const;
    for (const [method, path, body] of asUnknownPath) {
      const r = await call({ token: t, method, path, body });
      expect({ method, path, status: r.status, body: goneBody(r) }).toEqual({
        method,
        path,
        status: unknownPath.status,
        body: goneBody(unknownPath),
      });
      expect([r.headers.deprecation, r.headers.link, r.headers.sunset]).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
    }
    const asUnknownMethod = [{ $mark: 'vote' }, { $unmark: 'vote' }, { $inc: { views: 1 } }];
    for (const body of asUnknownMethod) {
      const r = await call({ token: t, method: 'PATCH', path: '/posts/k1', body });
      expect({ body, status: r.status, allow: r.headers.allow, reply: goneBody(r) }).toEqual({
        body,
        status: unknownMethod.status,
        allow: unknownMethod.headers.allow,
        reply: goneBody(unknownMethod),
      });
      expect(r.headers.deprecation).toBeUndefined();
    }

    // Nothing was written: no tally, mark or mark-head row, and every document as it was.
    expect(await goneTallyRows(app)).toEqual(NO_TALLY_ROWS);
    expect(
      await harness.raw(
        `SELECT coll, key, version, seq FROM appdata.doc WHERE app_id = $1 ORDER BY coll, key`,
        [app.id]
      )
    ).toEqual(before);
    expect(before.map((d) => `${d.coll}/${d.key}`)).toEqual(['posts/k1', 'prefs/k1']);
  });

  it('a list naming a removed parameter is refused like any unknown parameter or undeclared sort', async () => {
    const app = freshApps('approved', GONE_MANIFEST).A;
    const t = await goneMint(app, VIEWER_IDS.v1);
    await goneOk(call({ token: t, method: 'PUT', path: '/posts/k1', body: { data: { n: 1 } } }));
    const unknownParam = await call({
      token: t,
      method: 'GET',
      path: '/posts',
      query: { nonsense: 'me' },
    });
    expect([unknownParam.status, goneBody(unknownParam).code]).toEqual([400, 'invalid_request']);
    for (const [name, value] of [
      ['markedBy', 'me'],
      ['mark', 'vote'],
    ] as const) {
      const r = await call({ token: t, method: 'GET', path: '/posts', query: { [name]: value } });
      expect({ name, status: r.status, body: goneBody(r) }).toEqual({
        name,
        status: 400,
        body: {
          code: 'invalid_request',
          message: `unknown query parameter ${name}`,
          error: `unknown query parameter ${name}`,
        },
      });
      expect(r.headers.deprecation).toBeUndefined();
    }
    for (const sort of ['counter:views', '-counter:views', 'mark:vote', '-mark:vote']) {
      const r = await call({ token: t, method: 'GET', path: '/posts', query: { sort } });
      expect({ sort, status: r.status, code: goneBody(r).code }).toEqual({
        sort,
        status: 400,
        code: 'index_not_declared',
      });
      expect(r.headers.deprecation).toBeUndefined();
    }
  });
});

describe('an index a reindex run is building (app-blocks-storage-index-backfill)', () => {
  // The runs table's one read here (`buildingIndexesFor`, raw SQL on the main database) answers
  // from `runs`; its SQL runs on a real database in `storage-migration-run.sql.test.ts`.
  let runs: { app: string; collection: string; ops: unknown }[] = [];
  const IX_MANIFEST = {
    scopes: contract.defaultScopes,
    storage: {
      collections: {
        cards: { visibility: 'private', indexes: { phase: 'string', rank: 'number' } },
      },
    },
  };
  const cards: DocCollection = {
    name: 'cards',
    config: parseManifestStorage(IX_MANIFEST).collections.get('cards')!,
  };
  const keysOf = (r: Reply) => (r.body as { items: { key: string }[] }).items.map((d) => d.key);

  beforeEach(() => {
    runs = [];
    dbMock.dbWrite.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      if (!strings.join('?').includes('app_storage_migration_runs')) return [];
      const [app, collection] = values as [string, string | null];
      return runs
        .filter((r) => r.app === app && (collection === null || r.collection === collection))
        .map((r) => ({ collection: r.collection, ops: r.ops }));
    }) as never);
  });

  /** An app with three stored cards and an open reindex run building `rank` on `cards`. */
  async function seeded() {
    const { A } = freshApps('approved', IX_MANIFEST);
    const uid = VIEWER_IDS.v1;
    const who = { appId: A.id, ns: 'prod', viewerUid: uid };
    await liveStore.put(who, cards, 'c-1', { phase: 'live', rank: 30 });
    await liveStore.put(who, cards, 'c-2', { phase: 'shut', rank: 10 });
    await liveStore.put(who, cards, 'c-3', { phase: 'live', rank: 20 });
    runs.push({ app: A.id, collection: 'cards', ops: [{ op: 'reindex', build: ['rank'] }] });
    const token = await mint({ app: A, uid, scopes: contract.defaultScopes });
    const list = (query: Record<string, string> = {}) =>
      call({ token, method: 'GET', path: '/cards', query });
    const info = async () =>
      (
        (await call({ token, method: 'GET', path: '' })).body as {
          collections: Record<string, Record<string, unknown>>;
        }
      ).collections.cards;
    return { A, list, info };
  }

  it('🔴 flag on: a sort or filter on it answers 409 index_building with Retry-After; ready indexes and key order are served', async () => {
    const { A, list } = await seeded();
    h.indexBackfillApps.add(A.id);
    const queries: Record<string, string>[] = [
      { sort: 'rank' },
      { sort: '-rank' },
      { 'where[rank]': '30' },
    ];
    for (const query of queries) {
      const r = await list(query);
      expect({
        query,
        status: r.status,
        code: (r.body as { code?: string }).code,
        retry: r.headers['retry-after'],
      }).toEqual({ query, status: 409, code: 'index_building', retry: '30' });
    }
    const ready = await list({ 'where[phase]': 'live' });
    expect([ready.status, keysOf(ready)]).toEqual([200, ['c-1', 'c-3']]);
    const byKey = await list();
    expect([byKey.status, keysOf(byKey)]).toEqual([200, ['c-1', 'c-2', 'c-3']]);
    // Once no run builds it, the sort is served over every document.
    runs = [];
    const after = await list({ sort: 'rank' });
    expect([after.status, keysOf(after)]).toEqual([200, ['c-2', 'c-3', 'c-1']]);
  });

  it('flag on: info reports each declared index building or ready', async () => {
    const { A, info } = await seeded();
    h.indexBackfillApps.add(A.id);
    const got = await info();
    expect([got.indexes, got.indexStates]).toEqual([
      { phase: 'string', rank: 'number' },
      { phase: 'ready', rank: 'building' },
    ]);
  });

  it('🔴 serve time on (backfill off): the building index is refused as with backfill on', async () => {
    const { A, list, info } = await seeded();
    h.serveTimeApps.add(A.id);
    const r = await list({ sort: 'rank' });
    expect([r.status, (r.body as { code?: string }).code]).toEqual([409, 'index_building']);
    expect((await info()).indexStates).toEqual({ phase: 'ready', rank: 'building' });
  });

  it('🔴 flag off: the same list is served as before, and info carries no index states', async () => {
    const { list, info } = await seeded();
    const r = await list({ sort: 'rank' });
    expect([r.status, keysOf(r)]).toEqual([200, ['c-2', 'c-3', 'c-1']]);
    expect(Object.hasOwn(await info(), 'indexStates')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// EXTENSIONS in info: while the `extensions` switch is on, a collection declared with `extends`
// names its base, so `@civitai/sdk`'s `extended()` can refuse a collection that is not one (on is
// the compile-time default); off (the rollback lever), info names none. The base's blockId and
// collection name are distinct from every other string in the fixture.
// ---------------------------------------------------------------------------

describe('info: an extension collection names its base only while extensions are on', () => {
  const EXT_SCOPES = ['apps:storage'];
  const EXT_MANIFEST = {
    scopes: EXT_SCOPES,
    storage: {
      imports: [{ from: 'ext-base-app-41', collections: ['ledger_rows'], access: 'read' }],
      collections: {
        annotations: {
          visibility: 'private',
          extends: { from: 'ext-base-app-41', collection: 'ledger_rows' },
          indexes: { stars: 'number' },
        },
        scratch: { visibility: 'private' },
      },
    },
  };
  const PLAIN_KEYS = ['indexes', 'kind', 'showAuthor', 'visibility'];
  const extClaims = (app: AppRow, uid: number): BlockTokenClaims => {
    const iat = Math.floor(Date.now() / 1000);
    return {
      iss: 'civitai',
      aud: 'civitai-app-block',
      sub: `user:${uid}`,
      iat,
      exp: iat + 900,
      jti: 'extends-info-jti-6261',
      blockId: app.blockId,
      appId: app.appId,
      appBlockId: app.id,
      blockInstanceId: `bki_${app.id}`,
      ctx: {},
      scopes: EXT_SCOPES,
      maxBrowsingLevel: 1,
    };
  };
  const collectionsOf = (r: Reply) => {
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return (r.body as { collections: Record<string, Record<string, unknown>> }).collections;
  };

  it('the manifest is declared on the serving path (every feature on)', () => {
    expect(parseManifestStorage(EXT_MANIFEST, APP_STORAGE_ALL_FEATURES_ON).errors).toEqual([]);
  });

  it('switch ON: carries extends { from, collection } on the extension, and no extends key elsewhere', async () => {
    const app = freshApps('approved', EXT_MANIFEST).A;
    const t = await mint({ app, uid: VIEWER_IDS.v1, scopes: EXT_SCOPES });
    const collections = collectionsOf(
      await call({
        token: t,
        claims: extClaims(app, VIEWER_IDS.v1),
        deps: { store: () => h.store, extensionsEnabled: true },
        method: 'GET',
        path: '',
      })
    );
    expect(collections.annotations).toEqual({
      kind: 'docs',
      visibility: 'private',
      indexes: { stars: 'number' },
      showAuthor: false,
      extends: { from: 'ext-base-app-41', collection: 'ledger_rows' },
    });
    // `toEqual` passes a key present as `undefined`, so the key sets are pinned too.
    expect(Object.keys(collections.annotations).sort()).toEqual(['extends', ...PLAIN_KEYS]);
    expect(Object.keys(collections.annotations.extends as object).sort()).toEqual([
      'collection',
      'from',
    ]);
    expect(Object.keys(collections.scratch).sort()).toEqual(PLAIN_KEYS);
  });

  it('switch ON (the compile-time default, through the real route): carries extends on the extension only', async () => {
    const app = freshApps('approved', EXT_MANIFEST).A;
    const t = await mint({ app, uid: VIEWER_IDS.v1, scopes: EXT_SCOPES });
    const collections = collectionsOf(await call({ token: t, method: 'GET', path: '' }));
    expect(collections.annotations).toEqual({
      kind: 'docs',
      visibility: 'private',
      indexes: { stars: 'number' },
      showAuthor: false,
      extends: { from: 'ext-base-app-41', collection: 'ledger_rows' },
    });
    expect(Object.keys(collections.annotations).sort()).toEqual(['extends', ...PLAIN_KEYS]);
    expect(Object.keys(collections.scratch).sort()).toEqual(PLAIN_KEYS);
  });

  it('switch OFF passed explicitly (the rollback): no extends key, though the manifest declares one', async () => {
    const app = freshApps('approved', EXT_MANIFEST).A;
    const t = await mint({ app, uid: VIEWER_IDS.v1, scopes: EXT_SCOPES });
    const collections = collectionsOf(
      await call({
        token: t,
        claims: extClaims(app, VIEWER_IDS.v1),
        deps: { store: () => h.store, extensionsEnabled: false },
        method: 'GET',
        path: '',
      })
    );
    expect(collections.annotations).toEqual({
      kind: 'docs',
      visibility: 'private',
      indexes: { stars: 'number' },
      showAuthor: false,
    });
    expect(Object.keys(collections.annotations).sort()).toEqual(PLAIN_KEYS);
    expect(Object.keys(collections.scratch).sort()).toEqual(PLAIN_KEYS);
  });
});
