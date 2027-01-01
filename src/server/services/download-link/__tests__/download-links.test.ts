import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import type { NextApiRequest, NextApiResponse } from 'next';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';
import { rejectCrossSlot } from '~/__tests__/cluster-slots';
import { EntityAccessPermission } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * Download links end to end through the three routes: mint (`POST /api/v1/download-links`), use
 * (`GET /api/download/l/<id>`) and revoke (`DELETE /api/v1/download-links/<linkId>`).
 *
 * The access decision runs for real — `checkGenerationFetch` over the real `hasEntityAccess` — with
 * only its data reads faked by the small world below, so each refusal here is the production rule
 * refusing, not a mock answering. Redis is an in-memory store with the semantics the code relies on
 * (HINCRBY atomic per call, PXAT expiry, scripts run whole).
 */

// The hosts are read from the environment at import.
vi.hoisted(() => {
  vi.stubEnv('SERVER_DOMAIN_BLUE', 'civitai.com');
  vi.stubEnv('SERVER_DOMAIN_RED', 'civitai.red');
});

const {
  mockIsFlipt,
  mockFliptVariant,
  mockSessions,
  mockResolveDownloadUrl,
  mockModelVersionEvent,
  mockTrackerSession,
  mockCountProviderDownload,
  world,
} = vi.hoisted(() => ({
  mockIsFlipt: vi.fn(),
  mockFliptVariant: vi.fn(),
  mockSessions: new Map<string, unknown>(),
  mockResolveDownloadUrl: vi.fn(),
  mockModelVersionEvent: vi.fn(),
  mockTrackerSession: vi.fn(),
  mockCountProviderDownload: vi.fn(),
  world: {
    reads: { version: 0, files: 0 },
    versions: new Map<number, Record<string, any>>(),
    files: [] as Record<string, any>[],
    paidAccess: new Map<number, { endsAt: Date | null }>(),
    grants: [] as { userId: number; versionId: number; permissions: number }[],
    users: new Map<number, { id: number; bannedAt: Date | null; deletedAt: Date | null }>(),
    /** Rows without a scope read as Full. */
    apiKeys: new Map<
      number,
      { expiresAt: Date | null; tokenScope?: number; tokenScopeWide?: bigint | null }
    >(),
    /** Client-credentials token rows by id, as the minter's re-check reads them. */
    clientTokens: new Map<number, { expiresAt: Date | null }>(),
    clients: new Map<
      string,
      {
        userId: number;
        grants: string[];
        allowedScopes: bigint;
        secret: string;
        user: { bannedAt: Date | null; deletedAt: Date | null };
      }
    >(),
  },
}));

vi.mock('~/server/flipt/client', () => ({
  FLIPT_FEATURE_FLAGS: {
    DOWNLOAD_LINKS_ENABLED: 'download-links-enabled',
    BEARER_SCOPE_TIGHTEN: 'bearer-scope-tighten',
  },
  isFlipt: mockIsFlipt,
  getFliptVariant: mockFliptVariant,
}));
// Keeps the real function's client-credentials gate: a token carrying a client-credentials-only
// scope (DownloadLink is one) resolves to no session unless the caller opts in.
vi.mock('~/server/auth/bearer-token', async () => {
  const { CLIENT_CREDENTIALS_ONLY_SCOPES } = await import(
    '~/shared/constants/token-scope.constants'
  );
  return {
    getSessionFromBearerToken: async (
      token: string,
      options: { allowClientCredentialsOnly?: boolean } = {}
    ) => {
      const session = mockSessions.get(token) as { tokenScope?: bigint } | undefined;
      if (!session) return null;
      if (
        !options.allowClientCredentialsOnly &&
        ((session.tokenScope ?? 0n) & CLIENT_CREDENTIALS_ONLY_SCOPES) !== 0n
      )
        return null;
      return session;
    },
  };
});
vi.mock('~/server/utils/url-helpers', () => ({ getBaseUrl: () => 'https://civitai.com' }));
vi.mock('~/utils/delivery-worker', () => ({ resolveDownloadUrl: mockResolveDownloadUrl }));
vi.mock('~/server/clickhouse/client', () => ({
  Tracker: class {
    constructor(_req: unknown, _res: unknown, session: unknown) {
      mockTrackerSession(session);
    }
    modelVersionEvent = mockModelVersionEvent;
  },
}));
// A provider's gate also reads moderator-review flags; none are set in this world.
vi.mock('~/server/services/download-link/moderator-review.reads', () => ({
  readModeratorFlags: async () => ({ inReview: false }),
}));
vi.mock('~/server/prom/provider-download.metrics', () => ({
  countProviderDownload: mockCountProviderDownload,
}));
vi.mock('~/server/db/kyselyDb.lazy', () => ({
  loadKyselyDb: async () => ({ kyselyRead: {} }),
}));
vi.mock('~/server/services/hot-reads-5.reads', () => ({
  readModelVersionForFileViaKysely: async (_db: unknown, id: number) => {
    world.reads.version++;
    const v = world.versions.get(id);
    if (!v) return null;
    return {
      id: v.id,
      status: v.status,
      model: {
        id: v.modelId,
        name: v.modelName ?? 'Model',
        type: v.modelType ?? 'LORA',
        publishedAt: null,
        status: v.modelStatus,
        userId: v.ownerId,
        mode: v.mode,
        nsfw: false,
        availability: v.availability,
        poi: v.poi,
      },
      name: 'v1',
      trainedWords: [],
      createdAt: new Date(0),
      requireAuth: v.requireAuth,
      usageControl: v.usageControl,
      baseModel: 'SDXL 1.0',
      flags: v.flags ?? 0,
    };
  },
}));
// The face read (`getServedModelNames`): a version's model carries a .com face when it sets `sfwName`.
vi.mock('~/server/services/hot-reads-7.reads', () => {
  const readModelFaces = async (_db: unknown, ids: number[]) =>
    [...world.versions.values()]
      .filter((v) => ids.includes(v.modelId) && v.sfwName != null)
      .map((v) => ({
        id: v.modelId,
        name: v.modelName ?? 'Model',
        type: v.modelType ?? 'LORA',
        nsfw: false,
        nsfwLevel: 1,
        sfwName: v.sfwName,
        meta: null,
      }));
  return { readModelFacesViaKysely: readModelFaces, readModelFacesViaPrisma: readModelFaces };
});
vi.mock('~/server/services/hot-reads-6.reads', () => ({
  readDownloadFilesViaKysely: async (
    _db: unknown,
    where: { modelVersionId: number; publicOnly?: boolean }
  ) => {
    world.reads.files++;
    return world.files.filter(
      (f) =>
        f.versionId === where.modelVersionId && (!where.publicOnly || f.visibility === 'Public')
    );
  },
}));
vi.mock('~/server/services/paid-access.service', () => ({
  getPaidAccess: async (_type: string, ids: number[]) =>
    Object.fromEntries(
      ids.filter((id) => world.paidAccess.has(id)).map((id) => [id, world.paidAccess.get(id)])
    ),
}));
vi.mock('~/server/redis/caches', () => ({
  modelVersionAccessCache: { fetch: async () => ({}) },
  lookupModelVersionAccess: async (ids: number[]) =>
    Object.fromEntries(
      ids
        .filter((id) => world.versions.has(id))
        .map((id) => {
          const v = world.versions.get(id)!;
          return [id, { entityId: id, userId: v.ownerId, availability: v.availability }];
        })
    ),
}));

import mintHandler from '~/pages/api/v1/download-links/index';
import revokeHandler from '~/pages/api/v1/download-links/[linkId]';
import linkHandler from '~/pages/api/download/l/[id]';
import {
  DOWNLOAD_LINK_SYS_FALLBACK_UNTIL,
  revokeLinksOfRevokedCredentials,
  takeMintBudget,
} from '~/server/services/download-link/download-link.store';
import { clearGateReadCache } from '~/server/services/download-link/generation-fetch.service';
import { mintProviderLink } from '~/server/services/download-link/download-link.service';
import type { DownloadLinkCredential } from '~/server/services/download-link/download-link.store';
import { miniResponseExpiresAt } from '~/server/utils/mini-expires';

// ---------------------------------------------------------------------------------------------
// An in-memory cache cluster (links and mint windows) and system Redis (links minted before the
// move, read only as the fallback). The cluster fake refuses a MULTI or a script whose keys span
// hash slots with CROSSSLOT, as the cluster does; an array DEL is split per key, as the cluster
// client does.

type Entry =
  | { type: 'hash'; value: Map<string, string>; expiresAt: number | null }
  | { type: 'string'; value: string; expiresAt: number | null }
  | { type: 'set'; value: Set<string>; expiresAt: number | null };

/** The cluster's keys. */
let store = new Map<string, Entry>();
/** System Redis's keys. */
let sysStore = new Map<string, Entry>();

