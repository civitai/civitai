import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Publishing an app's source repo (`civitai-apps-src/<slug>`), end to end against a FAKE git host at
 * the HTTP boundary (global `fetch`) and in-memory listing / block / source-repo rows behind the
 * canonical db mock.
 *
 * The fake models what the service relies on: a repo's `private` flag, which a PATCH changes except
 * on a fork of a private repo (the host answers 200 and keeps it private, as Gitea's
 * `updateBasicProperties` forces a fork's visibility to its parent's); branch / tag / pull request
 * heads, each list paged; the commits a head reaches, paged; and each commit's diff.
 */

const HOST = 'https://git-api.fake.test';
const PUBLIC_HOST = 'git.example.test';
const SRC = 'civitai-apps-src';
const BUILD = 'civitai-apps';
const REVIEW = 'civitai-apps-review';

type FakeRepo = {
  private: boolean;
  fork: boolean;
  parentPrivate: boolean;
  branches: Record<string, string>;
  tags: Record<string, string>;
  pulls: string[];
};

class FakeGit {
  repos = new Map<string, FakeRepo>();
  commits = new Map<string, { parents: string[]; diff: string }>();
  calls: Array<{ method: string; path: string; body?: unknown }> = [];
  /** The host's own page cap: a page never holds more rows than this, whatever `limit` asks. */
  maxPage = 50;
  /** Runs inside a PATCH that makes a repo public, before it answers (a push landing then). */
  onPublish: (() => void) | null = null;
  seq = 0;

  repo(org: string, slug: string, init: Partial<FakeRepo> = {}): FakeRepo {
    const r: FakeRepo = {
      private: true,
      fork: false,
      parentPrivate: false,
      branches: {},
      tags: {},
      pulls: [],
      ...init,
    };
    this.repos.set(`${org}/${slug}`, r);
    return r;
  }

  commit(diff: string, parents: string[] = []): string {
    const sha = (++this.seq).toString(16).padStart(40, 'a');
    this.commits.set(sha, { parents, diff });
    return sha;
  }

  /** `git log <sha>`: the commits it reaches, newest first. */
  log(sha: string): string[] {
    const out: string[] = [];
    const queue = [sha];
    const seen = new Set<string>();
    while (queue.length) {
      const s = queue.shift()!;
      if (seen.has(s) || !this.commits.has(s)) continue;
      seen.add(s);
      out.push(s);
      queue.push(...this.commits.get(s)!.parents);
    }
    return out;
  }

  writes() {
    return this.calls.filter((c) => c.method !== 'GET');
  }

