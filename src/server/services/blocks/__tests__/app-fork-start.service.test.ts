import { S3Client } from '@aws-sdk/client-s3';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AppForkService from '~/server/services/blocks/app-fork.service';
import type * as FeatureFlagsService from '~/server/services/feature-flags.service';

/**
 * FORKABLE APPS, PR 3 — `startAppFork` and the fork session, against the canonical db / redis /
 * env mocks with the REAL zip build, the REAL S3 presigner (only `send` is stubbed) and the REAL
 * App Assistant account gate.
 *
 * Claims, each pinned with the exact error:
 *   - every refusal, in the order the module header lists;
 *   - the seed: built from the parent's LATEST APPROVED commit (never HEAD), files at the archive
 *     root, secrets / dependencies / build output absent BY NAME, `blockId` rewritten;
 *   - the presigned URL: the configured host, https, no port, 10 minutes;
 *   - the fork session is recorded (and is the slug's reservation), released on failure;
 *   - slugs: valid, unique against the database and the session store;
 *   - nothing is written to the database (no approvals, scopes, goods, entitlements).
 */

const m = vi.hoisted(() => ({
  features: { appBlocks: true, appAssistant: true } as Record<string, boolean>,
  forkFlag: true,
  workFlag: true,
  summary: vi.fn(),
  forkable: vi.fn(),
  reconstruct: vi.fn(),
  readBundle: vi.fn(),
  setProvenance: vi.fn<(...args: unknown[]) => Promise<boolean>>().mockResolvedValue(true),
  createSource: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock('@civitai/auth', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  mintAppToken: vi.fn(),
}));
vi.mock('~/server/http/orchestrator/api-key-spend', () => ({
  bustBuzzLimitCache: vi.fn(async () => undefined),
  deleteAuthSubject: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/orchestrator/civitai', () => ({
  invalidateCivitaiUser: vi.fn(async () => undefined),
  revokeCivitaiUserTokens: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/blocks/dev-tunnel-frame.service', () => ({
  resolveDevTunnelFrame: vi.fn(),
}));
vi.mock('~/server/services/feature-flags.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsService>()),
  getFeatureFlagsAsync: vi.fn(async () => m.features),
}));
vi.mock('~/server/services/app-blocks-flag', () => ({
  isAppBlocksForkEnabled: vi.fn(async () => m.forkFlag),
  isAppBlocksWorkEnabled: vi.fn(async () => m.workFlag),
  isAppBlocksDevTunnelEnabled: vi.fn(async () => false),
}));
vi.mock('~/server/services/blocks/app-listing.service', () => ({
  getStoreVisibleListingSummary: m.summary,
}));
vi.mock('~/server/services/blocks/app-fork.service', async (importOriginal) => ({
  ...(await importOriginal<typeof AppForkService>()),
  readListingForkable: m.forkable,
  setPublishRequestForkProvenance: m.setProvenance,
}));
vi.mock('~/server/services/blocks/publish-request.service', () => ({
  reconstructBundleFromForgejo: m.reconstruct,
  readRequestBundle: m.readBundle,
}));
// The fork's source repo: its own service, pinned in `app-source-repo.service.test.ts`. Here only
// what the start hands it (and that the start never depends on it).
vi.mock('~/server/services/blocks/app-source-repo.service', () => ({
  createForkSourceRepo: m.createSource,
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { calledHybridNodes } from '~/__tests__/mocks/hybrid';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { REDIS_KEYS, REDIS_SYS_KEYS } from '~/server/redis/client';
import { FORKABLE_OFFSITE_MESSAGE } from '~/server/services/blocks/app-fork.service';
import {
  FORK_BUSY_MESSAGE,
  FORK_NOT_ALLOWED_MESSAGE,
  FORK_NO_APPROVED_VERSION_MESSAGE,
  FORK_PARENT_UNAVAILABLE_MESSAGE,
  FORK_RATE_LIMITED_MESSAGE,
  FORK_SETTING_DISABLED_MESSAGE,
  FORK_SOURCE_UNREADABLE_MESSAGE,
  FORK_UNAVAILABLE_HERE_MESSAGE,
} from '~/shared/constants/app-fork.constants';
import type { SessionUser } from '~/types/session';
import {
  WORK_APP_UNAVAILABLE_MESSAGE,
  WORK_BLOCK_ID_MISMATCH_MESSAGE,
  WORK_BUSY_MESSAGE,
  WORK_SETTING_DISABLED_MESSAGE,
  WORK_SOURCE_UNREADABLE_MESSAGE,
} from '~/shared/constants/app-work.constants';
import { rateLimitMetaOf } from '~/server/utils/rate-limit-error';

const {
  FORK_SESSION_TTL_SECONDS,
  applyForkSessionToFirstPublishRequest,
  buildForkSeedZip,
  forkSeedExclusionReason,
  forkSlugFor,
  getForkSessionForUser,
  isValidForkSlug,
  startAppFork,
} = await import('~/server/services/blocks/app-fork-start.service');
const { startAppWork, getWorkFingerprint } = await import(
  '~/server/services/blocks/app-work-start.service'
);
const { sourceFingerprint } = await import('~/shared/utils/app-source-fingerprint');
const { checkStorageMigrations } = await import('~/server/services/apps/storage-schema-migrations');
const { appStorageScopeErrors, parseManifestStorage } = await import(
  '~/shared/constants/block-storage.constants'
);

// ---------------------------------------------------------------------------
// Fixtures — pairwise distinct, and distinct from every constant the assertions name.
// ---------------------------------------------------------------------------

const SEED_HOST = 'seeds.fork-store.test';
const PARENT_LISTING = 'apl_parent_5101';
const PARENT_BLOCK = 'ab_parent_5102';
const PARENT_SLUG = 'pixel-garden';
const PARENT_NAME = 'Pixel Garden';
const APPROVED_SHA = 'c0ffee'.repeat(6) + 'beef'; // 40 hex
const HEAD_SHA = 'deadbeef'.repeat(5); // what a branch HEAD would be — never used
const FORKER_ID = 8101;
const OTHER_USER_ID = 8102;

const forker = {
  id: FORKER_ID,
  username: 'forker',
  isModerator: false,
  onboarding: 0x1f,
  emailVerified: new Date('2026-01-01T00:00:00Z'),
} as unknown as SessionUser;

/** The parent's approved source, including every kind of file a seed must leave out. */
const PARENT_FILES: Record<string, string> = {
  'block.manifest.json': JSON.stringify({
    blockId: PARENT_SLUG,
    name: PARENT_NAME,
    version: '1.4.0',
    scopes: ['ai:write:budgeted'],
    // The PARENT's repository — must not become the fork's "Source" link.
    repository: 'https://github.com/parent-author/pixel-garden',
  }),
  'README.md': '# Pixel Garden',
  'src/index.ts': 'export const garden = 1;',
  'src/build/helper.ts': 'export const nestedBuildDirIsSource = true;',
  '.env': 'SECRET=parent-secret',
  '.env.local': 'SECRET=parent-local',
  'config/.env.production': 'SECRET=parent-prod',
  '.git/config': '[core]',
  'node_modules/left-pad/index.js': 'module.exports = 1;',
  'packages/ui/node_modules/react/index.js': 'module.exports = 2;',
  'dist/bundle.js': 'built();',
  '.next/server/page.js': 'built();',
  'keys/server.pem': '-----BEGIN PRIVATE KEY-----',
  'deploy/tls.key': 'private',
  id_ed25519: 'ssh private',
  '.ssh/id_rsa.pub': 'ssh public',
  '.npmrc': '//registry/:_authToken=parent-token',
  '.yarnrc.yml': 'npmAuthToken: parent-yarn-token',
  '.dev.vars': 'API_KEY=parent-wrangler',
  '.aws/credentials': '[default]',
  '.pgpass': 'db:5432:*:u:p',
  '.docker/config.json': '{"auths":{}}',
  'android/app/release.jks': 'keystore',
  'secrets/credentials.json': '{"client_secret":"x"}',
};
const EXCLUDED = [
  '.env',
  '.env.local',
  'config/.env.production',
  '.git/config',
  'node_modules/left-pad/index.js',
  'packages/ui/node_modules/react/index.js',
  'dist/bundle.js',
  '.next/server/page.js',
  'keys/server.pem',
  'deploy/tls.key',
  'id_ed25519',
  '.ssh/id_rsa.pub',
  '.npmrc',
  '.yarnrc.yml',
  '.dev.vars',
  '.aws/credentials',
  '.pgpass',
  '.docker/config.json',
  'android/app/release.jks',
  'secrets/credentials.json',
];

async function parentBundle(files: Record<string, string> = PARENT_FILES): Promise<Buffer> {
  const zip = new JSZip();
  for (const [path, content] of Object.entries(files)) zip.file(path, content);
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }));
}