function makeOps(map: () => Map<string, Entry>) {
  const live = (key: string) => {
    const entry = map().get(key);
    if (entry && entry.expiresAt != null && entry.expiresAt <= Date.now()) {
      map().delete(key);
      return undefined;
    }
    return entry;
  };
  const ops = {
    hSet(key: string, fields: Record<string, string>) {
      const entry = live(key);
      const hash = entry?.type === 'hash' ? entry.value : new Map<string, string>();
      for (const [k, v] of Object.entries(fields)) hash.set(k, String(v));
      map().set(key, { type: 'hash', value: hash, expiresAt: entry?.expiresAt ?? null });
    },
    pExpireAt(key: string, at: number) {
      const entry = live(key);
      if (entry) entry.expiresAt = at;
    },
    expire(key: string, seconds: number) {
      const entry = live(key);
      if (entry) entry.expiresAt = Date.now() + seconds * 1000;
    },
    set(key: string, value: string, options?: { PXAT?: number; NX?: boolean; EX?: number }) {
      if (options?.NX && live(key)) return null;
      const expiresAt = options?.PXAT ?? (options?.EX ? Date.now() + options.EX * 1000 : null);
      map().set(key, { type: 'string', value, expiresAt });
      return 'OK';
    },
    sAdd(key: string, member: string) {
      const entry = live(key);
      const set = entry?.type === 'set' ? entry.value : new Set<string>();
      set.add(member);
      map().set(key, { type: 'set', value: set, expiresAt: entry?.expiresAt ?? null });
    },
    incrBy(key: string, by: number) {
      const entry = live(key);
      const next = (entry?.type === 'string' ? Number(entry.value) : 0) + by;
      map().set(key, {
        type: 'string',
        value: String(next),
        expiresAt: entry?.expiresAt ?? null,
      });
      return next;
    },
  };
  return { live, ops };
}
// An await between every command, as over a socket, so concurrent callers really interleave.
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** The keys of every MULTI and script each client ran, in order. */
let sysMultiKeys: string[] = [];
let clusterMultiKeys: string[] = [];

function installFakeClient(name: 'redis' | 'sysRedis') {
  const cluster = name === 'redis';
  const map = () => (cluster ? store : sysStore);
  const seen = () => (cluster ? clusterMultiKeys : sysMultiKeys);
  const { live, ops } = makeOps(map);
  const r = redisMock[name];
  r.hGetAll.mockImplementation(async (key: string) => {
    await tick();
    const entry = live(key);
    return entry?.type === 'hash' ? Object.fromEntries(entry.value) : {};
  });
  r.get.mockImplementation(async (key: string) => {
    await tick();
    const entry = live(key);
    return entry?.type === 'string' ? entry.value : null;
  });
  r.set.mockImplementation(async (key: string, value: string, options?: object) => {
    await tick();
    return ops.set(key, value, options);
  });
  r.del.mockImplementation(async (keys: string | string[]) => {
    await tick();
    for (const key of [keys].flat()) map().delete(key);
    return 1;
  });
  r.sRem.mockImplementation(async (key: string, member: string) => {
    await tick();
    const entry = live(key);
    if (entry?.type === 'set') entry.value.delete(member);
    return 1;
  });
  r.sMembers.mockImplementation(async (key: string) => {
    await tick();
    const entry = live(key);
    return entry?.type === 'set' ? [...entry.value] : [];
  });
  r.eval.mockImplementation(
    async (script: string, { keys, arguments: args }: { keys: string[]; arguments: string[] }) => {
      await tick();
      if (cluster) rejectCrossSlot(keys);
      seen().push(...keys);
      if (script.includes('HINCRBY')) {
        const entry = live(keys[0]);
        if (entry?.type !== 'hash') return -1;
        const next = Number(entry.value.get('fetches') ?? 0) + 1;
        entry.value.set('fetches', String(next));
        return next;
      }
      if (script.includes("'GET'")) {
        const entry = live(keys[0]);
        if (entry?.type === 'string' && entry.value === args[0]) map().delete(keys[0]);
        return 0;
      }
      throw new Error('unknown script');
    }
  );
  r.multi.mockImplementation(() => {
    const queued: (() => unknown)[] = [];
    const keys: string[] = [];
    const chain: Record<string, unknown> = {
      exec: async () => {
        await tick();
        if (cluster) rejectCrossSlot(keys);
        seen().push(...keys);
        return queued.map((run) => run());
      },
    };
    for (const op of Object.keys(ops) as (keyof typeof ops)[]) {
      chain[op] = (...args: unknown[]) => {
        keys.push(String(args[0]));
        queued.push(() => (ops[op] as (...a: unknown[]) => unknown)(...args));
        return chain;
      };
    }
    return chain;
  });
}

function installFakeRedis() {
  store = new Map();
  sysStore = new Map();
  sysMultiKeys = [];
  clusterMultiKeys = [];
  installFakeClient('redis');
  installFakeClient('sysRedis');
}

// ---------------------------------------------------------------------------------------------
// Requests.

type Captured = {
  status: number;
  body: any;
  headers: Record<string, string>;
  location?: string;
};

function makeRes() {
  const captured: Captured = { status: 200, body: undefined, headers: {} };
  const res = {
    headersSent: false,
    setHeader(name: string, value: string) {
      captured.headers[name.toLowerCase()] = value;
      return res;
    },
    status(code: number) {
      captured.status = code;
      return res;
    },
    json(body: unknown) {
      captured.body = body;
      return res;
    },
    end() {
      return res;
    },
    redirect(code: number, url: string) {
      captured.status = code;
      captured.location = url;
      return res;
    },
  };
  return { res: res as unknown as NextApiResponse, captured };
}

async function mint(items: unknown[], token = 'tok-client') {
  const { res, captured } = makeRes();
  const req = {
    method: 'POST',
    url: '/api/v1/download-links',
    headers: { authorization: `Bearer ${token}` },
    query: {},
    body: { items },
  } as unknown as NextApiRequest;
  await mintHandler(req, res);
  return captured;
}

async function fetchLink(url: string, headers: Record<string, string> = {}) {
  const id = url.split('/api/download/l/')[1];
  const { res, captured } = makeRes();
  const req = {
    method: 'GET',
    url: `/api/download/l/${id}`,
    headers,
    query: { id },
  } as unknown as NextApiRequest;
  await linkHandler(req, res);
  return captured;
}

async function revoke(linkId: string, token = 'tok-client') {
  const { res, captured } = makeRes();
  const req = {
    method: 'DELETE',
    url: `/api/v1/download-links/${linkId}`,
    headers: { authorization: `Bearer ${token}` },
    query: { linkId },
  } as unknown as NextApiRequest;
  await revokeHandler(req, res);
  return captured;
}

// ---------------------------------------------------------------------------------------------
// The world.

const OWNER = 10;
const USER = 20;
const MODERATOR = 30;
const BANNED = 40;

const PUBLIC_VERSION = 100;
const GENERATION_ONLY = 101;
const PRIVATE_VERSION = 102;
const EARLY_ACCESS = 103;
const TAKEN_DOWN = 104;
const POI_VERSION = 105;
const DELETED = 106;
const FAILED_SCAN = 107;
const INTERNAL_ONLY = 108;
const LARGE_FILE = 109;

function version(id: number, overrides: Record<string, unknown> = {}) {
  world.versions.set(id, {
    id,
    modelId: id * 10,
    ownerId: OWNER,
    status: 'Published',
    modelStatus: 'Published',
    mode: null,
    poi: false,
    availability: 'Public',
    requireAuth: false,
    usageControl: 'Download',
    ...overrides,
  });
  world.files.push({
    id: id * 100,
    versionId: id,
    url: `https://bucket/${id}.safetensors`,
    name: `${id}.safetensors`,
    overrideName: null,
    type: 'Model',
    metadata: {},
    sizeKB: 1000,
    pickleScanResult: 'Success',
    virusScanResult: 'Success',
    visibility: 'Public',
    hashes: [],
  });
}
const fileOf = (versionId: number) => versionId * 100;
/** A further file on a version, copied from its first; returns the new file's id. */
function addFile(versionId: number, overrides: Record<string, unknown>) {
  const base = world.files.find((f) => f.versionId === versionId) ?? {
    ...world.files[0],
    versionId,
  };
  const file = { ...base, ...overrides };
  world.files.push(file);
  return file.id as number;
}