  handle(url: URL, init: RequestInit): Response {
    const method = (init.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    this.calls.push({ method, path, body });
    const json = (status: number, data?: unknown) =>
      new Response(data === undefined ? null : JSON.stringify(data), { status });
    const page = <T>(rows: T[]) => {
      const n = Number(url.searchParams.get('page') ?? '1');
      const limit = Math.min(Number(url.searchParams.get('limit') ?? '30'), this.maxPage);
      return json(200, rows.slice((n - 1) * limit, n * limit));
    };
    const m = path.match(/^\/api\/v1\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
    if (!m) return json(500, { message: `unhandled ${method} ${path}` });
    const repo = this.repos.get(`${m[1]}/${decodeURIComponent(m[2])}`);
    if (!repo) return json(404, { message: 'no repo' });
    const rest = m[3] ?? '';
    const view = () => ({
      private: repo.private,
      fork: repo.fork,
      parent: repo.fork ? { private: repo.parentPrivate } : null,
    });
    if (!rest && method === 'GET') return json(200, view());
    if (!rest && method === 'PATCH') {
      if (typeof body.private === 'boolean' && !(repo.fork && repo.parentPrivate)) {
        if (repo.private && !body.private) this.onPublish?.();
        repo.private = body.private;
      }
      return json(200, view());
    }
    if (rest === '/branches')
      return page(Object.entries(repo.branches).map(([name, id]) => ({ name, commit: { id } })));
    if (rest === '/tags')
      return page(Object.entries(repo.tags).map(([name, sha]) => ({ name, commit: { sha } })));
    if (rest === '/pulls') return page(repo.pulls.map((sha) => ({ head: { sha } })));
    if (rest === '/commits')
      return page(this.log(url.searchParams.get('sha')!).map((sha) => ({ sha })));
    const diff = rest.match(/^\/git\/commits\/([0-9a-f]+)\.diff$/);
    if (diff) {
      const c = this.commits.get(diff[1]);
      return c ? new Response(c.diff, { status: 200 }) : json(404, {});
    }
    return json(500, { message: `unhandled ${method} ${path}` });
  }
}

/** A diff adding `files` (path → content). */
const added = (files: Record<string, string>) =>
  Object.entries(files)
    .map(
      ([p, c]) =>
        `diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,${
          c.split('\n').length
        } @@\n${c
          .split('\n')
          .map((l) => `+${l}`)
          .join('\n')}`
    )
    .join('\n');
const deleted = (p: string) =>
  `diff --git a/${p} b/${p}\ndeleted file mode 100644\n--- a/${p}\n+++ /dev/null\n@@ -1 +0,0 @@\n-x`;

// Built at run time, so this file holds no token-shaped literal for a secret scanner to flag.
const AWS_KEY = ['AKIA', 'Q3EGRIAXL5TWFZ7N'].join('');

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
};
let listings: Map<string, Listing>;
let blocks: Map<string, { id: string; blockId: string; ownerUserId: number }>;
let sourceRows: Map<string, { slug: string; ownerUserId: number; appBlockId: string | null }>;

import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';

const svc = await import('~/server/services/blocks/app-source-publish.service');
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
  dbMock.dbRead.appBlock.findUnique.mockImplementation(async (a: { where: { id: string } }) => {
    const b = blocks.get(a.where.id);
    return b ? { id: b.id, blockId: b.blockId, app: { userId: b.ownerUserId } } : null;
  });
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
    if (sql.includes('FROM "app_source_repos" sr')) {
      const userId = values[0] as number;
      return [...sourceRows.values()]
        .filter(
          (r) =>
            (!r.appBlockId && r.ownerUserId === userId) ||
            (r.appBlockId && blocks.get(r.appBlockId)?.ownerUserId === userId)
        )
        .map((r) => ({
          slug: r.slug,
          listingId:
            [...listings.values()].find((l) => l.appBlockId === r.appBlockId && r.appBlockId)?.id ??
            null,
        }));
    }
    throw new Error(`unexpected query: ${sql}`);
  };
  dbMock.dbWrite.$queryRaw.mockImplementation(query);
  dbMock.dbRead.$queryRaw.mockImplementation(query);
}