// ---------------------------------------------------------------------------
// A tiny redis: the session store and the rate-limit counters.
// ---------------------------------------------------------------------------

const store = new Map<string, string>();
const counters = new Map<string, number>();
let redisDown = false;

function installRedis() {
  store.clear();
  counters.clear();
  redisDown = false;
  redisMock.sysRedis.get.mockImplementation(async (key: string) => store.get(key) ?? null);
  redisMock.sysRedis.set.mockImplementation(
    async (key: string, value: string, opts?: { NX?: boolean }) => {
      if (opts?.NX && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }
  );
  redisMock.sysRedis.del.mockImplementation(async (key: string) => (store.delete(key) ? 1 : 0));
  // The fork-start windows are on the cache cluster; the fork sessions above stay in system Redis.
  redisMock.redis.multi.mockImplementation(() => {
    let key = '';
    const chain = {
      set: (k: string) => {
        key = k;
        return chain;
      },
      incr: () => chain,
      exec: async () => {
        if (redisDown) throw new Error('redis down');
        const next = (counters.get(key) ?? 0) + 1;
        counters.set(key, next);
        return ['OK', next];
      },
    };
    return chain;
  });
}

const sessionKey = (slug: string) => `${REDIS_SYS_KEYS.BLOCKS.FORK_SESSION}:${slug}`;

// ---------------------------------------------------------------------------
// The database the start reads.
// ---------------------------------------------------------------------------

let takenSlugs = new Set<string>();
let approvedSha: string | null = APPROVED_SHA;
let listingKind = 'onsite';
let blockStatus = 'approved';

function installDb() {
  takenSlugs = new Set();
  approvedSha = APPROVED_SHA;
  listingKind = 'onsite';
  blockStatus = 'approved';
  dbMock.dbRead.appListing.findFirst.mockImplementation(
    async (args: { where: { id?: string; slug?: string } }) => {
      if (args.where.slug) return takenSlugs.has(args.where.slug) ? { id: 'apl_taken_5199' } : null;
      if (args.where.id === PARENT_LISTING)
        return {
          kind: listingKind,
          appBlock:
            listingKind === 'onsite'
              ? // The block row's own currentVersionSha is a DIFFERENT sha: the fork must use the
                // approved request's, not this.
                {
                  id: PARENT_BLOCK,
                  blockId: PARENT_SLUG,
                  status: blockStatus,
                  currentVersionSha: HEAD_SHA,
                }
              : null,
        };
      return null;
    }
  );
  dbMock.dbRead.appBlock.findFirst.mockImplementation(
    async (args: { where: { blockId?: string } }) =>
      args.where.blockId && takenSlugs.has(args.where.blockId) ? { id: 'ab_taken_5198' } : null
  );
  dbMock.dbRead.appBlockPublishRequest.findFirst.mockImplementation(
    async (args: { where: { status?: string; slug?: string; appBlockId?: string } }) => {
      if (args.where.status === 'approved' && args.where.appBlockId === PARENT_BLOCK)
        return approvedSha ? { forgejoCommitSha: approvedSha } : null;
      return null;
    }
  );
}

let putBodies: Buffer[] = [];
/** Every S3 command sent: its class and key. */
let s3Commands: Array<{ command: string; key: unknown }> = [];
let sendSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  vi.clearAllMocks();
  installRedis();
  installDb();
  m.features = { appBlocks: true, appAssistant: true };
  m.forkFlag = true;
  m.summary.mockResolvedValue({ id: PARENT_LISTING, slug: PARENT_SLUG, name: PARENT_NAME });
  m.forkable.mockResolvedValue({ available: true, forkable: true });
  m.reconstruct.mockImplementation(async () => parentBundle());
  m.createSource.mockResolvedValue({ kind: 'created' });
  setEnv({
    APP_FORK_SEED_S3_ENDPOINT: `https://${SEED_HOST}`,
    APP_FORK_SEED_S3_BUCKET: 'fork-seed-bucket-test',
    APP_FORK_SEED_S3_ACCESS_KEY_ID: 'AKIAFORKTEST',
    APP_FORK_SEED_S3_SECRET_ACCESS_KEY: 'fork-test-secret',
  });
  putBodies = [];
  s3Commands = [];
  sendSpy = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
    const input = (command as { input?: { Body?: unknown } }).input;
    if (input?.Body) putBodies.push(input.Body as Buffer);
    s3Commands.push({
      command: (command as { constructor: { name: string } }).constructor.name,
      key: (input as { Key?: unknown } | undefined)?.Key,
    });
    return {} as never;
  });
});

afterEach(() => {
  sendSpy.mockRestore();
});

const start = (over: Partial<Parameters<typeof startAppFork>[0]> = {}) =>
  startAppFork({
    user: forker,
    listingId: PARENT_LISTING,
    scope: 'full',
    redCapable: false,
    viewerBrowsingLevel: undefined,
    ...over,
  });

// ---------------------------------------------------------------------------