function seedWorld() {
  world.versions.clear();
  world.files.length = 0;
  world.paidAccess.clear();
  world.grants.length = 0;
  world.users.clear();
  world.apiKeys.clear();
  world.clients.clear();

  for (const id of [OWNER, USER, MODERATOR])
    world.users.set(id, { id, bannedAt: null, deletedAt: null });
  world.users.set(BANNED, { id: BANNED, bannedAt: new Date(), deletedAt: null });

  version(PUBLIC_VERSION);
  version(GENERATION_ONLY, { usageControl: 'Generation' });
  version(PRIVATE_VERSION, { availability: 'Private' });
  version(EARLY_ACCESS);
  world.paidAccess.set(EARLY_ACCESS, { endsAt: null });
  version(TAKEN_DOWN, { mode: 'TakenDown' });
  version(POI_VERSION, { poi: true });
  version(DELETED, { modelStatus: 'Deleted' });
  version(FAILED_SCAN);
  world.files.find((f) => f.versionId === FAILED_SCAN)!.virusScanResult = 'Danger';
  version(INTERNAL_ONLY, { usageControl: 'InternalGeneration' });
  version(LARGE_FILE);
  world.files.find((f) => f.versionId === LARGE_FILE)!.sizeKB = 7 * 1024 * 1024; // 7 GB

  world.clients.set('orch-client', {
    userId: 900,
    grants: ['client_credentials'],
    allowedScopes: TokenScope.UserRead | TokenScope.DownloadLink,
    secret: 'stored-secret-hash-1',
    user: { bannedAt: null, deletedAt: null },
  });
  world.apiKeys.set(555, { expiresAt: null });
  world.clientTokens.clear();
  world.clientTokens.set(1, { expiresAt: null });
  world.clientTokens.set(2, { expiresAt: null });
  world.apiKeys.set(777, { expiresAt: null });

  mockSessions.clear();
  mockSessions.set('tok-client', {
    user: { id: 900 },
    apiKeyId: 1,
    apiKeyType: 'Access',
    subject: { type: 'oauth', id: 'orch-client' },
    tokenScope: TokenScope.UserRead | TokenScope.DownloadLink,
  });
  mockSessions.set('tok-client-no-bit', {
    user: { id: 900 },
    apiKeyId: 2,
    apiKeyType: 'Access',
    subject: { type: 'oauth', id: 'orch-client' },
    tokenScope: TokenScope.UserRead,
  });
  mockSessions.set('tok-apikey', {
    user: { id: 901 },
    apiKeyId: 555,
    apiKeyType: 'System',
    subject: { type: 'apiKey', id: 555 },
    tokenScope: TokenScope.Full,
  });
  mockSessions.set('tok-not-allowlisted', {
    user: { id: 902 },
    apiKeyId: 777,
    apiKeyType: 'User',
    subject: { type: 'apiKey', id: 777 },
    tokenScope: TokenScope.Full,
  });
}

function wireDb() {
  dbMock.dbRead.user.findUnique.mockImplementation(
    async ({ where }: { where: { id: number } }) => world.users.get(where.id) ?? null
  );
  dbMock.dbRead.apiKey.findUnique.mockImplementation(
    async ({ where }: { where: { id: number } }) => {
      const key = world.apiKeys.get(where.id);
      return key
        ? {
            tokenScope: 0,
            tokenScopeWide: TokenScope.Full,
            ...key,
            type: 'System',
            user: { bannedAt: null, deletedAt: null },
          }
        : null;
    }
  );
  dbMock.dbWrite.apiKey.findFirst.mockImplementation(
    async ({ where }: { where: { id: number } }) => {
      const token = world.clientTokens.get(where.id);
      return token && (!token.expiresAt || token.expiresAt.getTime() > Date.now())
        ? { id: where.id }
        : null;
    }
  );
  dbMock.dbRead.oauthClient.findUnique.mockImplementation(
    async ({ where }: { where: { id: string } }) => world.clients.get(where.id) ?? null
  );
  // hasEntityAccess's EntityAccess read: `(${permissions} & ea.permissions) != 0`, the ids, the
  // entity type, the user. It arrives as a tag call of the statement's flattened pieces
  // (hot-reads-13.reads), so the values are read by where the text places them.
  dbMock.dbWrite.$queryRaw.mockImplementation(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.reduce((acc, piece, i) => acc + (i ? `$${i - 1}` : '') + piece, '');
      const at = (ref: string) => values[Number(ref.trim().slice(1))];
      const permissionRef = /\((\$\d+) & ea\."permissions"\)/.exec(text)?.[1];
      const permissions = permissionRef ? (at(permissionRef) as number) : undefined;
      const ids = (/"accessToId" IN \(([^)]*)\)/.exec(text)?.[1] ?? '')
        .split(',')
        .map((ref) => at(ref) as number);
      const userId = at(/"accessorId" = (\$\d+)/.exec(text)?.[1] ?? '$-1') as number;
      return world.grants
        .filter((g) => g.userId === userId && ids.includes(g.versionId))
        .map((g) => ({
          entityId: g.versionId,
          hasAccess: permissions ? (permissions & g.permissions) !== 0 : true,
          permissions: g.permissions,
        }));
    }
  );
}

const userItem = (modelVersionId: number, onBehalfOfUserId = USER, extra = {}) => ({
  modelVersionId,
  onBehalfOfUserId,
  workflowId: `${onBehalfOfUserId}-20261107-abc`,
  ...extra,
});

beforeEach(() => {
  seedWorld();
  clearGateReadCache();
  world.reads = { version: 0, files: 0 };
  vi.clearAllMocks();
  wireDb();
  // The weights-locked key set (none here) is read through the cache's packed codec.
  installFakeCacheRedis();
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
  installFakeRedis();
  mockIsFlipt.mockResolvedValue(true);
  mockModelVersionEvent.mockResolvedValue(true);
  let n = 0;
  mockResolveDownloadUrl.mockImplementation(async (fileId: number) => ({
    url: `https://storage.example/${fileId}?sig=${++n}`,
    urlExpiryDate: new Date(Date.now() + 6 * 3600_000),
  }));
  setEnv({
    DOWNLOAD_LINK_CLIENT_IDS: ['orch-client'],
    DOWNLOAD_LINK_API_KEY_IDS: ['555'],
    DOWNLOAD_LINK_PUBLIC_CLIENT_IDS: ['orch-client'],
    DOWNLOAD_LINK_PUBLIC_API_KEY_IDS: [],
    DOWNLOAD_LINK_SECRET: 'test-secret-0123456789abcdef0123456789',
    DOWNLOAD_LINK_MAX_FETCHES: 50,
    DOWNLOAD_LINK_MIN_REUSE_SECONDS: 7200,
    DOWNLOAD_LINK_FILE_URL_TTL_SECONDS: 21600,
    DOWNLOAD_LINK_MINT_LIMIT_PER_CREDENTIAL: 3000,
    DOWNLOAD_LINK_MINT_LIMIT_PER_USER: 120,
  });
});

async function mintOne(item: unknown, token?: string) {
  const res = await mint([item], token);
  expect(res.status).toBe(200);
  return res.body.items[0];
}

// ---------------------------------------------------------------------------------------------

describe('positive: generation-only file for an allowed user', () => {
  it('mints a link with no query string that 302s to a fresh signed URL', async () => {
    const result = await mintOne(userItem(GENERATION_ONLY));
    expect(result).toMatchObject({ ok: true, reused: false });
    expect(result.url).toMatch(/^https:\/\/civitai\.com\/api\/download\/l\/[0-9A-Za-z]{22}$/);

    const first = await fetchLink(result.url);
    expect(first.status).toBe(302);
    expect(first.location).toBe(`https://storage.example/${fileOf(GENERATION_ONLY)}?sig=1`);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.headers['referrer-policy']).toBe('no-referrer');
    // The resolve asks for the configured file-URL lifetime.
    expect(mockResolveDownloadUrl.mock.calls[0][3]).toMatchObject({ expiresInSeconds: 21600 });

    const retry = await fetchLink(result.url);
    expect(retry.location).toBe(`https://storage.example/${fileOf(GENERATION_ONLY)}?sig=2`);
  });

  it('records one GenerationFetch on the first fetch only, as the link user', async () => {
    const { url } = await mintOne(userItem(GENERATION_ONLY));
    await fetchLink(url);
    await fetchLink(url);
    await fetchLink(url);
    expect(mockModelVersionEvent).toHaveBeenCalledTimes(1);
    expect(mockModelVersionEvent.mock.calls[0][0]).toMatchObject({
      type: 'GenerationFetch',
      modelVersionId: GENERATION_ONLY,
      fileId: fileOf(GENERATION_ONLY),
    });
    expect(mockTrackerSession).toHaveBeenCalledWith({ user: { id: USER } });
  });

  it('resolves the primary file when the item names no fileId, and pins it', async () => {
    const result = await mintOne(userItem(PUBLIC_VERSION));
    expect(result.ok).toBe(true);
    const fetched = await fetchLink(result.url);
    expect(mockResolveDownloadUrl.mock.calls[0][0]).toBe(fileOf(PUBLIC_VERSION));
    expect(fetched.status).toBe(302);
  });

  it('mints an explicitly named public file of the version', async () => {
    const second = addFile(PUBLIC_VERSION, { id: 10_001 });
    const result = await mintOne(userItem(PUBLIC_VERSION, USER, { fileId: second }));
    expect(result.ok).toBe(true);
    await fetchLink(result.url);
    expect(mockResolveDownloadUrl.mock.calls[0][0]).toBe(second);
  });

  it.each([
    ['a file of another version', () => fileOf(GENERATION_ONLY)],
    [
      'a non-public file of the version',
      () => addFile(PUBLIC_VERSION, { id: 10_002, visibility: 'Private' }),
    ],
    [
      'a public training dataset of the version',
      () => addFile(PUBLIC_VERSION, { id: 10_003, type: 'Training Data' }),
    ],
  ])('refuses an explicit fileId naming %s', async (_name, fileId) => {
    expect(await mintOne(userItem(PUBLIC_VERSION, USER, { fileId: fileId() }))).toMatchObject({
      ok: false,
      error: 'not-found',
    });
  });

  it('404s once the pinned file is replaced, rather than serving the new primary file', async () => {
    const { url } = await mintOne(userItem(PUBLIC_VERSION));
    world.files.splice(
      world.files.findIndex((f) => f.id === fileOf(PUBLIC_VERSION)),
      1
    );
    addFile(PUBLIC_VERSION, { id: 10_003 });
    expect((await fetchLink(url)).status).toBe(404);
    expect(mockResolveDownloadUrl).not.toHaveBeenCalled();
  });

  it('lets the owner fetch their own private version', async () => {
    const result = await mintOne(userItem(PRIVATE_VERSION, OWNER));
    expect(result.ok).toBe(true);
    expect((await fetchLink(result.url)).status).toBe(302);
  });

  it('lets a user who bought early-access generation fetch it', async () => {
    world.grants.push({
      userId: USER,
      versionId: EARLY_ACCESS,
      permissions: EntityAccessPermission.EarlyAccessGeneration,
    });
    const result = await mintOne(userItem(EARLY_ACCESS));
    expect(result.ok).toBe(true);
    expect((await fetchLink(result.url)).status).toBe(302);
  });
});

