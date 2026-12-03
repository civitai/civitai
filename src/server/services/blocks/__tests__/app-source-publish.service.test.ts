import { Writable } from 'stream';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Publishing an app's source as a read-only source view on the site, end to end against a FAKE git
 * host at the HTTP boundary (global `fetch`) and in-memory listing / block / source-repo /
 * KeyValue rows behind the canonical db mock.
 *
 * The fake models what the services read: the head of `main`; the file tree and blobs at a commit;
 * the archive of a commit, a real zip with every file under one `<slug>/` folder that leaves out any
 * path in `exportIgnore`, as the host does for `export-ignore`. It answers 500 to anything else, so
 * a write to the git host (a visibility change, a push) would fail a test rather than pass unseen.
 */

const HOST = 'https://git-api.fake.test';
const SITE = 'https://site.example.test';
const SRC = 'civitai-apps-src';

const { createHash } = await import('crypto');
const { default: JSZip } = await import('jszip');
const blobSha = (content: string) =>
  createHash('sha1')
    .update(`blob ${Buffer.byteLength(content, 'latin1')}\0`)
    .update(Buffer.from(content, 'latin1'))
    .digest('hex');

type FakeRepo = { branches: Record<string, string> };

class FakeGit {
  repos = new Map<string, FakeRepo>();
  /** sha → the commit's whole tree (path → content). */
  commits = new Map<string, Record<string, string>>();
  calls: Array<{ method: string; path: string }> = [];
  exportIgnore = new Set<string>();
  /** A size the tree reports for a path instead of its real one (a huge file, cheaply). */
  reportedSize = new Map<string, number | undefined>();
  /** Paths whose raw read comes back cut short. */
  truncateRaw = new Set<string>();
  /** Runs at each raw file read (the scan). */
  onRawRead: (() => void) | null = null;
  seq = 0;

  repo(slug: string, branches: Record<string, string> = {}): FakeRepo {
    const r = { branches };
    this.repos.set(`${SRC}/${slug}`, r);
    return r;
  }

  /** A commit over `parent`'s tree: `files` added or changed, a `null` content deleted. */
  commit(files: Record<string, string | null>, parent?: string): string {
    const sha = (++this.seq).toString(16).padStart(40, 'a');
    const tree = { ...(parent ? this.commits.get(parent)! : {}) };
    for (const [p, c] of Object.entries(files)) {
      if (c === null) delete tree[p];
      else tree[p] = c;
    }
    this.commits.set(sha, tree);
    return sha;
  }

  archiveReads() {
    return this.calls.filter((c) => c.path.endsWith('.zip')).length;
  }