describe('startAppFork — refusals (exact errors)', () => {
  it('a BANNED account is refused with App Assistant’s own message; nothing is read', async () => {
    await expect(
      start({ user: { ...forker, bannedAt: new Date('2026-02-02T00:00:00Z') } as SessionUser })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'You cannot perform this action because your account has been banned',
    });
    expect(m.summary).not.toHaveBeenCalled();
  });

  it('a user without App Assistant is refused', async () => {
    m.features = { appBlocks: true, appAssistant: false };
    await expect(start()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'App Assistant is not available on this account',
    });
    expect(m.summary).not.toHaveBeenCalled();
  });

  it('the app-blocks-fork flag OFF is refused', async () => {
    m.forkFlag = false;
    await expect(start()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: FORK_SETTING_DISABLED_MESSAGE,
    });
    expect(m.summary).not.toHaveBeenCalled();
  });

  it('no seed store in this environment is refused before any read', async () => {
    setEnv({ APP_FORK_SEED_S3_ENDPOINT: undefined });
    await expect(start()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: FORK_UNAVAILABLE_HERE_MESSAGE,
    });
    expect(m.summary).not.toHaveBeenCalled();
  });

  it('🔴 a parent that is not PUBLICLY visible (hidden, removed, restricted) reads as missing', async () => {
    // Everything else about this parent would pass: the visibility check is the only refusal.
    m.summary.mockResolvedValue(null);
    await expect(
      start({ scope: 'full', redCapable: true, viewerBrowsingLevel: 13 })
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: FORK_PARENT_UNAVAILABLE_MESSAGE,
    });
    // Asked at the PUBLIC floor whoever the viewer is, under the viewer's own scope and (🔴) the
    // viewer's own browsing level — an R/X parent needs that rating in it (13 = PG|R|X).
    expect(m.summary).toHaveBeenCalledWith(
      { id: PARENT_LISTING },
      { redCapable: true, scope: 'full', floor: 'public', viewerBrowsingLevel: 13 }
    );
    expect(m.reconstruct).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it('a parent whose author has not opted in is refused (and so is an unmigrated environment)', async () => {
    m.forkable.mockResolvedValue({ available: true, forkable: false });
    await expect(start()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: FORK_NOT_ALLOWED_MESSAGE,
    });
    m.forkable.mockResolvedValue({ available: false, forkable: false });
    await expect(start()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: FORK_NOT_ALLOWED_MESSAGE,
    });
    expect(m.reconstruct).not.toHaveBeenCalled();
  });

  it('an off-site parent (no source here) is refused', async () => {
    listingKind = 'offsite';
    await expect(start()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: FORKABLE_OFFSITE_MESSAGE,
    });
  });

  it('a parent with no approved commit is refused', async () => {
    approvedSha = null;
    await expect(start()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: FORK_NO_APPROVED_VERSION_MESSAGE,
    });
    expect(m.reconstruct).not.toHaveBeenCalled();
  });

  it('a malformed approved sha is refused the same way', async () => {
    approvedSha = 'main';
    await expect(start()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: FORK_NO_APPROVED_VERSION_MESSAGE,
    });
  });

  it('rate limit: 5 an hour — the 6th start is refused', async () => {
    for (let i = 0; i < 5; i++) await expect(start()).resolves.toBeTruthy();
    const refused = await start().catch((err: unknown) => err);
    expect(refused).toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: FORK_RATE_LIMITED_MESSAGE,
    });
    // A product allowance: the meta names the hourly window and carries its counts.
    const meta = rateLimitMetaOf(refused);
    expect(meta).toEqual({
      retryAfterSeconds: expect.any(Number),
      retryAt: expect.any(String),
      id: 'apps.fork-starts-hourly',
      kind: 'product',
      limit: 5,
      used: 6,
      remaining: 0,
      windowSeconds: 3600,
      resetAt: expect.any(String),
    });
    expect(meta!.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(meta!.retryAfterSeconds).toBeLessThanOrEqual(3600);
    expect(m.reconstruct).toHaveBeenCalledTimes(5);
    // The windows are counted on the cache cluster, not in system Redis.
    expect([...counters.keys()].sort()).toEqual([
      `system:blocks:fork-rate-limit:${FORKER_ID}:3600`,
      `system:blocks:fork-rate-limit:${FORKER_ID}:86400`,
    ]);
    expect(redisMock.sysRedis.multi).not.toHaveBeenCalled();
  });

  it('rate limit: 20 a day — refused past it even with the hour window fresh', async () => {
    counters.set(`${REDIS_KEYS.BLOCKS.FORK_RATE_LIMIT}:${FORKER_ID}:86400`, 20);
    const refused = await start().catch((err: unknown) => err);
    expect(refused).toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: FORK_RATE_LIMITED_MESSAGE,
    });
    expect(rateLimitMetaOf(refused)).toMatchObject({
      id: 'apps.fork-starts-daily',
      kind: 'product',
      limit: 20,
      used: 21,
      remaining: 0,
      windowSeconds: 86_400,
    });
    expect(m.reconstruct).not.toHaveBeenCalled();
  });

  it('rate limit FAILS CLOSED when the counter cannot be read', async () => {
    redisDown = true;
    await expect(start()).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: FORK_BUSY_MESSAGE,
    });
    expect(m.reconstruct).not.toHaveBeenCalled();
  });
});