describe('file name', () => {
  // A checkpoint's generic uploaded name is built from the model's title.
  function facedVersion() {
    version(PUBLIC_VERSION + 50, {
      modelName: 'Stored Title',
      modelType: 'Checkpoint',
      sfwName: 'Face Title',
    });
    world.files.at(-1)!.name = 'model.safetensors';
    return PUBLIC_VERSION + 50;
  }
  const servedName = () => mockResolveDownloadUrl.mock.calls.at(-1)?.[2] as string;

  it('carries the face title on a civitai.com fetch, as the download route names it', async () => {
    const { url } = await mintOne(userItem(facedVersion()));
    await fetchLink(url, { host: 'civitai.com', 'cf-ipcountry': 'US' });
    expect(servedName()).toBe('faceTitle_v1.safetensors');
  });

  it('keeps the stored title on a civitai.red fetch outside a restricted region', async () => {
    const { url } = await mintOne(userItem(facedVersion()));
    await fetchLink(url, { host: 'civitai.red', 'cf-ipcountry': 'US' });
    expect(servedName()).toBe('storedTitle_v1.safetensors');
  });

  it('carries the face title on a provider link fetched on civitai.com', async () => {
    setEnv({ DOWNLOAD_LINK_PROVIDER_API_KEY_IDS: ['555'] });
    const versionId = facedVersion();
    const minted = await mintProviderLink(
      { kind: 'apikey', id: '555' },
      { provider: 'orchestrator', modelVersionId: versionId, fileId: fileOf(versionId) }
    );
    if (!minted?.ok) throw new Error(`no link: ${JSON.stringify(minted)}`);
    await fetchLink(minted.url, { host: 'civitai.com', 'cf-ipcountry': 'US' });
    expect(servedName()).toBe('faceTitle_v1.safetensors');
  });
});