  async handle(url: URL, init: RequestInit): Promise<Response> {
    const method = (init.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    this.calls.push({ method, path });
    const json = (status: number, data?: unknown) =>
      new Response(data === undefined ? null : JSON.stringify(data), { status });
    if (method !== 'GET') return json(500, { message: `fake git host: no writes (${path})` });
    const m = path.match(/^\/api\/v1\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
    const repo = m && this.repos.get(`${m[1]}/${decodeURIComponent(m[2])}`);
    if (!m || !repo) return json(404, { message: 'no repo' });
    const rest = m[3] ?? '';
    let r: RegExpMatchArray | null;
    if ((r = rest.match(/^\/branches\/(.+)$/))) {
      const head = repo.branches[decodeURIComponent(r[1])];
      return head ? json(200, { commit: { id: head } }) : json(404, {});
    }
    if ((r = rest.match(/^\/git\/trees\/([0-9a-f]+)$/))) {
      const tree = this.commits.get(r[1]);
      if (!tree) return json(404, {});
      const page = Number(url.searchParams.get('page') ?? '1');
      const entries =
        page === 1
          ? Object.entries(tree).map(([p, content]) => ({
              path: p,
              type: 'blob',
              sha: blobSha(content),
              size: this.reportedSize.has(p)
                ? this.reportedSize.get(p)
                : Buffer.byteLength(content, 'latin1'),
            }))
          : [];
      return json(200, { tree: entries, truncated: false, total_count: entries.length });
    }
    if ((r = rest.match(/^\/raw\/(.+)$/))) {
      const tree = this.commits.get(url.searchParams.get('ref') ?? '');
      const p = r[1].split('/').map(decodeURIComponent).join('/');
      this.onRawRead?.();
      if (!tree || !(p in tree)) return json(404, {});
      const bytes = Buffer.from(tree[p], 'latin1');
      return new Response(new Uint8Array(this.truncateRaw.has(p) ? bytes.subarray(0, 1) : bytes), {
        status: 200,
      });
    }
    if ((r = rest.match(/^\/git\/blobs\/([0-9a-f]+)$/))) {
      for (const tree of this.commits.values())
        for (const content of Object.values(tree))
          if (blobSha(content) === r[1])
            return json(200, {
              content: Buffer.from(content, 'latin1').toString('base64'),
              encoding: 'base64',
            });
      return json(404, {});
    }
    if ((r = rest.match(/^\/archive\/([0-9a-f]+)\.zip$/))) {
      const tree = this.commits.get(r[1]);
      if (!tree) return json(404, {});
      const zip = new JSZip();
      for (const [p, content] of Object.entries(tree))
        if (!this.exportIgnore.has(p))
          zip.file(`${decodeURIComponent(m[2])}/${p}`, Buffer.from(content, 'latin1'));
      return new Response(new Uint8Array(await zip.generateAsync({ type: 'nodebuffer' })), {
        status: 200,
      });
    }
    return json(500, { message: `fake git host: unhandled ${method} ${path}` });
  }
}

// Built at run time, so this file holds no token-shaped literal for a secret scanner to flag.
const AWS_KEY = ['AKIA', 'Q3EGRIAXL5TWFZ7N'].join('');
const KEY_HEADER = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');

let git: FakeGit;

// ---------------------------------------------------------------------------
// Rows behind the db mock
// ---------------------------------------------------------------------------

type Listing = {
  id: string;
  slug: string;
  kind: string;
  status: string;
  appBlockId: string | null;
  revisionOfId: string | null;
  sourceRepoUrl: string | null;
  userId: number;
};
let listings: Map<string, Listing>;
let blocks: Map<string, { id: string; blockId: string; ownerUserId: number }>;
let sourceRows: Map<string, { slug: string; ownerUserId: number; appBlockId: string | null }>;
let kv: Map<string, unknown>;
let banned: Set<number>;
const cache = new Map<string, string>();

import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

const svc = await import('~/server/services/blocks/app-source-publish.service');
const view = await import('~/server/services/blocks/app-source-view.service');
const scan = await import('~/server/services/blocks/source-repo-secret-scan');

function project<T extends Record<string, unknown>>(row: T, select?: Record<string, unknown>) {
  if (!select) return row;
  return Object.fromEntries(Object.keys(select).map((k) => [k, row[k]]));
}

function installDb() {
  const findListing = async (a: { where: { id: string }; select?: Record<string, unknown> }) => {
    const row = listings.get(a.where.id);
    return row ? project(row, a.select) : null;
  };
  dbMock.dbWrite.appListing.findUnique.mockImplementation(findListing);
  dbMock.dbRead.appListing.findUnique.mockImplementation(findListing);
  dbMock.dbWrite.appListing.updateMany.mockImplementation(
    async (a: {
      where: { OR: Array<{ id?: string; revisionOfId?: string }>; sourceRepoUrl?: string };
      data: { sourceRepoUrl: string | null };
    }) => {
      let count = 0;
      for (const row of listings.values()) {
        const hit = a.where.OR.some(
          (c) =>
            (c.id !== undefined && row.id === c.id) ||
            (c.revisionOfId !== undefined && row.revisionOfId === c.revisionOfId)
        );
        if (!hit) continue;
        if (a.where.sourceRepoUrl !== undefined && row.sourceRepoUrl !== a.where.sourceRepoUrl)
          continue;
        row.sourceRepoUrl = a.data.sourceRepoUrl;
        count += 1;
      }
      return { count };
    }
  );
  dbMock.dbWrite.user.findUnique.mockImplementation(async (a: { where: { id: number } }) => ({
    bannedAt: banned.has(a.where.id) ? new Date() : null,
  }));
  dbMock.dbRead.appBlock.findUnique.mockImplementation(async (a: { where: { id: string } }) => {
    const b = blocks.get(a.where.id);
    return b ? { id: b.id, blockId: b.blockId, app: { userId: b.ownerUserId } } : null;
  });
  const kvFind = async (a: { where: { key: string } }) =>
    kv.has(a.where.key) ? { key: a.where.key, value: structuredClone(kv.get(a.where.key)) } : null;
  dbMock.dbRead.keyValue.findUnique.mockImplementation(kvFind);
  dbMock.dbWrite.keyValue.findUnique.mockImplementation(kvFind);
  dbMock.dbWrite.keyValue.upsert.mockImplementation(
    async (a: { where: { key: string }; create: { value: unknown } }) => {
      kv.set(a.where.key, structuredClone(a.create.value));
      return {};
    }
  );
  dbMock.dbWrite.keyValue.deleteMany.mockImplementation(async (a: { where: { key: string } }) => ({
    count: kv.delete(a.where.key) ? 1 : 0,
  }));
  const query = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?').replace(/\s+/g, ' ');
    if (sql.includes('FROM "app_source_repos" WHERE "slug" =')) {
      const row = sourceRows.get(values[0] as string);
      return row
        ? [
            {
              ...row,
              origin: 'assistant',
              forkedFromAppBlockId: null,
              forkedFromCommitSha: null,
              assistantTree: {},
              lastAssistantCommitSha: null,
              lastAssistantBranch: null,
            },
          ]
        : [];
    }
    if (sql.includes('FROM "app_listings" al JOIN "app_blocks" ab')) {
      const userId = values[0] as number;
      return [...listings.values()]
        .filter(
          (l) =>
            l.kind === 'onsite' &&
            !l.revisionOfId &&
            l.appBlockId &&
            blocks.get(l.appBlockId)?.ownerUserId === userId
        )
        .map((l) => ({ slug: l.slug, listingId: l.id }));
    }
    throw new Error(`unexpected query: ${sql}`);
  };
  dbMock.dbWrite.$queryRaw.mockImplementation(query);
  dbMock.dbRead.$queryRaw.mockImplementation(query);
}

function installRedis() {
  cache.clear();
  redisMock.redis.set.mockImplementation(async (k: string, v: string, o?: { NX?: boolean }) => {
    if (o?.NX && cache.has(k)) return null;
    cache.set(k, v);
    return 'OK';
  });
  redisMock.redis.get.mockImplementation(async (k: string) => cache.get(k) ?? null);
  redisMock.redis.getDel.mockImplementation(async (k: string) => {
    const v = cache.get(k) ?? null;
    cache.delete(k);
    return v;
  });
  // `fetchThroughCache` (the view's tree and file caches): a miss takes the refresh lock and fetches.
  const r = redisMock.redis as unknown as {
    setNxKeepTtlWithEx: { mockResolvedValue(v: unknown): void };
  };
  r.setNxKeepTtlWithEx.mockResolvedValue(true);
  redisMock.redis.eval.mockImplementation(
    async (_script: string, { keys, arguments: args }: { keys: string[]; arguments: string[] }) => {
      if (cache.get(keys[0]) !== args[0]) return 0;
      cache.delete(keys[0]);
      return 1;
    }
  );
}

const OWNER = 8101;
const STRANGER = 8102;
const MOD = 8103;
const SLUG = 'pixel-garden';
const LISTING = 'apl_pixelgarden';
const BLOCK = 'ab_pixelgarden';
const LINK = `${SITE}/apps/source/${SLUG}`;
const owner = { id: OWNER, isModerator: false };
const mod = { id: MOD, isModerator: true };

/** A live app with a source repo holding a clean two-commit history on `main`. */
function liveApp() {
  listings.set(LISTING, {
    id: LISTING,
    slug: SLUG,
    kind: 'onsite',
    status: 'approved',
    appBlockId: BLOCK,
    revisionOfId: null,
    sourceRepoUrl: null,
    userId: OWNER,
  });
  blocks.set(BLOCK, { id: BLOCK, blockId: SLUG, ownerUserId: OWNER });
  sourceRows.set(SLUG, { slug: SLUG, ownerUserId: OWNER, appBlockId: BLOCK });
  const c1 = git.commit({ 'block.manifest.json': '{"blockId":"pixel-garden"}' });
  const c2 = git.commit({ 'src/App.tsx': 'export const App = () => null;' }, c1);
  return git.repo(SLUG, { main: c2 });
}

const shadow = () =>
  listings.set('apl_shadow', {
    ...listings.get(LISTING)!,
    id: 'apl_shadow',
    slug: 'rev-x',
    status: 'draft',
    revisionOfId: LISTING,
  });

beforeEach(() => {
  vi.clearAllMocks();
  git = new FakeGit();
  listings = new Map();
  blocks = new Map();
  sourceRows = new Map();
  kv = new Map();
  banned = new Set();
  installDb();
  installRedis();
  setEnv({
    FORGEJO_BASE_URL: HOST,
    FORGEJO_PUBLIC_URL: 'https://git-public.fake.test',
    FORGEJO_ADMIN_TOKEN: 'admin-token-test',
    FORGEJO_API_TIMEOUT_MS: 15000,
    FORGEJO_COMMIT_TIMEOUT_MS: 60000,
    NEXTAUTH_URL: SITE,
  });
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) =>
    git.handle(new URL(String(input)), init)
  );
});