describe('startAppFork — a successful start', () => {
  it('builds the seed from the APPROVED commit, never HEAD', async () => {
    await start();
    expect(m.reconstruct).toHaveBeenCalledTimes(1);
    expect(m.reconstruct).toHaveBeenCalledWith(PARENT_SLUG, APPROVED_SHA);
    expect(m.reconstruct).not.toHaveBeenCalledWith(PARENT_SLUG, HEAD_SHA);
  });

  it('the seed: files at the root, every exclusion absent by name, blockId rewritten', async () => {
    const result = await start();
    expect(putBodies).toHaveLength(1);
    const zip = await JSZip.loadAsync(putBodies[0]);
    const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
    expect(names.sort()).toEqual(
      ['README.md', 'block.manifest.json', 'src/build/helper.ts', 'src/index.ts'].sort()
    );
    for (const excluded of EXCLUDED) expect(names).not.toContain(excluded);
    // At the ROOT: no wrapper directory every entry shares.
    expect(names).toContain('block.manifest.json');
    const manifest = JSON.parse(await zip.file('block.manifest.json')!.async('string'));
    expect(manifest).toEqual({
      blockId: result.forkSlug,
      name: PARENT_NAME,
      version: '1.4.0',
      scopes: ['ai:write:budgeted'],
    });
    expect(result.seed.bytes).toBe(putBodies[0].length);
    const { createHash } = await import('crypto');
    expect(result.seed.sha256).toBe(createHash('sha256').update(putBodies[0]).digest('hex'));
  });

  it('the presigned URL: the configured host, https, no port, valid 10 minutes', async () => {
    const { seed, forkSlug } = await start();
    const url = new URL(seed.url);
    expect(url.protocol).toBe('https:');
    expect(url.hostname).toBe(SEED_HOST);
    expect(url.port).toBe('');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('600');
    expect(url.pathname).toBe(`/fork-seed-bucket-test/fork-seeds/${forkSlug}/${seed.sha256}.zip`);
  });

  it('records the fork session — the only source of the fork’s provenance', async () => {
    const result = await start();
    expect(result).toMatchObject({
      parentName: PARENT_NAME,
      parentListingId: PARENT_LISTING,
    });
    const recorded = JSON.parse(store.get(sessionKey(result.forkSlug))!);
    expect(recorded).toMatchObject({
      forkSlug: result.forkSlug,
      userId: FORKER_ID,
      parentAppBlockId: PARENT_BLOCK,
      parentCommitSha: APPROVED_SHA,
      parentListingId: PARENT_LISTING,
      parentName: PARENT_NAME,
      seed: result.seed,
    });
    const lastSet = redisMock.sysRedis.set.mock.calls.at(-1)!;
    expect(lastSet[0]).toBe(sessionKey(result.forkSlug));
    expect(lastSet[2]).toEqual({ EX: FORK_SESSION_TTL_SECONDS });
  });

  it('a valid, unique slug: skips one the database holds and one another session reserved', async () => {
    const seen: string[] = [];
    let calls = 0;
    dbMock.dbRead.appBlock.findFirst.mockImplementation(
      async (args: { where: { blockId: string } }) => {
        seen.push(args.where.blockId);
        // The first candidate is an existing app.
        return calls++ === 0 ? { id: 'ab_taken_5197' } : null;
      }
    );
    // The second candidate is free in the database but already reserved by another fork.
    redisMock.sysRedis.set.mockImplementationOnce(async () => null);
    const { forkSlug } = await start();
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(forkSlug).toBe(seen[2]);
    expect(forkSlug).not.toBe(seen[0]);
    expect(forkSlug).not.toBe(seen[1]);
    expect(forkSlug).toMatch(/^pixel-garden-fork-[0-9a-f]{4}$/);
    expect(isValidForkSlug(forkSlug)).toBe(true);
  });

  it('creates the fork’s source repo with exactly the seed’s files, and the SESSION’s parent', async () => {
    const result = await start();
    expect(m.createSource).toHaveBeenCalledTimes(1);
    const arg = m.createSource.mock.calls[0][0] as {
      forkSlug: string;
      userId: number;
      files: Array<{ path: string; content: Buffer }>;
      lineage: unknown;
    };
    expect(arg.forkSlug).toBe(result.forkSlug);
    expect(arg.userId).toBe(FORKER_ID);
    expect(arg.lineage).toEqual({
      parentSlug: PARENT_SLUG,
      parentCommitSha: APPROVED_SHA,
      parentAppBlockId: PARENT_BLOCK,
    });
    // The same files the sandbox seed holds, byte for byte.
    const zip = await JSZip.loadAsync(putBodies[0]);
    const zipped = Object.keys(zip.files)
      .filter((n) => !zip.files[n].dir)
      .sort();
    expect(arg.files.map((f) => f.path).sort()).toEqual(zipped);
    for (const f of arg.files)
      expect(f.content.equals(await zip.file(f.path)!.async('nodebuffer'))).toBe(true);
  });

  it('🔴 FORGERY: a parent manifest naming another parent changes nothing about the lineage', async () => {
    m.reconstruct.mockImplementation(async () =>
      parentBundle({
        ...PARENT_FILES,
        'block.manifest.json': JSON.stringify({
          blockId: 'someone-elses-app',
          name: PARENT_NAME,
          version: '1.4.0',
          forkOf: 'someone-elses-app',
          'Forked-From-App': 'someone-elses-app',
          'Forked-From-Commit': HEAD_SHA,
        }),
      })
    );
    await start();
    expect((m.createSource.mock.calls[0][0] as { lineage: unknown }).lineage).toEqual({
      parentSlug: PARENT_SLUG,
      parentCommitSha: APPROVED_SHA,
      parentAppBlockId: PARENT_BLOCK,
    });
  });

  it('a source repo that never finishes holds the start only for the bounded wait', async () => {
    const { __setForkSourceRepoWaitMsForTests } = await import(
      '~/server/services/blocks/app-fork-start.service'
    );
    m.createSource.mockReturnValue(new Promise(() => undefined));
    __setForkSourceRepoWaitMsForTests(25);
    try {
      // Would never settle if the start awaited the creation itself.
      await expect(start()).resolves.toMatchObject({ parentName: PARENT_NAME });
      expect(m.createSource).toHaveBeenCalledTimes(1);
    } finally {
      __setForkSourceRepoWaitMsForTests();
    }
  });

  it('a source repo that could not be made never fails the start, nor releases its slug', async () => {
    m.createSource.mockRejectedValue(new Error('git host down'));
    const result = await start();
    expect(result).toMatchObject({ parentName: PARENT_NAME });
    expect(store.has(sessionKey(result.forkSlug))).toBe(true);
  });

  it('🔴 writes nothing to the database: no approvals, scopes, goods or entitlements are copied', async () => {
    await start();
    expect(calledHybridNodes(['dbWrite'])).toEqual([]);
  });

  it('a failed build releases the slug reservation', async () => {
    m.reconstruct.mockRejectedValue(new Error('forgejo unavailable'));
    await expect(start()).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: FORK_SOURCE_UNREADABLE_MESSAGE,
    });
    expect(
      [...store.keys()].filter((k) => k.startsWith(REDIS_SYS_KEYS.BLOCKS.FORK_SESSION))
    ).toEqual([]);
  });

  it('a parent bundle with no manifest is refused, and the reservation released', async () => {
    m.reconstruct.mockImplementation(async () => parentBundle({ 'README.md': '# no manifest' }));
    await expect(start()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: FORK_SOURCE_UNREADABLE_MESSAGE,
    });
    expect(store.size).toBe(0);
  });
});

describe('startAppFork — round-1 audit cases', () => {
  it('a parent whose APP is suspended behind a still-approved listing reads as missing', async () => {
    blockStatus = 'suspended';
    await expect(start()).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: FORK_PARENT_UNAVAILABLE_MESSAGE,
    });
    expect(m.reconstruct).not.toHaveBeenCalled();
  });

  it.each([['http://seeds.fork-store.test'], ['https://seeds.fork-store.test:8443']])(
    'an endpoint the sandbox service would refuse (%s) refuses every fork up front: no upload',
    async (endpoint) => {
      setEnv({ APP_FORK_SEED_S3_ENDPOINT: endpoint });
      await expect(start()).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: FORK_UNAVAILABLE_HERE_MESSAGE,
      });
      expect(s3Commands).toEqual([]);
      expect(m.summary).not.toHaveBeenCalled();
    }
  );

  it('a start that fails AFTER uploading deletes the seed it uploaded', async () => {
    // The final session write (no NX) fails; the reservation (NX) succeeded.
    redisMock.sysRedis.set.mockImplementation(
      async (key: string, value: string, opts?: { NX?: boolean }) => {
        if (!opts?.NX) throw new Error('redis write failed');
        store.set(key, value);
        return 'OK';
      }
    );
    await expect(start()).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: FORK_SOURCE_UNREADABLE_MESSAGE,
    });
    const put = s3Commands.find((c) => c.command === 'PutObjectCommand');
    expect(put?.key).toMatch(/^fork-seeds\/pixel-garden-fork-[0-9a-f]{4}\/[0-9a-f]{64}\.zip$/);
    expect(s3Commands.filter((c) => c.command === 'DeleteObjectCommand')).toEqual([
      { command: 'DeleteObjectCommand', key: put?.key },
    ]);
    expect(store.size).toBe(0);
  });
});