describe('negative controls at mint', () => {
  it.each([
    ["another user's private file", PRIVATE_VERSION, 'no-access'],
    ['early access not bought', EARLY_ACCESS, 'early-access'],
    ['a taken-down model', TAKEN_DOWN, 'not-found'],
    ['a POI model', POI_VERSION, 'poi'],
    ['a deleted model', DELETED, 'not-found'],
    ['a failed scan', FAILED_SCAN, 'failed-scan'],
    ['an internal-generation version', INTERNAL_ONLY, 'no-generation'],
  ])('refuses %s', async (_name, versionId, error) => {
    const result = await mintOne(userItem(versionId));
    expect(result).toMatchObject({ ok: false, error });
  });

  it('refuses a user whose grant carries download but not generation', async () => {
    world.grants.push({
      userId: USER,
      versionId: EARLY_ACCESS,
      permissions: EntityAccessPermission.EarlyAccessDownload,
    });
    expect(await mintOne(userItem(EARLY_ACCESS))).toMatchObject({
      ok: false,
      error: 'early-access',
    });
  });

  it('refuses a user who cannot generate with a shared private version', async () => {
    // A grant row without the generation bit: the user can see it but not generate with it.
    world.grants.push({
      userId: USER,
      versionId: PRIVATE_VERSION,
      permissions: EntityAccessPermission.EarlyAccessDownload,
    });
    expect(await mintOne(userItem(PRIVATE_VERSION))).toMatchObject({
      ok: false,
      error: 'no-access',
    });
  });

  it('refuses POI and deleted models even for their owner', async () => {
    expect(await mintOne(userItem(POI_VERSION, OWNER))).toMatchObject({ ok: false, error: 'poi' });
    expect(await mintOne(userItem(DELETED, OWNER))).toMatchObject({
      ok: false,
      error: 'not-found',
    });
  });

  it('checks a moderator named on a link as an ordinary user', async () => {
    // The real user row says moderator; the principal is never built from it.
    world.users.set(MODERATOR, {
      id: MODERATOR,
      bannedAt: null,
      deletedAt: null,
      isModerator: true,
    } as never);
    for (const [versionId, error] of [
      [DELETED, 'not-found'],
      [POI_VERSION, 'poi'],
      [PRIVATE_VERSION, 'no-access'],
      [TAKEN_DOWN, 'not-found'],
    ] as const) {
      expect(await mintOne(userItem(versionId, MODERATOR))).toMatchObject({ ok: false, error });
    }
  });

  it('refuses a banned named user', async () => {
    expect(await mintOne(userItem(PUBLIC_VERSION, BANNED))).toMatchObject({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('answers each item in request order', async () => {
    const res = await mint([userItem(POI_VERSION), userItem(PUBLIC_VERSION), userItem(DELETED)]);
    expect(res.body.items.map((i: { ok: boolean }) => i.ok)).toEqual([false, true, false]);
  });
});

describe('who may mint', () => {
  it('403s an ApiKey not on the allowlist, and mints nothing', async () => {
    const res = await mint([userItem(PUBLIC_VERSION)], 'tok-not-allowlisted');
    expect(res.status).toBe(403);
    expect(store.size).toBe(0);
  });

  it('403s an allowlisted client whose token lacks DownloadLink', async () => {
    expect((await mint([userItem(PUBLIC_VERSION)], 'tok-client-no-bit')).status).toBe(403);
  });

  it('mints with a client token, which resolves only for a caller opting in to client-credentials tokens', async () => {
    // DownloadLink is a client-credentials-only scope: without the minter's opt-in the bearer
    // lookup returns no session and every client mint 401s.
    expect((await mintOne(userItem(PUBLIC_VERSION), 'tok-client')).ok).toBe(true);
  });

  it('401s a client token expired after its bearer lookup, as a rotation in flight does', async () => {
    world.clientTokens.set(1, { expiresAt: new Date(Date.now() - 1000) });
    expect((await mint([userItem(PUBLIC_VERSION)], 'tok-client')).status).toBe(401);
    expect(store.size).toBe(0);
  });

  it('401s no credential', async () => {
    expect((await mint([userItem(PUBLIC_VERSION)], 'unknown')).status).toBe(401);
  });

  it('accepts an allowlisted ApiKey', async () => {
    const result = await mintOne(userItem(PUBLIC_VERSION), 'tok-apikey');
    expect(result.ok).toBe(true);
    expect((await fetchLink(result.url)).status).toBe(302);
  });

  it('400s a user item without workflowId', async () => {
    const res = await mint([{ modelVersionId: PUBLIC_VERSION, onBehalfOfUserId: USER }]);
    expect(res.status).toBe(400);
  });

  it('400s a public item that names a user', async () => {
    const res = await mint([
      { mode: 'public', modelVersionId: PUBLIC_VERSION, onBehalfOfUserId: USER },
    ]);
    expect(res.status).toBe(400);
  });

  it('503s while the switch is off', async () => {
    mockIsFlipt.mockResolvedValue(false);
    expect((await mint([userItem(PUBLIC_VERSION)])).status).toBe(503);
  });
});

describe('public mode', () => {
  const publicItem = (modelVersionId: number) => ({ mode: 'public', modelVersionId });

  it('mints and serves a public file', async () => {
    const result = await mintOne(publicItem(PUBLIC_VERSION));
    expect(result.ok).toBe(true);
    expect((await fetchLink(result.url)).status).toBe(302);
  });

  it.each([
    ['an early-access file', EARLY_ACCESS, 'early-access'],
    ['a private file', PRIVATE_VERSION, 'no-access'],
    ['a POI file', POI_VERSION, 'poi'],
  ])('refuses %s', async (_name, versionId, error) => {
    expect(await mintOne(publicItem(versionId))).toMatchObject({ ok: false, error });
  });

  it('refuses a credential not on the public list', async () => {
    expect(await mintOne(publicItem(PUBLIC_VERSION), 'tok-apikey')).toMatchObject({
      ok: false,
      error: 'unauthorized',
    });
  });
});

describe('use', () => {
  it('404s an expired link, judged by the stored expiresAt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { url } = await mintOne(userItem(PUBLIC_VERSION, USER, { ttlSeconds: 300 }));
      // The Redis key would still be there if its TTL had been lost; the stored expiresAt decides.
      for (const entry of store.values()) entry.expiresAt = null;
      vi.setSystemTime(Date.now() + 301_000);
      const res = await fetchLink(url);
      expect(res.status).toBe(404);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps fetches under concurrency', async () => {
    const { url } = await mintOne(userItem(PUBLIC_VERSION));
    const results = await Promise.all(Array.from({ length: 70 }, () => fetchLink(url)));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 302)).toHaveLength(50);
    expect(statuses.filter((s) => s === 404)).toHaveLength(20);
  });

  it('lets the worker fetch a 7 GB file as 64 MB ranges, retries included', async () => {
    // Older worker builds GET the link once per 64 MB range, two at a time: 112 ranges here, more
    // than double the flat cap of 50. (Current builds probe once and fetch parts from storage.)
    const { url } = await mintOne(userItem(LARGE_FILE));
    const ranges = Math.ceil((7 * 1024) / 64);
    const statuses: number[] = [];
    for (let i = 0; i < ranges; i += 2)
      statuses.push(...(await Promise.all([fetchLink(url), fetchLink(url)])).map((r) => r.status));
    // Every range, and a retry of each tenth one.
    for (let i = 0; i < ranges / 10; i++) statuses.push((await fetchLink(url)).status);
    expect(statuses.filter((s) => s !== 302)).toEqual([]);
    expect(statuses.length).toBeGreaterThan(120);
  });

  it("shares one version and file read across a link's range GETs", async () => {
    const { url } = await mintOne(userItem(LARGE_FILE));
    world.reads = { version: 0, files: 0 };
    const statuses = (await Promise.all(Array.from({ length: 20 }, () => fetchLink(url)))).map(
      (r) => r.status
    );
    for (let i = 0; i < 20; i++) statuses.push((await fetchLink(url)).status);
    expect(statuses.filter((s) => s !== 302)).toEqual([]);
    // One version read, and the file list read once per shape (resolve the file, name it).
    expect(world.reads).toEqual({ version: 1, files: 2 });
  });

  it('still refuses a revoked minting credential on the next GET while reads are shared', async () => {
    const { url } = await mintOne(userItem(PUBLIC_VERSION), 'tok-apikey');
    expect((await fetchLink(url)).status).toBe(302);
    world.apiKeys.delete(555);
    expect((await fetchLink(url)).status).toBe(404);
  });

  it('still refuses a banned named user on the next GET while reads are shared', async () => {
    const { url } = await mintOne(userItem(PUBLIC_VERSION));
    expect((await fetchLink(url)).status).toBe(302);
    world.users.get(USER)!.bannedAt = new Date();
    expect((await fetchLink(url)).status).toBe(404);
  });

  // Decided: a takedown may take up to 30s to reach a live link, so range GETs do not each re-read
  // the version. Do not shorten this to "every GET re-reads" without revisiting that cost.
  it('reaches a live link with a takedown within 30s, not on the very next GET', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { url } = await mintOne(userItem(PUBLIC_VERSION));
      expect((await fetchLink(url)).status).toBe(302);
      world.versions.get(PUBLIC_VERSION)!.mode = 'TakenDown';
      expect((await fetchLink(url)).status).toBe(302);
      vi.setSystemTime(Date.now() + 30_001);
      expect((await fetchLink(url)).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never serves an owner's shared file list to another user's link", async () => {
    const fileId = addFile(PUBLIC_VERSION, { id: 10_003 });
    const owners = await mintOne(userItem(PUBLIC_VERSION, OWNER, { fileId }));
    const users = await mintOne(userItem(PUBLIC_VERSION, USER, { fileId }));
    expect((await fetchLink(owners.url)).status).toBe(302);
    world.files.find((f) => f.id === fileId)!.visibility = 'Private';
    expect((await fetchLink(users.url)).status).toBe(404);
  });

  it('re-checks access at every use: a takedown after mint 404s', async () => {
    const { url } = await mintOne(userItem(PUBLIC_VERSION));
    world.versions.get(PUBLIC_VERSION)!.mode = 'TakenDown';
    expect((await fetchLink(url)).status).toBe(404);
  });

  it('404s once the named user is banned', async () => {
    const { url } = await mintOne(userItem(PUBLIC_VERSION));
    world.users.get(USER)!.bannedAt = new Date();
    expect((await fetchLink(url)).status).toBe(404);
  });

  it('404s every link while the switch is off', async () => {
    const { url } = await mintOne(userItem(PUBLIC_VERSION));
    mockIsFlipt.mockResolvedValue(false);
    expect((await fetchLink(url)).status).toBe(404);
  });

  it('refuses HEAD without spending a fetch', async () => {
    const { url } = await mintOne(userItem(PUBLIC_VERSION));
    const id = url.split('/api/download/l/')[1];
    const { res, captured } = makeRes();
    await linkHandler(
      { method: 'HEAD', url: '/x', headers: {}, query: { id } } as unknown as NextApiRequest,
      res
    );
    expect(captured.status).toBe(405);
    expect(mockModelVersionEvent).not.toHaveBeenCalled();
    expect((await fetchLink(url)).status).toBe(302);
    expect(mockModelVersionEvent).toHaveBeenCalledTimes(1);
  });

  it('404s an unknown id without creating a key', async () => {
    const res = await fetchLink('https://civitai.com/api/download/l/AAAAAAAAAAAAAAAAAAAAAA');
    expect(res.status).toBe(404);
    expect(store.size).toBe(0);
  });
});

describe('revoke', () => {
  it('a revoked minting ApiKey kills its links at use (liveness)', async () => {
    const { url } = await mintOne(userItem(PUBLIC_VERSION), 'tok-apikey');
    world.apiKeys.delete(555);
    expect((await fetchLink(url)).status).toBe(404);
  });

  it('an expired minting ApiKey kills its links at use', async () => {
    const { url } = await mintOne(userItem(PUBLIC_VERSION), 'tok-apikey');
    world.apiKeys.set(555, { expiresAt: new Date(Date.now() - 1000) });
    expect((await fetchLink(url)).status).toBe(404);
  });

  it("a banned minting client's owner kills the client's links at use", async () => {
    const { url } = await mintOne(userItem(PUBLIC_VERSION));
    world.clients.get('orch-client')!.user.bannedAt = new Date();
    expect((await fetchLink(url)).status).toBe(404);
  });

  it("rotating a client's secret kills the links it minted before, even if their revoke never ran", async () => {
    const { url } = await mintOne(userItem(PUBLIC_VERSION));
    expect((await fetchLink(url)).status).toBe(302);
    world.clients.get('orch-client')!.secret = 'stored-secret-hash-2';
    expect((await fetchLink(url)).status).toBe(404);
  });

  it('a repeat mint after a rotation mints a new link rather than reusing a dead one', async () => {
    const first = await mintOne(userItem(PUBLIC_VERSION));
    world.clients.get('orch-client')!.secret = 'stored-secret-hash-2';
    const second = await mintOne(userItem(PUBLIC_VERSION));
    expect(second.reused).toBe(false);
    expect(second.linkId).not.toBe(first.linkId);
    expect((await fetchLink(second.url)).status).toBe(302);
  });

  it('a client that lost DownloadLink from its allowed scopes kills its links at use', async () => {
    const { url } = await mintOne(userItem(PUBLIC_VERSION));
    world.clients.get('orch-client')!.allowedScopes = TokenScope.UserRead;
    expect((await fetchLink(url)).status).toBe(404);
  });

  it('taking an ApiKey off the minting allowlist kills the links it already minted', async () => {
    const { url } = await mintOne(userItem(PUBLIC_VERSION), 'tok-apikey');
    expect((await fetchLink(url)).status).toBe(302);
    setEnv({ DOWNLOAD_LINK_API_KEY_IDS: [] });
    expect((await fetchLink(url)).status).toBe(404);
  });

  it('taking a client off the public list kills its public links, not its user links', async () => {
    const pub = await mintOne({ mode: 'public', modelVersionId: PUBLIC_VERSION });
    const user = await mintOne(userItem(PUBLIC_VERSION));
    setEnv({ DOWNLOAD_LINK_PUBLIC_CLIENT_IDS: [] });
    expect((await fetchLink(pub.url)).status).toBe(404);
    expect((await fetchLink(user.url)).status).toBe(302);
  });

  it('the credential cascade deletes every link it minted', async () => {
    const a = await mintOne(userItem(PUBLIC_VERSION), 'tok-apikey');
    const b = await mintOne(userItem(GENERATION_ONLY), 'tok-apikey');
    await revokeLinksOfRevokedCredentials([{ kind: 'apikey', id: '555' }]);
    // The key itself is still valid: only the cascade can have refused these.
    expect((await fetchLink(a.url)).status).toBe(404);
    expect((await fetchLink(b.url)).status).toBe(404);
    expect(
      [...store.keys()].filter((k) => k.startsWith('dl:') && !k.startsWith('dl:mint-rate'))
    ).toEqual([]);
  });

  it('revokes one link by linkId, for its minting credential only', async () => {
    const result = await mintOne(userItem(PUBLIC_VERSION));
    expect((await revoke(result.linkId, 'tok-apikey')).status).toBe(404);
    expect((await fetchLink(result.url)).status).toBe(302);
    expect((await revoke(result.linkId)).status).toBe(204);
    expect((await fetchLink(result.url)).status).toBe(404);
  });
});

describe('reuse', () => {
  it('returns the same link for the same credential, file and user', async () => {
    const first = await mintOne(userItem(PUBLIC_VERSION));
    const second = await mintOne(userItem(PUBLIC_VERSION));
    expect(second).toMatchObject({ ok: true, reused: true, url: first.url, linkId: first.linkId });
  });

  it('mints a new link for another user', async () => {
    const first = await mintOne(userItem(PUBLIC_VERSION, USER));
    const other = await mintOne(userItem(PUBLIC_VERSION, OWNER));
    expect(other.reused).toBe(false);
    expect(other.url).not.toBe(first.url);
  });

  it('mints a new link when the existing one has less than the minimum left', async () => {
    const first = await mintOne(userItem(PUBLIC_VERSION, USER, { ttlSeconds: 3600 }));
    const second = await mintOne(userItem(PUBLIC_VERSION));
    expect(second.reused).toBe(false);
    expect(second.url).not.toBe(first.url);
  });

  // Invariant guard: the provider floor (providerLinkMinReuseMs, at least 70 min) is for provider
  // links only. A user link with 1h left is reused under a 10 min env floor, never re-minted.
  it('reuses a user link down to DOWNLOAD_LINK_MIN_REUSE_SECONDS itself, under the provider floor', async () => {
    setEnv({ DOWNLOAD_LINK_MIN_REUSE_SECONDS: 600 });
    const first = await mintOne(userItem(PUBLIC_VERSION, USER, { ttlSeconds: 3600 }));
    const second = await mintOne(userItem(PUBLIC_VERSION));
    expect(second).toMatchObject({ ok: true, reused: true, url: first.url, linkId: first.linkId });
  });

  it('mints fresh after the secret rotates rather than returning a dead URL', async () => {
    const first = await mintOne(userItem(PUBLIC_VERSION));
    setEnv({ DOWNLOAD_LINK_SECRET: 'rotated-secret-abcdef0123456789abcdef' });
    const second = await mintOne(userItem(PUBLIC_VERSION));
    expect(second.reused).toBe(false);
    expect(second.url).not.toBe(first.url);
    // Both work: a rotation changes what can be rebuilt, not which links are valid.
    expect((await fetchLink(first.url)).status).toBe(302);
    expect((await fetchLink(second.url)).status).toBe(302);
  });

  it('never returns a link that outlives the lifetime asked for', async () => {
    const long = await mintOne(userItem(PUBLIC_VERSION));
    const short = await mintOne(userItem(PUBLIC_VERSION, USER, { ttlSeconds: 7200 }));
    expect(short.reused).toBe(false);
    expect(short.url).not.toBe(long.url);
    expect(Date.parse(short.expiresAt)).toBeLessThan(Date.parse(long.expiresAt));
  });

  it('treats a short secret as no secret', async () => {
    setEnv({ DOWNLOAD_LINK_SECRET: 'too-short' });
    const first = await mintOne(userItem(PUBLIC_VERSION));
    const second = await mintOne(userItem(PUBLIC_VERSION));
    expect(second.reused).toBe(false);
    expect(second.url).not.toBe(first.url);
  });

  it('never reuses without a secret', async () => {
    setEnv({ DOWNLOAD_LINK_SECRET: undefined });
    const first = await mintOne(userItem(PUBLIC_VERSION));
    const second = await mintOne(userItem(PUBLIC_VERSION));
    expect(second.reused).toBe(false);
    expect(second.url).not.toBe(first.url);
  });
});

describe('mint limits', () => {
  it('🔴 writes the link and the mint windows to the cache cluster, nothing to system Redis', async () => {
    const result = await mintOne(userItem(PUBLIC_VERSION));
    expect(clusterMultiKeys.some((key) => key.startsWith('dl:mint-rate:'))).toBe(true);
    expect(clusterMultiKeys.some((key) => key.startsWith('dl:link:'))).toBe(true);
    expect(store.has(`dl:linkid:${result.linkId}`)).toBe(true);
    expect(sysMultiKeys).toEqual([]);
    expect(sysStore.size).toBe(0);
  });

  it('answers an item 429 past the per-user limit', async () => {
    setEnv({ DOWNLOAD_LINK_MINT_LIMIT_PER_USER: 2 });
    const res = await mint([
      userItem(PUBLIC_VERSION),
      userItem(GENERATION_ONLY),
      userItem(PUBLIC_VERSION),
    ]);
    expect(res.body.items[2]).toEqual({
      ok: false,
      status: 429,
      error: 'rate-limited',
      rateLimit: { retryAfterSeconds: expect.any(Number), retryAt: expect.any(String) },
    });
  });

  it('never grants past the per-user limit across concurrent calls', async () => {
    setEnv({ DOWNLOAD_LINK_MINT_LIMIT_PER_USER: 5 });
    const batch = () =>
      mint(Array.from({ length: 4 }, (_, i) => userItem(i % 2 ? PUBLIC_VERSION : GENERATION_ONLY)));
    const calls = await Promise.all([batch(), batch(), batch()]);
    const items = calls.flatMap((res) => res.body.items);
    expect(items.filter((item: { ok: boolean }) => item.ok)).toHaveLength(5);
    expect(items.filter((item: { status?: number }) => item.status === 429)).toHaveLength(7);
  });

  it('grants the earliest items in request order when a call crosses the limit', async () => {
    setEnv({ DOWNLOAD_LINK_MINT_LIMIT_PER_USER: 3 });
    const res = await mint(Array.from({ length: 6 }, () => userItem(PUBLIC_VERSION)));
    expect(res.body.items.map((item: { ok: boolean }) => item.ok)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
  });

  it('answers the whole call 429 with Retry-After past the per-credential limit', async () => {
    setEnv({ DOWNLOAD_LINK_MINT_LIMIT_PER_CREDENTIAL: 2 });
    const res = await mint([
      userItem(PUBLIC_VERSION),
      userItem(GENERATION_ONLY),
      userItem(PUBLIC_VERSION),
    ]);
    expect(res.status).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('a mint window key carries its TTL from the first take', async () => {
    await mintOne(userItem(PUBLIC_VERSION));
    const windows = [...store.entries()].filter(([key]) => key.startsWith('dl:mint-rate:'));
    expect(windows.length).toBeGreaterThan(0);
    for (const [key, entry] of windows) expect(entry.expiresAt, key).not.toBeNull();
  });

  it('a hung cache cluster refuses the take by its deadline, not stalling the mint', async () => {
    redisMock.redis.multi.mockImplementation(() => {
      const chain: Record<string, unknown> = {
        exec: () => new Promise(() => undefined),
      };
      for (const name of ['set', 'incr', 'incrBy', 'expire']) chain[name] = () => chain;
      return chain;
    });
    const STILL_HUNG = 'takeMintBudget still pending 3s after the cluster stopped answering';
    const outcome = await Promise.race([
      takeMintBudget('user:1', 1, 10, Date.now()).then(
        () => 'takeMintBudget resolved against a hung cluster',
        (err: unknown) => err
      ),
      new Promise((resolve) => setTimeout(() => resolve(STILL_HUNG), 3_000)),
    ]);
    expect(outcome).toMatchObject({ name: 'ClusterCacheUnavailableError', reason: 'timeout' });
  });
});

describe('on the cache cluster', () => {
  it('🔴 a mint, its use, a revoke and a cascade each keep every MULTI and script in one slot', async () => {
    // The cluster fake refuses a cross-slot MULTI or script, so any such request fails the route.
    const a = await mintOne(userItem(PUBLIC_VERSION), 'tok-apikey');
    const again = await mintOne(userItem(PUBLIC_VERSION), 'tok-apikey');
    expect(again.linkId).toBe(a.linkId);
    expect((await fetchLink(a.url)).status).toBe(302);
    const b = await mintOne(userItem(GENERATION_ONLY), 'tok-apikey');
    expect((await revoke(b.linkId, 'tok-apikey')).status).toBe(204);
    expect((await fetchLink(b.url)).status).toBe(404);
    await revokeLinksOfRevokedCredentials([{ kind: 'apikey', id: '555' }]);
    expect((await fetchLink(a.url)).status).toBe(404);
    expect(clusterMultiKeys.length).toBeGreaterThan(0);
  });

  it('🔴 revokes a link by linkId after the cluster evicted its linkid key', async () => {
    const result = await mintOne(userItem(PUBLIC_VERSION));
    expect(store.delete(`dl:linkid:${result.linkId}`)).toBe(true);
    expect((await fetchLink(result.url)).status).toBe(302);
    expect((await revoke(result.linkId)).status).toBe(204);
    expect((await fetchLink(result.url)).status).toBe(404);
  });

  it('still refuses a revoke from another credential when the linkid key is gone', async () => {
    const result = await mintOne(userItem(PUBLIC_VERSION));
    store.delete(`dl:linkid:${result.linkId}`);
    expect((await revoke(result.linkId, 'tok-apikey')).status).toBe(404);
    expect((await fetchLink(result.url)).status).toBe(302);
  });

  it('writes the link hash before any key that names it', async () => {
    const order: string[] = [];
    const multi = redisMock.redis.multi.getMockImplementation()!;
    redisMock.redis.multi.mockImplementation(() => {
      const chain = multi() as Record<string, (...a: unknown[]) => unknown>;
      const hSet = chain.hSet;
      chain.hSet = (...a: unknown[]) => {
        order.push(String(a[0]));
        return hSet(...a);
      };
      return chain;
    });
    const set = redisMock.redis.set.getMockImplementation()!;
    redisMock.redis.set.mockImplementation((key: string, ...rest: unknown[]) => {
      order.push(key);
      return set(key, ...rest);
    });
    await mintOne(userItem(PUBLIC_VERSION));
    const first = order.findIndex((k) => k.startsWith('dl:link:'));
    expect(first).toBe(0);
    expect(order.slice(1).map((k) => k.split(':').slice(0, 2).join(':'))).toEqual([
      'dl:linkid',
      'dl:reuse',
    ]);
  });
});

/** Moves a minted link's keys from the cluster to system Redis, as if minted before the move. */
function moveLinkToSys(linkId: string) {
  const hashKey = store.get(`dl:linkid:${linkId}`);
  if (hashKey?.type !== 'string') throw new Error(`no link ${linkId}`);
  for (const key of [...store.keys()]) {
    if (key.startsWith('dl:mint-rate:') || key.startsWith('dl:reuse:')) continue;
    if (key.startsWith('dl:links:cred:')) {
      const entry = store.get(key)!;
      if (entry.type === 'set' && entry.value.has(hashKey.value)) {
        sysStore.set(key, entry);
        store.delete(key);
      }
      continue;
    }
    if (key === `dl:linkid:${linkId}` || key === `dl:link:${hashKey.value}`) {
      sysStore.set(key, store.get(key)!);
      store.delete(key);
    }
  }
}

describe('links minted before the move to the cache cluster', () => {
  // The fallback these links need closes on a real date.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(DOWNLOAD_LINK_SYS_FALLBACK_UNTIL.getTime() - 24 * 3600_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('pins the end of the system Redis fallback past the longest link life', () => {
    expect(DOWNLOAD_LINK_SYS_FALLBACK_UNTIL.toISOString()).toBe('2027-01-15T00:00:00.000Z');
  });

  it('🔴 still serve, counting each fetch in system Redis', async () => {
    const result = await mintOne(userItem(PUBLIC_VERSION));
    moveLinkToSys(result.linkId);
    expect((await fetchLink(result.url)).status).toBe(302);
    expect((await fetchLink(result.url)).status).toBe(302);
    const hash = [...sysStore.entries()].find(([k]) => k.startsWith('dl:link:'))![1];
    expect(hash.type === 'hash' && hash.value.get('fetches')).toBe('2');
    expect([...store.keys()].filter((k) => k.startsWith('dl:link:'))).toEqual([]);
  });

  it('🔴 revoke by linkId, and by their credential', async () => {
    const one = await mintOne(userItem(PUBLIC_VERSION), 'tok-apikey');
    const two = await mintOne(userItem(GENERATION_ONLY), 'tok-apikey');
    moveLinkToSys(one.linkId);
    moveLinkToSys(two.linkId);
    expect((await revoke(one.linkId, 'tok-apikey')).status).toBe(204);
    expect((await fetchLink(one.url)).status).toBe(404);
    expect((await fetchLink(two.url)).status).toBe(302);
    await revokeLinksOfRevokedCredentials([{ kind: 'apikey', id: '555' }]);
    expect((await fetchLink(two.url)).status).toBe(404);
    expect([...sysStore.keys()].filter((k) => k.startsWith('dl:'))).toEqual([]);
  });
});

describe('provider links', () => {
  const ORCH: DownloadLinkCredential = { kind: 'apikey', id: '555' };
  const UNPUBLISHED = 120;
  const mintFor = (modelVersionId: number, now?: number, credential = ORCH) =>
    mintProviderLink(
      credential,
      { provider: 'orchestrator', modelVersionId, fileId: fileOf(modelVersionId) },
      now
    );
  const minted = async (modelVersionId: number, now?: number) => {
    const result = await mintFor(modelVersionId, now);
    if (!result?.ok) throw new Error(`no link: ${JSON.stringify(result)}`);
    return result;
  };

  beforeEach(() => {
    setEnv({ DOWNLOAD_LINK_PROVIDER_API_KEY_IDS: ['555'] });
    version(UNPUBLISHED, { status: 'Unpublished' });
  });

  it.each([
    ['a private version', PRIVATE_VERSION],
    ['an unpublished version', UNPUBLISHED],
  ])('serves %s to the provider as itself', async (_name, versionId) => {
    const { url } = await minted(versionId);
    const res = await fetchLink(url);
    expect(res.status).toBe(302);
    expect(res.location).toMatch(`https://storage.example/${fileOf(versionId)}?`);
    expect(mockModelVersionEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'GenerationFetch', provider: 'orchestrator' })
    );
    expect(mockCountProviderDownload).toHaveBeenCalledWith('orchestrator', 'granted', 'nonpublic');
    expect(mockResolveDownloadUrl).toHaveBeenCalledWith(
      fileOf(versionId),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ expiresInSeconds: 21600 })
    );
  });

  it('refuses a taken-down version at mint, and at use once taken down', async () => {
    expect(await mintFor(TAKEN_DOWN)).toMatchObject({ ok: false });
    const { url } = await minted(PUBLIC_VERSION);
    world.versions.get(PUBLIC_VERSION)!.mode = 'TakenDown';
    clearGateReadCache();
    expect((await fetchLink(url)).status).toBe(404);
  });

  it('has no fetch cap', async () => {
    const { url } = await minted(PUBLIC_VERSION);
    const statuses = new Set<number>();
    for (let i = 0; i < 10 * 50; i++) statuses.add((await fetchLink(url)).status);
    expect([...statuses]).toEqual([302]);
  });

  it('is never handed to a credential missing from either allowlist', async () => {
    setEnv({ DOWNLOAD_LINK_PROVIDER_API_KEY_IDS: ['777'] });
    expect(await mintFor(PUBLIC_VERSION)).toBeNull();
    expect(await mintFor(PUBLIC_VERSION, undefined, { kind: 'apikey', id: '777' })).toBeNull();
    expect(store.size).toBe(0);
  });

  it.each(['DOWNLOAD_LINK_API_KEY_IDS', 'DOWNLOAD_LINK_PROVIDER_API_KEY_IDS'])(
    'dies at use once its credential leaves %s',
    async (allowlist) => {
      const { url } = await minted(PUBLIC_VERSION);
      setEnv({ [allowlist]: [] });
      expect((await fetchLink(url)).status).toBe(404);
    }
  );

  describe('to a weights-locked version', () => {
    const LOCKED = 130;
    beforeEach(() => version(LOCKED, { flags: ModelVersionFlag.WeightsLocked }));

    it('are refused to a provider-list key that is not on the locked list', async () => {
      expect(await mintFor(LOCKED)).toMatchObject({ ok: false });
      expect(store.size).toBe(0);
    });

    it('serve the locked-list key, and die at use once it leaves that list', async () => {
      setEnv({ LOCKED_WEIGHTS_API_KEY_IDS: ['555'] });
      const { url } = await minted(LOCKED);
      expect((await fetchLink(url)).status).toBe(302);
      setEnv({ LOCKED_WEIGHTS_API_KEY_IDS: [] });
      clearGateReadCache();
      expect((await fetchLink(url)).status).toBe(404);
    });
  });

  it('records at most one download however many times the link is fetched', async () => {
    const { url } = await minted(PRIVATE_VERSION);
    for (let i = 0; i < 3; i++) expect((await fetchLink(url)).status).toBe(302);
    expect(mockModelVersionEvent).toHaveBeenCalledTimes(1);
    expect(mockCountProviderDownload).toHaveBeenCalledTimes(1);
  });

  it('records its first fetch once provider links are back on, not one refused while off', async () => {
    const { url } = await minted(PRIVATE_VERSION);
    mockIsFlipt.mockImplementation(
      async (_flag: string, _entityId?: string, context?: Record<string, string>) =>
        context?.mode === 'api'
    );
    expect((await fetchLink(url)).status).toBe(404);
    mockIsFlipt.mockResolvedValue(true);
    expect((await fetchLink(url)).status).toBe(302);
    expect(mockModelVersionEvent).toHaveBeenCalledTimes(1);
  });

  it("does not spend a user link's fetch cap while only provider links are on", async () => {
    const { url } = await mintOne(userItem(PUBLIC_VERSION));
    mockIsFlipt.mockImplementation(
      async (_flag: string, _entityId?: string, context?: Record<string, string>) =>
        context?.mode === 'provider'
    );
    for (let i = 0; i < 60; i++) expect((await fetchLink(url)).status).toBe(404);
    mockIsFlipt.mockResolvedValue(true);
    expect((await fetchLink(url)).status).toBe(302);
  });

  it('takes mint budget for fresh mints only', async () => {
    setEnv({ DOWNLOAD_LINK_MINT_LIMIT_PER_CREDENTIAL: 2 });
    const now = Date.now();
    const first = await minted(PUBLIC_VERSION, now);
    for (let i = 0; i < 5; i++)
      expect(await mintFor(PUBLIC_VERSION, now)).toMatchObject({ ok: true, url: first.url });
    expect(await mintFor(PRIVATE_VERSION, now)).toMatchObject({ ok: true, reused: false });
    expect(await mintFor(UNPUBLISHED, now)).toMatchObject({ ok: false, error: 'rate-limited' });
  });

  it.each([7200, 600, 0])(
    'is minted fresh by a refresh at the X-Expires it was served with, an hour or more before it expires (DOWNLOAD_LINK_MIN_REUSE_SECONDS=%i)',
    async (reuseSeconds) => {
      setEnv({ DOWNLOAD_LINK_MIN_REUSE_SECONDS: reuseSeconds });
      const now = Date.now();
      const first = await minted(PUBLIC_VERSION, now);
      const expires = (link: { expiresAt: string }, at: number) =>
        miniResponseExpiresAt({
          now: at,
          moderation: false,
          downloadLinkExpiresAt: Date.parse(link.expiresAt),
        })!;
      // The first X-Expires is already the refresh point, and the refresh there is a fresh link,
      // with time left on the old one for a refetch that is slow or fails for a while.
      const at = expires(first, now);
      expect(at).toBeGreaterThan(now + 60 * 60 * 1000);
      expect(Date.parse(first.expiresAt) - at).toBeGreaterThanOrEqual(60 * 60 * 1000);
      const link = await minted(PUBLIC_VERSION, at);
      expect(link.url).not.toBe(first.url);
      expect(expires(link, at)).toBeGreaterThan(at);
    }
  );

  it('answers the mint route 503 and serves provider links when the flag is on for provider only', async () => {
    const apiLink = await mintOne(userItem(PUBLIC_VERSION));
    mockIsFlipt.mockImplementation(
      async (_flag: string, _entityId?: string, context?: Record<string, string>) =>
        context?.mode === 'provider'
    );
    expect((await mint([userItem(PUBLIC_VERSION)])).status).toBe(503);
    expect((await fetchLink(apiLink.url)).status).toBe(404);
    const { url } = await minted(PUBLIC_VERSION);
    expect((await fetchLink(url)).status).toBe(302);
  });

  describe('is a no-op, minting and storing nothing', () => {
    it('without DOWNLOAD_LINK_SECRET', async () => {
      setEnv({ DOWNLOAD_LINK_SECRET: undefined });
      expect(await mintFor(PUBLIC_VERSION)).toBeNull();
      expect(await mintFor(PUBLIC_VERSION)).toBeNull();
      expect(store.size).toBe(0);
    });

    it('with a DOWNLOAD_LINK_SECRET too short to use', async () => {
      setEnv({ DOWNLOAD_LINK_SECRET: 'short' });
      expect(await mintFor(PUBLIC_VERSION)).toBeNull();
      expect(store.size).toBe(0);
    });

    it('while the flag is off or missing', async () => {
      mockIsFlipt.mockResolvedValue(false);
      expect(await mintFor(PUBLIC_VERSION)).toBeNull();
      mockIsFlipt.mockRejectedValue(new Error('flag missing'));
      expect(await mintFor(PUBLIC_VERSION)).toBeNull();
      expect(store.size).toBe(0);
    });
  });
});