async function refusal(p: Promise<unknown>): Promise<TRPCError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(TRPCError);
  return err as TRPCError;
}

/** The git host was only read, and only in the source org. */
function expectReadOnlySourceOrg() {
  expect(git.calls.length).toBeGreaterThan(0);
  for (const c of git.calls) {
    expect(c.method).toBe('GET');
    expect(c.path).toMatch(new RegExp(`^/api/v1/repos/${SRC}/`));
  }
}

// ---------------------------------------------------------------------------

describe('publishAppSource', () => {
  it('the owner publishes: its files are scanned, the head is pinned, the listing links the view', async () => {
    const repo = liveApp();
    shadow();
    const result = await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    expect(result).toEqual({ public: true, url: LINK, sha: repo.branches.main, changed: true });
    expect(await svc.readSourcePublication(LISTING)).toMatchObject({
      slug: SLUG,
      sha: repo.branches.main,
      publishedByUserId: OWNER,
    });
    expect(listings.get(LISTING)!.sourceRepoUrl).toBe(LINK);
    // An open revision carries it too, or approving the revision would clear it.
    expect(listings.get('apl_shadow')!.sourceRepoUrl).toBe(LINK);
    // Both files' raw bytes; never the archive.
    expect(git.calls.filter((c) => c.path.includes('/raw/'))).toHaveLength(2);
    expect(git.archiveReads()).toBe(0);
    expectReadOnlySourceOrg();
  });

  it('a file the archive leaves out (export-ignore) is read on its own and scanned too', async () => {
    const repo = liveApp();
    repo.branches.main = git.commit(
      { 'hidden/cfg.ts': `const k = '${AWS_KEY}';` },
      repo.branches.main
    );
    git.exportIgnore.add('hidden/cfg.ts');
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.message).toBe(
      scan.secretScanRefusalMessage([
        { commit: repo.branches.main, path: 'hidden/cfg.ts', rule: 'aws-access-key' },
      ])
    );
    expect(kv.size).toBe(0);
  });

  it('a source the tree reports as too large is refused before any blob is read', async () => {
    const repo = liveApp();
    repo.branches.main = git.commit({ 'zeros.bin': 'tiny stand-in' }, repo.branches.main);
    git.reportedSize.set('zeros.bin', svc.SOURCE_SCAN_LIMITS.maxBytes + 1);
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.message).toBe(
      svc.sourceScanTooLargeMessage(`more than ${svc.SOURCE_SCAN_LIMITS.maxBytes} bytes`)
    );
    expect(git.calls.some((c) => c.path.includes('/raw/'))).toBe(false);
    expect(kv.size).toBe(0);
  });

  it('a file the tree does not size is refused unread; one read short is refused, not scanned as is', async () => {
    const repo = liveApp();
    repo.branches.main = git.commit({ 'unsized.bin': 'xyz' }, repo.branches.main);
    git.reportedSize.set('unsized.bin', undefined);
    expect(
      (await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }))).message
    ).toBe(svc.sourceScanTooLargeMessage(`more than ${svc.SOURCE_SCAN_LIMITS.maxBytes} bytes`));
    git.reportedSize.clear();
    git.truncateRaw.add('unsized.bin');
    expect(
      (await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }))).message
    ).toBe(svc.sourceScanUnreadableMessage('unsized.bin'));
    expect(kv.size).toBe(0);
  });

  it('a takedown written while the publish waited for the lock still stops it', async () => {
    liveApp();
    const key = `app-source-takedown:${LISTING}`;
    const find = dbMock.dbWrite.keyValue.findUnique.getMockImplementation()!;
    let takedownReads = 0;
    dbMock.dbWrite.keyValue.findUnique.mockImplementation(async (a: { where: { key: string } }) => {
      const row = await find(a);
      // The moderator's unpublish lands right after the publish's first look.
      if (a.where.key === key && ++takedownReads === 1)
        kv.set(key, { byUserId: MOD, at: new Date().toISOString(), reason: null });
      return row;
    });
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.message).toBe(svc.SOURCE_TAKEN_DOWN_MESSAGE);
    expect(kv.has(`app-source-publish:${LISTING}`)).toBe(false);
  });

  it('the scan runs outside the source repo lock, and a ban that lands meanwhile stops the pin', async () => {
    liveApp();
    const lockKey = (k: string) => k.includes('source-repo-lock');
    git.onRawRead = () => {
      // Nobody holds the lock while files are read.
      expect([...cache.keys()].some(lockKey)).toBe(false);
      banned.add(OWNER);
    };
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.code).toBe('FORBIDDEN');
    expect(kv.size).toBe(0);
    expect(listings.get(LISTING)!.sourceRepoUrl).toBeNull();
  });

  it('a publication changed while the scan ran (another pin, or an unpublish) is never written over', async () => {
    liveApp();
    let reads = 0;
    git.onRawRead = () => {
      if (++reads === 1)
        kv.set(`app-source-publish:${LISTING}`, { slug: SLUG, sha: 'f'.repeat(40) });
    };
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.code).toBe('CONFLICT');
    expect(err.message).toBe(svc.SOURCE_PUBLISH_CHANGED_MESSAGE);
    expect((await svc.readSourcePublication(LISTING))!.sha).toBe('f'.repeat(40));
    expect(listings.get(LISTING)!.sourceRepoUrl).toBeNull();
  });

  it('a ban landing between the under-lock check and the write ends with nothing published', async () => {
    liveApp();
    const find = dbMock.dbWrite.user.findUnique.getMockImplementation()!;
    let reads = 0;
    dbMock.dbWrite.user.findUnique.mockImplementation(async (a: { where: { id: number } }) => {
      const row = await find(a);
      // The ban lands right after the publish's check under the lock, while there is no pin yet
      // for its own cleanup to clear.
      if (++reads === 1) banned.add(OWNER);
      return row;
    });
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.code).toBe('FORBIDDEN');
    expect(kv.has(`app-source-publish:${LISTING}`)).toBe(false);
    expect(listings.get(LISTING)!.sourceRepoUrl).toBeNull();
  });

  it('a secret behind a NUL byte (a "binary" file) is still found', async () => {
    const repo = liveApp();
    repo.branches.main = git.commit(
      { 'data.bin': `\0\0header\n${KEY_HEADER}\n` },
      repo.branches.main
    );
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.message).toBe(
      scan.secretScanRefusalMessage([
        { commit: repo.branches.main, path: 'data.bin', rule: 'private-key' },
      ])
    );
  });

  it.each([
    ['a moderator (who may only unpublish)', mod],
    ['a stranger', { id: STRANGER, isModerator: false }],
    ['a banned owner', { id: OWNER, isModerator: false, bannedAt: new Date() }],
  ])('%s cannot publish, and nothing is read from the git host', async (_who, actor) => {
    liveApp();
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor }));
    expect(err.code).toBe('FORBIDDEN');
    expect(err.message).toBe(svc.SOURCE_PUBLISH_FORBIDDEN_MESSAGE);
    expect(git.calls).toEqual([]);
    expect(kv.size).toBe(0);
    // The refusal is logged with who tried what.
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'app-source-publish',
        message: 'refused',
        action: 'publish',
        appListingId: LISTING,
        actorUserId: actor.id,
        code: 'FORBIDDEN',
      }),
      'webhooks'
    );
  });

  it('is idempotent: the head already published is linked again with no scan', async () => {
    liveApp();
    await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    listings.get(LISTING)!.sourceRepoUrl = null;
    git.calls = [];
    const again = await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    expect(again.changed).toBe(false);
    expect(git.calls.some((c) => c.path.includes('/raw/'))).toBe(false);
    expect(listings.get(LISTING)!.sourceRepoUrl).toBe(LINK);
  });

  it('publishing again after new commits scans and re-pins the new head', async () => {
    const repo = liveApp();
    const first = repo.branches.main;
    await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    repo.branches.main = git.commit({ 'src/new.ts': 'n' }, first);
    const again = await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    expect(again).toMatchObject({ sha: repo.branches.main, changed: true });
    expect((await svc.readSourcePublication(LISTING))!.sha).toBe(repo.branches.main);
  });

  it('a secret in the published files refuses it, naming file, commit and rule, and pins nothing', async () => {
    const repo = liveApp();
    const env = git.commit({ '.env': 'TOKEN=abc' }, repo.branches.main);
    repo.branches.main = git.commit({ 'src/cfg.ts': `export const k = '${AWS_KEY}';` }, env);
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.code).toBe('PRECONDITION_FAILED');
    expect(err.message).toBe(
      scan.secretScanRefusalMessage([
        { commit: repo.branches.main, path: '.env', rule: 'path:env' },
        { commit: repo.branches.main, path: 'src/cfg.ts', rule: 'aws-access-key' },
      ])
    );
    expect(err.message).not.toContain(AWS_KEY);
    expect(kv.size).toBe(0);
    expect(listings.get(LISTING)!.sourceRepoUrl).toBeNull();
  });

  it('a secret only in the history (removed since) does not block: history is not served', async () => {
    const repo = liveApp();
    const leak = git.commit({ 'src/cfg.ts': `export const k = '${AWS_KEY}';` }, repo.branches.main);
    repo.branches.main = git.commit({ 'src/cfg.ts': null }, leak);
    expect((await svc.publishAppSource({ appListingId: LISTING, actor: owner })).sha).toBe(
      repo.branches.main
    );
  });

  it('refuses an empty repo, a listing that is not live, another app’s repo, and another link', async () => {
    const repo = liveApp();
    repo.branches = {};
    expect(
      (await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }))).message
    ).toBe(svc.SOURCE_PUBLISH_EMPTY_MESSAGE);
    liveApp();
    listings.get(LISTING)!.status = 'draft';
    expect(
      (await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }))).message
    ).toBe(svc.SOURCE_PUBLISH_NOT_LIVE_MESSAGE);
    listings.get(LISTING)!.status = 'approved';
    listings.get(LISTING)!.sourceRepoUrl = 'https://github.com/someone/pixel-garden';
    expect(
      (await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }))).message
    ).toBe(svc.sourcePublishOtherLinkMessage('https://github.com/someone/pixel-garden'));
    listings.get(LISTING)!.sourceRepoUrl = null;
    sourceRows.set(SLUG, { slug: SLUG, ownerUserId: STRANGER, appBlockId: 'ab_someone_else' });
    blocks.set('ab_someone_else', { id: 'ab_someone_else', blockId: SLUG, ownerUserId: STRANGER });
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.code).toBe('NOT_FOUND');
    expect(err.message).toBe(svc.NO_SOURCE_REPO_MESSAGE);
    expect(kv.size).toBe(0);
  });
});