const redisStore = new Map<string, string>();
function installRedis() {
  redisStore.clear();
  redisMock.redis.set.mockImplementation(async (k: string, v: string, o?: { NX?: boolean }) => {
    if (o?.NX && redisStore.has(k)) return null;
    redisStore.set(k, v);
    return 'OK';
  });
  redisMock.redis.eval.mockImplementation(
    async (_script: string, { keys, arguments: args }: { keys: string[]; arguments: string[] }) => {
      if (redisStore.get(keys[0]) !== args[0]) return 0;
      redisStore.delete(keys[0]);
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
const LINK = `https://${PUBLIC_HOST}/${SRC}/${SLUG}`;
const owner = { id: OWNER, isModerator: false };

/** A live app with a private source repo holding a clean two-commit history on `main`. */
function liveApp() {
  listings.set(LISTING, {
    id: LISTING,
    slug: SLUG,
    kind: 'onsite',
    status: 'approved',
    appBlockId: BLOCK,
    revisionOfId: null,
    sourceRepoUrl: null,
  });
  blocks.set(BLOCK, { id: BLOCK, blockId: SLUG, ownerUserId: OWNER });
  sourceRows.set(SLUG, { slug: SLUG, ownerUserId: OWNER, appBlockId: BLOCK });
  const c1 = git.commit(added({ 'block.manifest.json': '{"blockId":"pixel-garden"}' }));
  const c2 = git.commit(added({ 'src/App.tsx': 'export const App = () => null;' }), [c1]);
  // The build and review repos exist under the same slug, so a call to them would be answered.
  git.repo(BUILD, SLUG);
  git.repo(REVIEW, SLUG);
  return git.repo(SRC, SLUG, { branches: { main: c2 } });
}

beforeEach(() => {
  vi.clearAllMocks();
  git = new FakeGit();
  listings = new Map();
  blocks = new Map();
  sourceRows = new Map();
  installDb();
  installRedis();
  setEnv({
    FORGEJO_BASE_URL: HOST,
    FORGEJO_PUBLIC_URL: `https://${PUBLIC_HOST}`,
    FORGEJO_ADMIN_TOKEN: 'admin-token-test',
    FORGEJO_API_TIMEOUT_MS: 15000,
    FORGEJO_COMMIT_TIMEOUT_MS: 60000,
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

/** Every request named only the source org. */
function expectOnlySourceOrg() {
  expect(git.calls.length).toBeGreaterThan(0);
  for (const c of git.calls) expect(c.path).toMatch(new RegExp(`^/api/v1/repos/${SRC}/`));
}

// ---------------------------------------------------------------------------

describe('publishAppSource', () => {
  it('the owner publishes: the scan reads every commit, the repo turns public, the listing links it', async () => {
    const repo = liveApp();
    // A revision of the listing is open: it carries the link too, or approving it would clear it.
    listings.set('apl_shadow', {
      ...listings.get(LISTING)!,
      id: 'apl_shadow',
      slug: 'rev-x',
      status: 'draft',
      revisionOfId: LISTING,
    });
    const result = await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    expect(result).toEqual({ public: true, url: LINK, changed: true });
    expect(repo.private).toBe(false);
    expect(listings.get(LISTING)!.sourceRepoUrl).toBe(LINK);
    expect(listings.get('apl_shadow')!.sourceRepoUrl).toBe(LINK);
    // Both commits' diffs were read (before the flip, and none new after it).
    const diffs = git.calls.filter((c) => c.path.endsWith('.diff')).map((c) => c.path);
    expect(new Set(diffs).size).toBe(2);
    expect(git.writes()).toEqual([
      { method: 'PATCH', path: `/api/v1/repos/${SRC}/${SLUG}`, body: { private: false } },
    ]);
    expectOnlySourceOrg();
  });

  it('pages each list until an empty page, so a host page smaller than asked misses nothing', async () => {
    const repo = liveApp();
    git.maxPage = 2;
    let head = repo.branches.main;
    for (let i = 0; i < 5; i++) head = git.commit(added({ [`src/f${i}.ts`]: `${i}` }), [head]);
    const leak = git.commit(added({ 'old.ts': `const k = '${AWS_KEY}';` }));
    head = git.commit(added({ 'src/last.ts': 'x' }), [head, leak]);
    repo.branches.main = head;
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.code).toBe('PRECONDITION_FAILED');
    expect(err.message).toContain('old.ts');
    expect(repo.private).toBe(true);
  });

  it('a moderator may publish an app that is not theirs', async () => {
    const repo = liveApp();
    const result = await svc.publishAppSource({
      appListingId: LISTING,
      actor: { id: MOD, isModerator: true },
    });
    expect(result.public).toBe(true);
    expect(repo.private).toBe(false);
  });

  it.each([
    ['a stranger', { id: STRANGER, isModerator: false }],
    ['a banned owner', { id: OWNER, isModerator: false, bannedAt: new Date() }],
  ])('%s is refused before any git-host call', async (_who, actor) => {
    const repo = liveApp();
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor }));
    expect(err.code).toBe('FORBIDDEN');
    expect(err.message).toBe(svc.SOURCE_PUBLISH_FORBIDDEN_MESSAGE);
    expect(git.calls).toEqual([]);
    expect(repo.private).toBe(true);
  });

  it('is idempotent: publishing a public repo links it again and changes nothing else', async () => {
    const repo = liveApp();
    await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    listings.get(LISTING)!.sourceRepoUrl = null;
    git.calls = [];
    const again = await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    expect(again).toEqual({ public: true, url: LINK, changed: false });
    expect(git.writes()).toEqual([]);
    expect(git.calls.some((c) => c.path.endsWith('.diff'))).toBe(false);
    expect(repo.private).toBe(false);
    expect(listings.get(LISTING)!.sourceRepoUrl).toBe(LINK);
  });

  it('a secret anywhere in the history refuses it, naming file, commit and rule, and flips nothing', async () => {
    const repo = liveApp();
    // An .env committed and deleted later, on main; a key on a side branch only.
    const env = git.commit(added({ '.env': 'TOKEN=abc' }), [repo.branches.main]);
    const gone = git.commit(deleted('.env'), [env]);
    repo.branches.main = gone;
    const side = git.commit(added({ 'src/cfg.ts': `export const k = '${AWS_KEY}';` }), [gone]);
    repo.branches['experiment'] = side;
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.code).toBe('PRECONDITION_FAILED');
    expect(err.message).toBe(
      scan.secretScanRefusalMessage([
        { commit: gone, path: '.env', rule: 'path:env' },
        { commit: env, path: '.env', rule: 'path:env' },
        { commit: side, path: 'src/cfg.ts', rule: 'aws-access-key' },
      ])
    );
    expect(err.message).not.toContain(AWS_KEY);
    expect(git.writes()).toEqual([]);
    expect(repo.private).toBe(true);
    expect(listings.get(LISTING)!.sourceRepoUrl).toBeNull();
  });

  it('a secret pushed between the scan and the flip turns the repo private again', async () => {
    const repo = liveApp();
    let late = '';
    git.onPublish = () => {
      late = git.commit(added({ 'k.pem': 'x' }), [repo.branches.main]);
      repo.branches.main = late;
    };
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.message).toBe(
      scan.secretScanRefusalMessage([{ commit: late, path: 'k.pem', rule: 'path:key' }])
    );
    expect(repo.private).toBe(true);
    expect(git.writes().map((w) => w.body)).toEqual([{ private: false }, { private: true }]);
    expect(listings.get(LISTING)!.sourceRepoUrl).toBeNull();
  });

  it('a fork of a private repo is refused without a PATCH', async () => {
    const repo = liveApp();
    repo.fork = true;
    repo.parentPrivate = true;
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.message).toBe(svc.SOURCE_PUBLISH_FORK_MESSAGE);
    expect(git.writes()).toEqual([]);
  });

  it('a host that answers the PATCH but keeps the repo private is reported, not linked', async () => {
    liveApp();
    git.handle = ((orig) =>
      function (this: FakeGit, url: URL, init: RequestInit) {
        if ((init.method ?? 'GET').toUpperCase() === 'PATCH')
          return new Response(JSON.stringify({ private: true }), { status: 200 });
        return orig.call(this, url, init);
      })(git.handle);
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.message).toBe(svc.SOURCE_PUBLISH_FORK_MESSAGE);
    expect(listings.get(LISTING)!.sourceRepoUrl).toBeNull();
  });

  it('refuses a listing that is not live yet, and one whose source repo belongs to another app', async () => {
    liveApp();
    listings.get(LISTING)!.status = 'draft';
    let err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.message).toBe(svc.SOURCE_PUBLISH_NOT_LIVE_MESSAGE);
    listings.get(LISTING)!.status = 'approved';
    sourceRows.set(SLUG, { slug: SLUG, ownerUserId: STRANGER, appBlockId: 'ab_someone_else' });
    blocks.set('ab_someone_else', { id: 'ab_someone_else', blockId: SLUG, ownerUserId: STRANGER });
    err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.code).toBe('NOT_FOUND');
    expect(err.message).toBe(svc.NO_SOURCE_REPO_MESSAGE);
    expect(git.calls).toEqual([]);
  });

  it('refuses a listing that already links another source', async () => {
    liveApp();
    listings.get(LISTING)!.sourceRepoUrl = 'https://github.com/someone/pixel-garden';
    const err = await refusal(svc.publishAppSource({ appListingId: LISTING, actor: owner }));
    expect(err.message).toBe(
      svc.sourcePublishOtherLinkMessage('https://github.com/someone/pixel-garden')
    );
    expect(git.calls).toEqual([]);
  });
});