describe('fork slugs', () => {
  it('collapse hyphen runs, cut long parents to fit 40, and stay valid', () => {
    expect(forkSlugFor('a--b', '0f0f')).toBe('a-b-fork-0f0f');
    const long = forkSlugFor('a'.repeat(40), '1a2b');
    expect(long.length).toBeLessThanOrEqual(40);
    expect(long).toBe(`${'a'.repeat(30)}-fork-1a2b`);
    expect(isValidForkSlug(long)).toBe(true);
    expect(isValidForkSlug('a--b-fork-0f0f')).toBe(false);
    expect(isValidForkSlug('9app-fork-0f0f')).toBe(false);
  });

  it('exclusions are by path segment, not substring', () => {
    expect(forkSeedExclusionReason('src/environment.ts')).toBeNull();
    expect(forkSeedExclusionReason('docs/build/guide.md')).toBeNull();
    expect(forkSeedExclusionReason('src/.envrc')).toBe('env');
    expect(forkSeedExclusionReason('build/out.js')).toBe('build-output');
  });
});

describe('getForkSessionForUser — the owner only', () => {
  it('the owner reads it; anyone else reads null; an expired seed reads null', async () => {
    const { forkSlug, seed } = await start();
    await expect(getForkSessionForUser({ userId: FORKER_ID, forkSlug })).resolves.toEqual({
      forkSlug,
      parentName: PARENT_NAME,
      parentListingId: PARENT_LISTING,
      seed,
    });
    await expect(getForkSessionForUser({ userId: OTHER_USER_ID, forkSlug })).resolves.toBeNull();
    await expect(
      getForkSessionForUser({
        userId: FORKER_ID,
        forkSlug,
        now: new Date(Date.now() + 11 * 60 * 1000),
      })
    ).resolves.toMatchObject({ forkSlug, seed: null });
  });
});

describe('applyForkSessionToFirstPublishRequest — provenance only from the session', () => {
  it('the submitter’s own session records its parent on the request', async () => {
    const { forkSlug } = await start();
    await expect(
      applyForkSessionToFirstPublishRequest({
        publishRequestId: 'pubreq_fork_5301',
        slug: forkSlug,
        submittedByUserId: FORKER_ID,
      })
    ).resolves.toBe(true);
    expect(m.setProvenance).toHaveBeenCalledWith(expect.anything(), {
      publishRequestId: 'pubreq_fork_5301',
      forkOfAppBlockId: PARENT_BLOCK,
      forkOfCommitSha: APPROVED_SHA,
    });
  });

  it('another user submitting the slug gets nothing', async () => {
    const { forkSlug } = await start();
    await expect(
      applyForkSessionToFirstPublishRequest({
        publishRequestId: 'pubreq_other_5302',
        slug: forkSlug,
        submittedByUserId: OTHER_USER_ID,
      })
    ).resolves.toBe(false);
    expect(m.setProvenance).not.toHaveBeenCalled();
  });

  it('a slug with no session gets nothing, and a failure never throws', async () => {
    await expect(
      applyForkSessionToFirstPublishRequest({
        publishRequestId: 'pubreq_none_5303',
        slug: 'unforked-app',
        submittedByUserId: FORKER_ID,
      })
    ).resolves.toBe(false);
    redisMock.sysRedis.get.mockRejectedValue(new Error('redis down'));
    await expect(
      applyForkSessionToFirstPublishRequest({
        publishRequestId: 'pubreq_err_5304',
        slug: 'unforked-app',
        submittedByUserId: FORKER_ID,
      })
    ).resolves.toBe(false);
    expect(m.setProvenance).not.toHaveBeenCalled();
  });
});

describe('the fork seed pre-fills storage imports of the parent', () => {
  const seedManifest = async (parent: Record<string, unknown>) => {
    const zip = await buildForkSeedZip(
      [{ path: 'block.manifest.json', content: Buffer.from(JSON.stringify(parent)) }],
      'notes-app-fork-ab12'
    );
    const loaded = await JSZip.loadAsync(zip.buffer);
    return JSON.parse(await loaded.file('block.manifest.json')!.async('string'));
  };

  it('imports every exportable parent collection readwrite, with the scope and a justification', async () => {
    const manifest = await seedManifest({
      blockId: 'notes-app',
      name: 'Notes App',
      scopes: ['apps:storage'],
      storage: {
        collections: {
          notes: { visibility: 'private' },
          board: { visibility: 'shared', write: 'own' },
          secret: { visibility: 'private', exportable: false },
        },
      },
    });
    expect(manifest.blockId).toBe('notes-app-fork-ab12');
    expect(manifest.storage.imports).toEqual([
      { from: 'notes-app', collections: ['notes', 'board'], access: 'readwrite' },
    ]);
    // The fork keeps its own copy of the declarations: its own data starts empty.
    expect(Object.keys(manifest.storage.collections)).toEqual(['notes', 'board', 'secret']);
    expect(manifest.scopes).toEqual(['apps:storage', 'apps:storage:import']);
    // A justification naming the parent; the wording is the author's to edit.
    expect(manifest.scopeJustifications['apps:storage:import']).toContain('Notes App');
  });

  it('keeps an author justification and replaces an existing import from the parent', async () => {
    const manifest = await seedManifest({
      blockId: 'notes-app',
      name: 'Notes App',
      scopes: ['apps:storage', 'apps:storage:import'],
      scopeJustifications: { 'apps:storage:import': 'Reads the shared dictionary.' },
      storage: {
        collections: { notes: { visibility: 'private' } },
        imports: [
          { from: 'dictionary-app', collections: ['words'], access: 'read' },
          { from: 'notes-app', collections: ['stale'], access: 'read' },
        ],
      },
    });
    expect(manifest.storage.imports).toEqual([
      { from: 'dictionary-app', collections: ['words'], access: 'read' },
      { from: 'notes-app', collections: ['notes'], access: 'readwrite' },
    ]);
    expect(manifest.scopes).toEqual(['apps:storage', 'apps:storage:import']);
    expect(manifest.scopeJustifications).toEqual({
      'apps:storage:import': 'Reads the shared dictionary.',
    });
  });

  it('INVARIANT GUARD: a parent with no exportable collection, or no storage, gets no import', async () => {
    const none = await seedManifest({
      blockId: 'notes-app',
      name: 'Notes App',
      scopes: ['apps:storage'],
      storage: { collections: { secret: { visibility: 'private', exportable: false } } },
    });
    expect(none.storage.imports).toBeUndefined();
    expect(none.scopes).toEqual(['apps:storage']);
    const bare = await seedManifest({ blockId: 'notes-app', name: 'Notes App', scopes: [] });
    expect(bare).toEqual({ blockId: 'notes-app-fork-ab12', name: 'Notes App', scopes: [] });
  });
});