describe('publishAppSource on a never-approved app', () => {
  /** A draft waiting for its first review: no app block yet, though its source repo exists. */
  const neverApproved = () => {
    liveApp();
    listings.get(LISTING)!.status = 'pending';
    listings.get(LISTING)!.appBlockId = null;
    blocks.delete(BLOCK);
    sourceRows.set(SLUG, { slug: SLUG, ownerUserId: OWNER, appBlockId: null });
  };

  it('tells its owner the source can be made public once the app is approved, not that it has no repo', async () => {
    neverApproved();
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.code).toBe('PRECONDITION_FAILED');
    expect(err.message).toBe(
      'The source can be made public once the app is approved and live in the App Store.'
    );
    expect(listings.get(LISTING)!.sourceRepoUrl).toBeNull();
    expect(kv.size).toBe(0);
  });

  it('tells anyone else, and a banned owner, only that there is nothing to publish', async () => {
    neverApproved();
    for (const actor of [
      { id: STRANGER, isModerator: false },
      mod,
      { ...owner, bannedAt: new Date() },
    ]) {
      const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor }));
      expect(err.code).toBe('NOT_FOUND');
      expect(err.message).toBe(svc.NO_SOURCE_REPO_MESSAGE);
    }
  });

  it('the listing editor still reads it as having no source repo to manage', async () => {
    neverApproved();
    expect(
      await svc.getAppSourcePublishState({ appListingId: LISTING, actor: owner })
    ).toMatchObject({ hasSourceRepo: false, canPublish: false });
  });
});