describe('unpublishAppSource', () => {
  it('turns the repo private and clears only its own link, on the listing and its revision', async () => {
    const repo = liveApp();
    await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    listings.set('apl_shadow', {
      ...listings.get(LISTING)!,
      id: 'apl_shadow',
      slug: 'rev-x',
      status: 'draft',
      revisionOfId: LISTING,
    });
    git.calls = [];
    const result = await svc.unpublishAppSource({ appListingId: LISTING, actor: owner });
    expect(result).toEqual({ public: false, url: null, changed: true });
    expect(repo.private).toBe(true);
    expect(listings.get(LISTING)!.sourceRepoUrl).toBeNull();
    expect(listings.get('apl_shadow')!.sourceRepoUrl).toBeNull();
    expect(git.writes()).toEqual([
      { method: 'PATCH', path: `/api/v1/repos/${SRC}/${SLUG}`, body: { private: true } },
    ]);
    expectOnlySourceOrg();
    // Again: nothing to change.
    expect(await svc.unpublishAppSource({ appListingId: LISTING, actor: owner })).toEqual({
      public: false,
      url: null,
      changed: false,
    });
  });

  it('leaves a link the manifest set alone', async () => {
    liveApp();
    listings.get(LISTING)!.sourceRepoUrl = 'https://github.com/someone/pixel-garden';
    await svc.unpublishAppSource({ appListingId: LISTING, actor: owner });
    expect(listings.get(LISTING)!.sourceRepoUrl).toBe('https://github.com/someone/pixel-garden');
  });

  it('a stranger cannot unpublish', async () => {
    const repo = liveApp();
    repo.private = false;
    const err = await refusal(
      svc.unpublishAppSource({ appListingId: LISTING, actor: { id: STRANGER, isModerator: false } })
    );
    expect(err.code).toBe('FORBIDDEN');
    expect(repo.private).toBe(false);
  });
});