// docs/app-storage-generic-core.md, rollout step 3: a fork's first submit has no previous approved
// version, so it may declare no mark, counter or write "none" (`deprecatedPrimitiveErrors`). The seed
// strips them from the fork's OWN collections; the import of the parent's collections is unchanged.
describe('the fork seed strips the deprecated tally primitives', () => {
  const seedManifest = async (parent: Record<string, unknown>) => {
    const zip = await buildForkSeedZip(
      [{ path: 'block.manifest.json', content: Buffer.from(JSON.stringify(parent)) }],
      'vote-app-fork-ab12'
    );
    const loaded = await JSZip.loadAsync(zip.buffer);
    return JSON.parse(await loaded.file('block.manifest.json')!.async('string'));
  };
  const SCHEMA = { type: 'object', properties: { title: { type: 'string', maxLength: 60 } } };

  it('🔴 drops marks and counters, and a write "none" collection, keeping everything else', async () => {
    const manifest = await seedManifest({
      blockId: 'vote-app',
      name: 'Vote App',
      scopes: ['apps:storage'],
      storage: {
        collections: {
          records: {
            visibility: 'shared',
            write: 'own',
            marks: ['vote'],
            counters: ['views'],
            schema: SCHEMA,
            indexes: { title: 'string' },
            showAuthor: true,
          },
          plays: { visibility: 'shared', write: 'none', counters: ['plays'], marks: ['played'] },
          notes: { visibility: 'private' },
        },
      },
    });
    expect(manifest.storage.collections).toEqual({
      records: {
        visibility: 'shared',
        write: 'own',
        schema: SCHEMA,
        indexes: { title: 'string' },
        showAuthor: true,
      },
      notes: { visibility: 'private' },
    });
    // The import still reaches every exportable PARENT collection, the counter one included.
    expect(manifest.storage.imports).toEqual([
      { from: 'vote-app', collections: ['records', 'plays', 'notes'], access: 'readwrite' },
    ]);
    // The seed is a first version the submit check accepts as it stands.
    expect(checkStorageMigrations(null, manifest).errors).toEqual([]);
  });

  it('positive control: the parent’s own storage, unstripped, is refused as a first version', () => {
    const parent = {
      storage: {
        collections: {
          records: { visibility: 'shared', write: 'own', marks: ['vote'] },
        },
      },
    };
    expect(checkStorageMigrations(null, parent).errors).toHaveLength(1);
  });

  it('🔴 a parent whose only collections are write "none" and not exportable seeds no storage, and no storage scope', async () => {
    const manifest = await seedManifest({
      blockId: 'vote-app',
      name: 'Vote App',
      // `apps:storage:read` is the legacy key-value scope: not tied to `storage`, so it stays.
      scopes: ['apps:storage', 'user:read:self', 'apps:storage:publish', 'apps:storage:read'],
      scopeJustifications: {
        'apps:storage:publish': 'Lets voters post their picks.',
        'user:read:self': 'Shows the voter their name.',
      },
      storage: {
        collections: {
          plays: { visibility: 'shared', write: 'none', counters: ['plays'], exportable: false },
        },
      },
    });
    expect(manifest.storage).toBeUndefined();
    expect(manifest.scopes).toEqual(['user:read:self', 'apps:storage:read']);
    expect(manifest.scopeJustifications).toEqual({
      'user:read:self': 'Shows the voter their name.',
    });
    // The seed passes the storage/scope cross-check as it stands.
    // Parse errors would make the scope check return [] vacuously, so pin them empty first.
    expect(parseManifestStorage(manifest).errors).toEqual([]);
    expect(appStorageScopeErrors(manifest.scopes, parseManifestStorage(manifest))).toEqual([]);
  });

  it('positive control: a seed with no storage that keeps apps:storage is refused by the scope check', () => {
    expect(appStorageScopeErrors(['apps:storage'], parseManifestStorage({}))).toEqual([
      'scopes includes apps:storage but storage declares no collections — declare them under storage.collections, or remove the scope',
    ]);
  });

  it('a parent whose storage survives the strip keeps apps:storage', async () => {
    const manifest = await seedManifest({
      blockId: 'vote-app',
      name: 'Vote App',
      scopes: ['apps:storage', 'user:read:self'],
      storage: {
        collections: {
          plays: { visibility: 'shared', write: 'none', counters: ['plays'], exportable: false },
          notes: { visibility: 'private', exportable: false },
        },
      },
    });
    expect(manifest.storage).toEqual({
      collections: { notes: { visibility: 'private', exportable: false } },
    });
    expect(manifest.scopes).toEqual(['apps:storage', 'user:read:self']);
    // Parse errors would make the scope check return [] vacuously, so pin them empty first.
    expect(parseManifestStorage(manifest).errors).toEqual([]);
    expect(appStorageScopeErrors(manifest.scopes, parseManifestStorage(manifest))).toEqual([]);
  });

  it('a parent with only write "none" collections keeps the import, without an empty collections map', async () => {
    const manifest = await seedManifest({
      blockId: 'vote-app',
      name: 'Vote App',
      scopes: ['apps:storage'],
      storage: { collections: { plays: { visibility: 'shared', write: 'none', counters: ['n'] } } },
    });
    expect(manifest.storage).toEqual({
      imports: [{ from: 'vote-app', collections: ['plays'], access: 'readwrite' }],
    });
  });
});

describe('the fork seed drops the parent’s server-owned iframe.src', () => {
  // The PARENT's platform-stamped URL. Distinct from any constant the code names: the seed must
  // not advertise it as the fork's, and `civitai app validate` refuses any authored iframe.src.
  const PARENT_IFRAME_SRC = 'https://parent-stamp-7731.apps-host.test/';
  const seedManifest = async (parent: Record<string, unknown>) => {
    const zip = await buildForkSeedZip(
      [{ path: 'block.manifest.json', content: Buffer.from(JSON.stringify(parent)) }],
      'notes-app-fork-cd34'
    );
    const loaded = await JSZip.loadAsync(zip.buffer);
    return JSON.parse(await loaded.file('block.manifest.json')!.async('string'));
  };

  it('removes iframe.src and keeps every other iframe key with its literal value', async () => {
    const manifest = await seedManifest({
      blockId: 'notes-app',
      name: 'Notes App',
      scopes: [],
      iframe: {
        src: PARENT_IFRAME_SRC,
        minHeight: 333,
        maxHeight: 1777,
        resizable: true,
        sandbox: 'allow-scripts allow-forms',
      },
    });
    expect(manifest.blockId).toBe('notes-app-fork-cd34');
    expect(manifest.iframe).toEqual({
      minHeight: 333,
      maxHeight: 1777,
      resizable: true,
      sandbox: 'allow-scripts allow-forms',
    });
    expect(JSON.stringify(manifest)).not.toContain(PARENT_IFRAME_SRC);
  });

  it('an iframe holding only src is left as an empty object', async () => {
    const manifest = await seedManifest({
      blockId: 'notes-app',
      name: 'Notes App',
      scopes: [],
      iframe: { src: PARENT_IFRAME_SRC },
    });
    expect(manifest.blockId).toBe('notes-app-fork-cd34');
    expect(manifest.iframe).toEqual({});
  });

  it('a parent manifest with no iframe at all still builds, and gains none', async () => {
    const manifest = await seedManifest({ blockId: 'notes-app', name: 'Notes App', scopes: [] });
    expect(manifest).toEqual({ blockId: 'notes-app-fork-cd34', name: 'Notes App', scopes: [] });
  });
});