describe('unpublishAppSource', () => {
  it.each([
    ['the owner', owner],
    ['a moderator', mod],
  ])(
    '%s unpublishes: the record and only the view link go, on the listing and its revision',
    async (_who, actor) => {
      liveApp();
      await svc.publishAppSource({ appListingId: LISTING, actor: owner });
      shadow();
      git.calls = [];
      const result = await svc.unpublishAppSource({ appListingId: LISTING, actor });
      expect(result).toEqual({ public: false, url: null, sha: null, changed: true });
      expect(await svc.readSourcePublication(LISTING)).toBeNull();
      expect(listings.get(LISTING)!.sourceRepoUrl).toBeNull();
      expect(listings.get('apl_shadow')!.sourceRepoUrl).toBeNull();
      expect(git.calls).toEqual([]);
      expect((await svc.unpublishAppSource({ appListingId: LISTING, actor })).changed).toBe(false);
    }
  );

  it('leaves a link the manifest set alone, and a stranger cannot unpublish', async () => {
    liveApp();
    listings.get(LISTING)!.sourceRepoUrl = 'https://github.com/someone/pixel-garden';
    await svc.unpublishAppSource({ appListingId: LISTING, actor: owner });
    expect(listings.get(LISTING)!.sourceRepoUrl).toBe('https://github.com/someone/pixel-garden');
    kv.set(`app-source-publish:${LISTING}`, { slug: SLUG, sha: 'a'.repeat(40) });
    const err = await refusal(
      svc.unpublishAppSource({ appListingId: LISTING, actor: { id: STRANGER, isModerator: false } })
    );
    expect(err.message).toBe(svc.SOURCE_UNPUBLISH_FORBIDDEN_MESSAGE);
    expect(kv.size).toBe(1);
  });
});