describe('a ban', () => {
  it('turns every source repo the user owns private and clears its link', async () => {
    const repo = liveApp();
    await svc.publishAppSource({ appListingId: LISTING, actor: owner });
    const unbound = git.repo(SRC, 'loose-app', { private: false });
    sourceRows.set('loose-app', { slug: 'loose-app', ownerUserId: OWNER, appBlockId: null });
    const theirs = git.repo(SRC, 'not-theirs', { private: false });
    sourceRows.set('not-theirs', { slug: 'not-theirs', ownerUserId: STRANGER, appBlockId: null });
    git.calls = [];
    expect(await svc.makeSourceReposPrivateForUser(OWNER)).toBe(2);
    expect(repo.private).toBe(true);
    expect(unbound.private).toBe(true);
    expect(theirs.private).toBe(false);
    expect(listings.get(LISTING)!.sourceRepoUrl).toBeNull();
    expectOnlySourceOrg();
  });
});

describe('scanCommitDiff', () => {
  it('flags secret paths and token shapes in added lines, never in removed or context lines', () => {
    const diff = [
      added({ 'config/.env.production': 'A=1' }),
      added({ '.env.example': 'API_KEY=your-key-here' }),
      added({ 'keys/id_ed25519.pub': 'ssh-ed25519 AAAA' }),
      added({ 'src/db.ts': "const url = 'postgres://app:hunter22@db.internal:5432/x';" }),
      added({ 'src/ok.ts': "const url = 'postgres://app:${PASSWORD}@db:5432/x';" }),
      `diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1,2 +1,2 @@\n-const old = '${AWS_KEY}';\n ${AWS_KEY}\n+++ not a header`,
    ].join('\n');
    expect(scan.scanCommitDiff('c1', diff)).toEqual([
      { commit: 'c1', path: 'config/.env.production', rule: 'path:env' },
      { commit: 'c1', path: 'src/db.ts', rule: 'url-password' },
    ]);
  });

  it('reads the path from the header of a renamed file', () => {
    const diff =
      'diff --git a/a.txt b/creds/.npmrc\nsimilarity index 100%\nrename from a.txt\nrename to creds/.npmrc';
    expect(scan.scanCommitDiff('c2', diff)).toEqual([
      { commit: 'c2', path: 'creds/.npmrc', rule: 'path:credentials' },
    ]);
  });
});