describe('the fork seed drops the parent’s issue-tracker link (`bugs`)', () => {
  // The PARENT author's tracker. Left in, the fork's store page would send the fork's users to
  // report problems to someone else's project.
  const PARENT_TRACKER = 'https://parent-tracker-5521.example.test/issues';
  const seedManifest = async (parent: Record<string, unknown>) => {
    const zip = await buildForkSeedZip(
      [{ path: 'block.manifest.json', content: Buffer.from(JSON.stringify(parent)) }],
      'notes-app-fork-ef56'
    );
    const loaded = await JSZip.loadAsync(zip.buffer);
    return JSON.parse(await loaded.file('block.manifest.json')!.async('string'));
  };

  it('removes a string `bugs` and keeps every other key', async () => {
    const manifest = await seedManifest({
      blockId: 'notes-app',
      name: 'Notes App',
      scopes: [],
      tagline: 'kept',
      bugs: PARENT_TRACKER,
    });
    expect(manifest).toEqual({
      blockId: 'notes-app-fork-ef56',
      name: 'Notes App',
      scopes: [],
      tagline: 'kept',
    });
    expect(JSON.stringify(manifest)).not.toContain(PARENT_TRACKER);
  });

  it('removes an object `bugs` (url + email) entirely', async () => {
    const manifest = await seedManifest({
      blockId: 'notes-app',
      name: 'Notes App',
      scopes: [],
      bugs: { url: PARENT_TRACKER, email: 'parent-author-5521@example.test' },
    });
    expect('bugs' in manifest).toBe(false);
    expect(JSON.stringify(manifest)).not.toContain('parent-author-5521');
  });
});

describe('the fork seed is byte-identical across the buildSeedZip split', () => {
  // The fork seed's bytes, pinned at the commit before `buildSeedZip` was split out of
  // `buildForkSeedZip` (the shared builder "Work on this app" reuses). A changed sha256 means a
  // fork now starts from different bytes. The fixture exercises every rewrite and every path rule:
  // nested and mixed-case paths, a leading slash, a directory entry, excluded files, storage with
  // a tally primitive and an exportable collection, repository, bugs and iframe.src.
  const PINNED_SHA256 = '097e2c74bc64f75386ef36bac52e30489d9085c6e49b470fbc31c7b3285199c0';

  it('produces the same archive as before the split', async () => {
    const parentManifest = {
      blockId: 'pin-parent-app',
      name: 'Pin Parent',
      version: '0.4.1',
      scopes: ['apps:storage'],
      repository: 'https://repo-7719.example.test/pin-parent',
      bugs: { url: 'https://tracker-7719.example.test/issues' },
      iframe: { src: 'https://stamp-7719.apps-host.test/', minHeight: 321 },
      storage: {
        collections: {
          notes: { schema: { type: 'object' } },
          tallies: { write: 'none', counters: ['likes'] },
        },
      },
    };
    const zip = await buildForkSeedZip(
      [
        { path: 'block.manifest.json', content: Buffer.from(JSON.stringify(parentManifest)) },
        { path: '/src/Index.ts', content: Buffer.from('export const a = 1;\n') },
        { path: 'src/lib/util.ts', content: Buffer.from('export const b = 2;\n') },
        { path: 'README.md', content: Buffer.from('# Pin Parent\n') },
        { path: 'assets/', content: Buffer.alloc(0) },
        { path: '.env', content: Buffer.from('SECRET=pin-7719\n') },
        { path: 'node_modules/x/index.js', content: Buffer.from('module.exports = 1;\n') },
      ],
      'pin-parent-app-fork-ab12'
    );
    expect(zip.files).toEqual([
      'README.md',
      'block.manifest.json',
      'src/Index.ts',
      'src/lib/util.ts',
    ]);
    expect(zip.sha256).toBe(PINNED_SHA256);
  });
});

// ---------------------------------------------------------------------------
// "Work on this app" — `startAppWork` (app-work-start.service.ts), on the same mocks: the real
// zip build, the real presigner, the real App Assistant gate and the real `resolveWorkTarget`
// over the db mock.
// ---------------------------------------------------------------------------