describe('a moderator takedown', () => {
  it('a moderator’s unpublish stands: the owner cannot publish again until a moderator lifts it', async () => {
    liveApp();
    await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    await svc.unpublishAppSource({ appListingId: LISTING, actor: mod, reason: ' abuse report ' });
    expect(await svc.readSourceTakedown(LISTING)).toMatchObject({
      byUserId: MOD,
      reason: 'abuse report',
    });
    git.calls = [];
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.message).toBe(svc.SOURCE_TAKEN_DOWN_MESSAGE);
    expect(git.calls).toEqual([]);
    expect(
      await svc.getAppSourcePublishState({ appListingId: LISTING, actor: owner })
    ).toMatchObject({
      canPublish: false,
      canLift: false,
      takedown: { reason: 'abuse report' },
    });

    // Only a moderator lifts it; then the owner may publish again.
    expect(
      (await refusal(svc.liftSourceTakedown({ appListingId: LISTING, actor: owner }))).message
    ).toBe(svc.SOURCE_LIFT_FORBIDDEN_MESSAGE);
    expect(await svc.liftSourceTakedown({ appListingId: LISTING, actor: mod })).toEqual({
      lifted: true,
    });
    expect((await svc.publishAppSource({ appListingId: LISTING, actor: owner })).public).toBe(true);
  });

  it('the owner’s own unpublish records no takedown', async () => {
    liveApp();
    await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    await svc.unpublishAppSource({ appListingId: LISTING, actor: owner });
    expect(await svc.readSourceTakedown(LISTING)).toBeNull();
    expect((await svc.publishAppSource({ appListingId: LISTING, actor: owner })).public).toBe(true);
  });
});