describe('API-key minters under bearer-scope-tighten', () => {
  beforeEach(() => {
    mockFliptVariant.mockReset();
  });

  // The default system-account key's read scopes.
  const SYSTEM_ACCOUNT_SCOPE = TokenScope.UserRead | TokenScope.ModelsRead | TokenScope.MediaRead;

  function keyWithScope(tokenScope: bigint) {
    mockSessions.set('tok-apikey', {
      ...(mockSessions.get('tok-apikey') as object),
      tokenScope,
    });
    world.apiKeys.set(555, { expiresAt: null, tokenScope: 0, tokenScopeWide: tokenScope });
  }

  it('enforce: 403s an allowlisted key with no model-read scope, and mints nothing', async () => {
    mockFliptVariant.mockResolvedValue('enforce');
    keyWithScope(TokenScope.UserRead);
    expect((await mint([userItem(PUBLIC_VERSION)], 'tok-apikey')).status).toBe(403);
    expect(store.size).toBe(0);
  });

  it('log: the same key still mints, and the shortfall is logged', async () => {
    mockFliptVariant.mockResolvedValue('log');
    keyWithScope(TokenScope.UserRead);
    expect((await mintOne(userItem(PUBLIC_VERSION), 'tok-apikey')).ok).toBe(true);
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'bearer-scope-refused',
        payload: expect.objectContaining({ route: 'download-link-mint', apiKeyId: 555 }),
      })
    );
  });

  it.each([
    ['the default system-account key', SYSTEM_ACCOUNT_SCOPE],
    ['a key holding AIServicesRead only', TokenScope.AIServicesRead],
  ])('enforce: %s mints and its link is served', async (_label, scope) => {
    mockFliptVariant.mockResolvedValue('enforce');
    keyWithScope(scope);
    const { url } = await mintOne(userItem(PUBLIC_VERSION), 'tok-apikey');
    expect((await fetchLink(url)).status).toBe(302);
  });

  it('enforce: narrowing the key after the mint ends its links', async () => {
    mockFliptVariant.mockResolvedValue('enforce');
    keyWithScope(SYSTEM_ACCOUNT_SCOPE);
    const { url } = await mintOne(userItem(PUBLIC_VERSION), 'tok-apikey');
    // The live check reads the row's wide column when set, as the mint's session does.
    world.apiKeys.set(555, { expiresAt: null, tokenScope: 0, tokenScopeWide: TokenScope.UserRead });
    expect((await fetchLink(url)).status).toBe(404);
  });

  it('enforce: the live check reads the legacy column when the wide one is unset', async () => {
    mockFliptVariant.mockResolvedValue('enforce');
    keyWithScope(SYSTEM_ACCOUNT_SCOPE);
    const { url } = await mintOne(userItem(PUBLIC_VERSION), 'tok-apikey');
    world.apiKeys.set(555, {
      expiresAt: null,
      tokenScope: Number(TokenScope.ModelsRead),
      tokenScopeWide: null,
    });
    expect((await fetchLink(url)).status).toBe(302);
  });

  it('log: a narrowed key’s links are still served', async () => {
    mockFliptVariant.mockResolvedValue('log');
    keyWithScope(SYSTEM_ACCOUNT_SCOPE);
    const { url } = await mintOne(userItem(PUBLIC_VERSION), 'tok-apikey');
    world.apiKeys.set(555, { expiresAt: null, tokenScope: 0, tokenScopeWide: TokenScope.UserRead });
    expect((await fetchLink(url)).status).toBe(302);
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'bearer-scope-refused',
        payload: expect.objectContaining({ route: 'download-link-fetch' }),
      })
    );
  });
});