describe('startAppWork — the team’s own seed', () => {
  const WORK_LISTING = 'apl_work_5301';
  const WORK_BLOCK = 'ab_work_5302';
  const WORK_SLUG = 'tide-journal';
  const WORK_REQUEST = 'pubreq_work_5303';
  const WORK_SHA = 'feed'.repeat(10);
  const WORK_IFRAME_SRC = 'https://stamp-5304.apps-host.test/';
  const WORK_REPO = 'https://repo-5305.example.test/tide-journal';
  const WORK_TRACKER = 'https://tracker-5306.example.test/issues';
  const IMPORTS = [{ from: 'other-app-5307', collections: ['entries'], access: 'read' }];
  let ownerId = FORKER_ID;

  const workManifest = (over: Record<string, unknown> = {}) => ({
    blockId: WORK_SLUG,
    name: 'Tide Journal',
    version: '2.1.0',
    scopes: ['apps:storage', 'apps:storage:import'],
    repository: WORK_REPO,
    bugs: WORK_TRACKER,
    iframe: { src: WORK_IFRAME_SRC, minHeight: 412 },
    storage: { imports: IMPORTS },
    ...over,
  });
  const workBundle = (manifest: Record<string, unknown> = workManifest()) =>
    parentBundle({
      'block.manifest.json': JSON.stringify(manifest),
      'src/main.ts': 'export const tide = 1;',
      '.env': 'SECRET=team-secret-5308',
      '.env.local': 'SECRET=team-local-5309',
      'node_modules/x/index.js': 'module.exports = 1;',
    });

  const work = (user: SessionUser = forker) =>
    startAppWork({ user, listing: { listingId: WORK_LISTING } });

  beforeEach(() => {
    ownerId = FORKER_ID;
    m.workFlag = true;
    // The drift read's cache (`fetchThroughCache`): a cold cache whose lock this caller wins.
    redisMock.redis.setNxKeepTtlWithEx.mockResolvedValue(true);
    m.readBundle.mockImplementation(async () => workBundle());
    dbMock.dbRead.appListing.findUnique.mockImplementation(
      async (args: { where: { id?: string } }) =>
        args.where.id === WORK_LISTING
          ? {
              id: WORK_LISTING,
              userId: ownerId,
              slug: WORK_SLUG,
              name: 'Tide Journal',
              kind: 'onsite',
              appBlockId: WORK_BLOCK,
              revisionOfId: null,
              revisionOf: null,
              appBlock: { app: { userId: ownerId } },
            }
          : null
    );
    dbMock.dbRead.appCollaborator.findFirst.mockResolvedValue(null);
    dbMock.dbRead.appBlock.findUnique.mockResolvedValue({ blockId: WORK_SLUG });
    dbMock.dbRead.appBlockPublishRequest.findFirst.mockImplementation(
      async (args: { where: { status?: string; appBlockId?: string } }) =>
        args.where.status === 'approved' && args.where.appBlockId === WORK_BLOCK
          ? {
              id: WORK_REQUEST,
              slug: WORK_SLUG,
              version: '2.1.0',
              bundleKey: 'bundles/work-5310.zip',
              forgejoCommitSha: WORK_SHA,
              submittedAt: new Date('2026-11-01T00:00:00Z'),
            }
          : null
    );
    dbMock.dbRead.appBlockPublishRequest.findMany.mockResolvedValue([]);
    dbMock.dbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: WORK_REQUEST,
      slug: WORK_SLUG,
      bundleKey: 'bundles/work-5310.zip',
      forgejoCommitSha: WORK_SHA,
    });
  });

  it('seeds the target version’s own bytes, the manifest kept but for iframe.src', async () => {
    const result = await work();
    expect(m.readBundle).toHaveBeenCalledWith({
      id: WORK_REQUEST,
      slug: WORK_SLUG,
      bundleKey: 'bundles/work-5310.zip',
      forgejoCommitSha: WORK_SHA,
    });
    expect(m.reconstruct).not.toHaveBeenCalled();
    expect(putBodies).toHaveLength(1);
    const zip = await JSZip.loadAsync(putBodies[0]);
    const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
    expect(names.sort()).toEqual(['block.manifest.json', 'src/main.ts']);
    const manifest = JSON.parse(await zip.file('block.manifest.json')!.async('string'));
    expect(manifest).toEqual({
      blockId: WORK_SLUG,
      name: 'Tide Journal',
      version: '2.1.0',
      scopes: ['apps:storage', 'apps:storage:import'],
      repository: WORK_REPO,
      bugs: WORK_TRACKER,
      iframe: { minHeight: 412 },
      storage: { imports: IMPORTS },
    });
    expect(result).toMatchObject({
      slug: WORK_SLUG,
      version: '2.1.0',
      state: 'live',
      notice: null,
      publishRequestId: WORK_REQUEST,
      seed: { bytes: putBodies[0].length },
    });
    const put = s3Commands.find((c) => c.command === 'PutObjectCommand');
    expect(put?.key).toBe(`fork-seeds/work-${FORKER_ID}-${WORK_SLUG}/${result.seed.sha256}.zip`);
    expect(new URL(result.seed.url).hostname).toBe(SEED_HOST);
  });

  it('the seed fingerprints the same as the version it was built from (no drift on a fresh copy)', async () => {
    const result = await work();
    const seeded = await JSZip.loadAsync(putBodies[0]);
    const seedFiles = await Promise.all(
      Object.entries(seeded.files)
        .filter(([, entry]) => !entry.dir)
        .map(async ([path, entry]) => ({ path, content: await entry.async('uint8array') }))
    );
    const version = await JSZip.loadAsync(await workBundle());
    const versionFiles = await Promise.all(
      Object.entries(version.files)
        .filter(([, entry]) => !entry.dir)
        .map(async ([path, entry]) => ({ path, content: await entry.async('uint8array') }))
    );
    const seedPrint = await sourceFingerprint(seedFiles);
    expect(seedPrint).toBe(await sourceFingerprint(versionFiles));
    // And the server's drift read answers the same value for the same version.
    await expect(
      getWorkFingerprint({ user: forker, listing: { listingId: WORK_LISTING } })
    ).resolves.toEqual({ publishRequestId: result.publishRequestId, fingerprint: seedPrint });
  });

  it('the drift read answers null to someone outside the team, reading nothing', async () => {
    ownerId = OTHER_USER_ID;
    await expect(
      getWorkFingerprint({ user: forker, listing: { listingId: WORK_LISTING } })
    ).resolves.toBeNull();
    expect(m.readBundle).not.toHaveBeenCalled();
  });

  it('a manifest naming another app is refused before anything is uploaded', async () => {
    m.readBundle.mockImplementation(async () =>
      workBundle(workManifest({ blockId: 'not-tide-5311' }))
    );
    await expect(work()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: WORK_BLOCK_ID_MISMATCH_MESSAGE,
    });
    expect(s3Commands).toEqual([]);
  });

  it('someone outside the team gets NOT_FOUND, as for a missing app; nothing is read or counted', async () => {
    ownerId = OTHER_USER_ID;
    await expect(work()).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: WORK_APP_UNAVAILABLE_MESSAGE,
    });
    expect(m.readBundle).not.toHaveBeenCalled();
    expect(counters.size).toBe(0);
    expect(s3Commands).toEqual([]);
  });

  it('flag OFF → FORBIDDEN; nothing is read', async () => {
    m.workFlag = false;
    await expect(work()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: WORK_SETTING_DISABLED_MESSAGE,
    });
    expect(dbMock.dbRead.appListing.findUnique).not.toHaveBeenCalled();
  });

  it('🔴 writes nothing: no fork session, no source repo, no database row', async () => {
    await work();
    expect(calledHybridNodes(['dbWrite'])).toEqual([]);
    expect(redisMock.sysRedis.set).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
    expect(m.createSource).not.toHaveBeenCalled();
    expect(m.setProvenance).not.toHaveBeenCalled();
  });

  it('rate limit: 10 an hour, on its own counters — the 11th load is refused', async () => {
    for (let i = 0; i < 10; i++) await expect(work()).resolves.toBeTruthy();
    const refused = await work().catch((err: unknown) => err);
    expect(refused).toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: 'You can load an app’s code up to 10 times an hour and 40 a day. Try again later.',
    });
    expect(rateLimitMetaOf(refused)).toMatchObject({
      id: 'apps.work-starts-hourly',
      limit: 10,
      used: 11,
      windowSeconds: 3600,
    });
    expect(m.readBundle).toHaveBeenCalledTimes(10);
    expect([...counters.keys()].sort()).toEqual([
      `system:blocks:work-rate-limit:${FORKER_ID}:3600`,
      `system:blocks:work-rate-limit:${FORKER_ID}:86400`,
    ]);
  });

  it('rate limit FAILS CLOSED when the counter cannot be read', async () => {
    redisDown = true;
    await expect(work()).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: WORK_BUSY_MESSAGE,
    });
    expect(m.readBundle).not.toHaveBeenCalled();
  });

  it('a start that fails at the upload deletes the object', async () => {
    sendSpy.mockImplementation(async (command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      const key = (command as { input?: { Key?: unknown } }).input?.Key;
      s3Commands.push({ command: name, key });
      if (name === 'PutObjectCommand') throw new Error('seed store write failed');
      return {} as never;
    });
    await expect(work()).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: WORK_SOURCE_UNREADABLE_MESSAGE,
    });
    const put = s3Commands.find((c) => c.command === 'PutObjectCommand');
    expect(put?.key).toMatch(
      new RegExp(`^fork-seeds/work-${FORKER_ID}-${WORK_SLUG}/[0-9a-f]{64}\\.zip$`)
    );
    expect(s3Commands.filter((c) => c.command === 'DeleteObjectCommand')).toEqual([
      { command: 'DeleteObjectCommand', key: put?.key },
    ]);
  });
});