describe('the zip download (streamSourceZip)', () => {
  class FakeRes extends Writable {
    statusCode = 0;
    headers: Record<string, unknown> = {};
    body: Buffer[] = [];
    sentJson: unknown = undefined;
    headersSent = false;
    setHeader(k: string, v: unknown) {
      this.headers[k.toLowerCase()] = v;
      return this;
    }
    status(code: number) {
      this.statusCode = code;
      return this;
    }
    json(body: unknown) {
      this.sentJson = body;
      this.headersSent = true;
      this.end();
      return this;
    }
    _write(chunk: Buffer, _enc: string, done: () => void) {
      this.headersSent = true;
      this.body.push(chunk);
      done();
    }
  }
  const visible = async (slug: string) => (slug === SLUG ? { id: LISTING, slug: SLUG } : null);
  async function ticket() {
    const { url } = await view.createSourceZipTicket({ slug: SLUG, gate: visible });
    return new URL(url, SITE).searchParams.get('ticket')!;
  }
  async function serve(t: string, maxBytes?: number) {
    const res = new FakeRes();
    await view.streamSourceZip(t, res as never, maxBytes === undefined ? {} : { maxBytes });
    return res;
  }

  it('streams the published commit’s zip once; a reused or unknown ticket is 404', async () => {
    liveApp();
    const { sha } = await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    const t = await ticket();
    const res = await serve(t);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['cache-control']).toBe('no-store');
    const zip = await JSZip.loadAsync(Buffer.concat(res.body));
    expect(Object.keys(zip.files)).toContain(`${SLUG}/src/App.tsx`);
    expect(String(res.headers['content-disposition'])).toContain(sha!.slice(0, 10));
    for (const again of [t, 'no-such-ticket-0000']) {
      const gone = await serve(again);
      expect(gone.statusCode).toBe(404);
      expect(gone.sentJson).toEqual({ error: view.ZIP_EXPIRED_MESSAGE });
    }
  });

  it('cuts off an archive over the size cap after the headers went out', async () => {
    liveApp();
    await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    const t = await ticket();
    // The host sends the archive in 8-byte chunks: the first goes out, the cap stops the stream.
    const handle = git.handle.bind(git);
    git.handle = async (url, init) => {
      const res = await handle(url, init);
      if (!url.pathname.endsWith('.zip')) return res;
      const bytes = new Uint8Array(await res.arrayBuffer());
      let at = 0;
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (at >= bytes.length) return controller.close();
            controller.enqueue(bytes.slice(at, at + 8));
            at += 8;
          },
        }),
        { status: 200 }
      );
    };
    const res = await serve(t, 10);
    expect(res.statusCode).toBe(200);
    expect(res.destroyed).toBe(true);
    expect(Buffer.concat(res.body).byteLength).toBeLessThanOrEqual(10);
  });

  it('a failure before anything was sent answers 503', async () => {
    liveApp();
    await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    const t = await ticket();
    const handle = git.handle.bind(git);
    git.handle = async (url, init) =>
      url.pathname.endsWith('.zip') ? new Response('boom', { status: 500 }) : handle(url, init);
    const res = await serve(t);
    expect(res.statusCode).toBe(503);
    expect(res.sentJson).toEqual({ error: 'Could not prepare the download' });
  });
});

describe('a ban', () => {
  it('unpublishes every source the user published and clears the links', async () => {
    liveApp();
    await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    expect(await svc.unpublishSourcesForUser(OWNER)).toBe(1);
    expect(kv.size).toBe(0);
    expect(listings.get(LISTING)!.sourceRepoUrl).toBeNull();
    expect(await svc.unpublishSourcesForUser(STRANGER)).toBe(0);
  });
});

describe('the source view', () => {
  const visible = async (slug: string) => (slug === SLUG ? { id: LISTING, slug: SLUG } : null);
  const hidden = async () => null;

  async function published() {
    const repo = liveApp();
    const pinned = git.commit(
      {
        'README.md': '# Pixel garden',
        'assets/logo.png': 'PNG\0\0binary',
        'big.txt': 'x'.repeat(view.SOURCE_VIEW_TEXT_MAX_BYTES + 1),
      },
      repo.branches.main
    );
    repo.branches.main = pinned;
    await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    return { repo, pinned };
  }

  it('serves the pinned commit’s files: text, binary and too-large, read only', async () => {
    const { repo, pinned } = await published();
    // Later commits are not served until the owner publishes again.
    repo.branches.main = git.commit({ 'README.md': '# Changed since' }, pinned);
    git.calls = [];
    const tree = await view.getPublishedSourceView({ slug: SLUG, gate: visible });
    expect(tree).toMatchObject({ slug: SLUG, sha: pinned, file: null });
    expect(tree.paths).toEqual([
      'README.md',
      'assets/logo.png',
      'big.txt',
      'block.manifest.json',
      'src/App.tsx',
    ]);
    const read = async (path: string) =>
      (await view.getPublishedSourceView({ slug: SLUG, path, gate: visible })).file;
    expect(await read('README.md')).toEqual({
      path: 'README.md',
      kind: 'text',
      size: 14,
      content: '# Pixel garden',
    });
    expect(await read('assets/logo.png')).toMatchObject({ kind: 'binary' });
    const blobReads = () => git.calls.filter((c) => c.path.includes('/git/blobs/')).length;
    const before = blobReads();
    expect(await read('big.txt')).toMatchObject({ kind: 'too-large' });
    // Sized by the tree, so never read.
    expect(blobReads()).toBe(before);
    const err = await refusal(read('.env'));
    expect(err.message).toBe(view.SOURCE_FILE_NOT_FOUND_MESSAGE);
    expectReadOnlySourceOrg();
  });

  it('a viewer the store gate hides gets NOT_FOUND before anything is read, as for unpublished source', async () => {
    await published();
    const kvReads = () =>
      dbMock.dbRead.keyValue.findUnique.mock.calls.length +
      dbMock.dbWrite.keyValue.findUnique.mock.calls.length;
    const reads = kvReads();
    git.calls = [];
    const err = await refusal(view.getPublishedSourceView({ slug: SLUG, gate: hidden }));
    expect(err.code).toBe('NOT_FOUND');
    expect(err.message).toBe(view.SOURCE_NOT_PUBLISHED_MESSAGE);
    expect(kvReads()).toBe(reads);
    expect(git.calls).toEqual([]);
    expect((await refusal(view.createSourceZipTicket({ slug: SLUG, gate: hidden }))).message).toBe(
      view.SOURCE_NOT_PUBLISHED_MESSAGE
    );
  });

  it('an unpublished app answers NOT_FOUND to a viewer who may see its listing', async () => {
    liveApp();
    const err = await refusal(view.getPublishedSourceView({ slug: SLUG, gate: visible }));
    expect(err.message).toBe(view.SOURCE_NOT_PUBLISHED_MESSAGE);
    await published();
    await svc.unpublishAppSource({ appListingId: LISTING, actor: mod });
    expect(
      (await refusal(view.getPublishedSourceView({ slug: SLUG, gate: visible }))).message
    ).toBe(view.SOURCE_NOT_PUBLISHED_MESSAGE);
  });

  it('a zip ticket is single use, and dies when the source is re-pinned', async () => {
    const { repo, pinned } = await published();
    const { url } = await view.createSourceZipTicket({ slug: SLUG, gate: visible });
    const ticket = new URL(url, SITE).searchParams.get('ticket')!;
    expect(await view.redeemSourceZipTicket(ticket)).toEqual({
      listingId: LISTING,
      slug: SLUG,
      sha: pinned,
    });
    expect(await view.redeemSourceZipTicket(ticket)).toBeNull();
    const second = new URL(
      (await view.createSourceZipTicket({ slug: SLUG, gate: visible })).url,
      SITE
    ).searchParams.get('ticket')!;
    repo.branches.main = git.commit({ 'src/more.ts': 'm' }, pinned);
    await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    expect(await view.redeemSourceZipTicket(second)).toBeNull();
  });
});

describe('scanFiles', () => {
  const file = (path: string, content: string) => ({
    path,
    content: Buffer.from(content, 'latin1'),
  });

  it('flags secret paths and token shapes anywhere in a file, and leaves templates and placeholders', async () => {
    expect(
      await scan.scanFiles('c1', [
        file('config/.env.production', 'A=1'),
        file('.env.example', 'API_KEY=your-key-here'),
        file('keys/id_ed25519.pub', 'ssh-ed25519 AAAA'),
        file('creds/.npmrc', 'registry=x'),
        file('src/db.ts', "const url = 'postgres://app:hunter22@db.internal:5432/x';"),
        file('src/ok.ts', "const url = 'postgres://app:${PASSWORD}@db:5432/x';"),
        file('src/deep.ts', `line one\nline two\n  const k = '${AWS_KEY}';\n`),
      ])
    ).toEqual([
      { commit: 'c1', path: 'config/.env.production', rule: 'path:env' },
      { commit: 'c1', path: 'creds/.npmrc', rule: 'path:credentials' },
      { commit: 'c1', path: 'src/db.ts', rule: 'url-password' },
      { commit: 'c1', path: 'src/deep.ts', rule: 'aws-access-key' },
    ]);
  });

  it('finds a token deep inside one long minified line (scanned in overlapping windows)', async () => {
    const line = `${'x'.repeat(scan.SCAN_WINDOW - 10)}"${AWS_KEY}"${'y'.repeat(20_000)}`;
    expect(await scan.scanFiles('c3', [file('dist.min.js', line)])).toEqual([
      { commit: 'c3', path: 'dist.min.js', rule: 'aws-access-key' },
    ]);
  });

  it('one large file is scanned in chunks that let the event loop run, and a token across a cut is found', async () => {
    let turns = 0;
    let running = true;
    const tick = () => {
      turns += 1;
      if (running) setImmediate(tick);
    };
    setImmediate(tick);
    // One 5 MiB line, the key straddling the first chunk boundary.
    const at = scan.SCAN_YIELD_CHARS - 8;
    const line = `${'x'.repeat(at)}"${AWS_KEY}"${'y'.repeat(5 * 1024 * 1024)}`;
    const findings = await scan.scanFiles('c5', [file('big.min.js', line)]);
    running = false;
    expect(findings).toEqual([{ commit: 'c5', path: 'big.min.js', rule: 'aws-access-key' }]);
    expect(turns).toBeGreaterThan(3);
  });

  it('a long adversarial line with no match finishes fast (no backtracking blow-up)', async () => {
    // `a.a.a.…` is what an unbounded `scheme://` prefix backtracks on: every position starts a
    // scheme candidate that runs to the end of the line before failing. Sized so that even a
    // quadratic regression (about 0.8 s here, measured with the old pattern) finishes long
    // before the test timeout and fails the bound outright; the linear scan takes milliseconds.
    const adversarial = 'a.'.repeat(30_000) + ':' + 'b'.repeat(1000);
    const started = performance.now();
    expect(await scan.scanFiles('c4', [file('evil.txt', adversarial)])).toEqual([]);
    expect(performance.now() - started).toBeLessThan(250);
  });
});
