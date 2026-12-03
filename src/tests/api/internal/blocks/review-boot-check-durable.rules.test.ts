import { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { envMock } from '~/__tests__/mocks/env.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import type * as FliptClient from '~/server/flipt/client';

/**
 * THE REVIEW BOOT CHECK's durable record and its routing under the build gate, end to end: the
 * REAL review-build watcher (probe, boot check, the one failure classifier and the guarded state
 * write) against a real Postgres (PGlite), then the REAL readers an author and a moderator go
 * through. Faked only at the process boundary: the network (fetch: the preview answers 200, the
 * checker per test), the flag store, and the Prisma delegate calls, which run as SQL on the same
 * database. No module of this repo is mocked.
 *
 * Decisions pinned here (the PR that added this file):
 *   - every check, shadow and enforce, any result, emits one structured log line and keeps one
 *     `KeyValue` row that the approve and production deploy writers never touch;
 *   - an ENFORCED clean failure is the app's own build failure (`preview-build-failed`): the author
 *     reads the browser error, a moderator read never does (operator decision "Author only");
 *   - shadow changes nothing about routing; `unavailable` fails open.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { mockFlag, holder } = vi.hoisted(() => ({
  mockFlag: { bootCheck: 'shadow' as string | null },
  holder: { db: null as unknown as PGlite },
}));

// The flag store is a process boundary.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: async () => false,
  getFliptVariant: async (flag: string) =>
    flag === 'app-blocks-review-boot-check' ? mockFlag.bootCheck : null,
}));

import { watchDirectPublishedReview } from '~/pages/api/internal/blocks/review-build-callback';
import {
  getReviewStatus,
  markRequestDeployState,
} from '~/server/services/blocks/publish-request.service';
import { BOOT_CHECK_LOG_NAME } from '~/server/services/blocks/review-boot-check.service';
import { reviewBuildGateOfRow } from '~/shared/constants/app-review-build-gate';
import { redactDeployDetailForAuthor } from '~/shared/utils/review-boot-check';
import {
  reviewBuildAuthorView,
  withoutBuildExcerpt,
} from '~/shared/utils/review-build-author-view';

const SLUG = 'app-a';
const VERSION = '1.4.0';
const PUBREQ = 'pubreq_0123456789ABCDEFGHJKMNPQRS';
const SHA = 'c'.repeat(40);
// An earlier pass of this request (the build gate's record), which an enforced failure must drop.
const VERIFIED_SHA = 'd'.repeat(40);
const HOST = 'review-abc123def4567890.civit.ai';
// Text only the app's page can produce: wherever it shows up, the browser error went there.
const MARKER = 'zq-boot-marker-7f3a91';
// A secret shape the app printed: the redaction must remove it before anyone reads it.
const SECRET = 'sk-live0123456789abcdefXYZ'; // gitleaks:allow
const CONSOLE_ERROR = `TypeError: ${MARKER} is not a function (key ${SECRET})`;
const FAILED = {
  result: 'failed',
  ms: 10012,
  messagesSeen: ['BLOCK_HELLO'],
  consoleErrors: [CONSOLE_ERROR],
  failedRequests: [],
  nonJsModuleResponses: 0,
};

type Row = {
  status: string;
  deploy_state: string | null;
  deploy_detail: string | null;
};

const fetchMock = vi.fn();
let checker: { status: number; body: unknown } = { status: 200, body: FAILED };
const checkerSays = (body: unknown, status = 200) => {
  checker = { status, body };
};
const settledCalls: unknown[][] = [];

/** One review build of this request settling through the real watcher. */
const settle = () =>
  watchDirectPublishedReview({
    publishRequestId: PUBREQ,
    slug: SLUG,
    sha: SHA,
    baseDetail: {
      sha: SHA,
      host: HOST,
      url: `https://${HOST}/${SLUG}`,
      verifiedSha: VERIFIED_SHA,
      verifiedAt: '2026-12-01T00:00:00.000Z',
    },
    onSettled: (...a: unknown[]) => void settledCalls.push(a),
  });

const row = async (): Promise<Row> =>
  (
    await holder.db.query<Row>(
      `SELECT status, deploy_state, deploy_detail FROM app_block_publish_requests WHERE id = $1`,
      [PUBREQ]
    )
  ).rows[0];

const gate = async () => {
  const r = await row();
  return reviewBuildGateOfRow({ deployState: r.deploy_state, deployDetail: r.deploy_detail });
};

/** The durable records, as the evidence query reads them. */
const records = async () =>
  (
    await holder.db.query<{ key: string; value: Record<string, unknown> }>(
      `SELECT key, value FROM "KeyValue" WHERE key LIKE 'app-block-review-boot-check:%' ORDER BY key`
    )
  ).rows;

/** The boot-check log lines, as handed to the logger (the suite's shared `logToAxiom` stand-in). */
const bootLogLines = () =>
  (loggingMock.logToAxiom.mock.calls as unknown[][])
    .map(
      ([data]) =>
        data as { name?: string; type: string; message: string; payload: Record<string, unknown> }
    )
    .filter((data) => data?.name === BOOT_CHECK_LOG_NAME);

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(`
    SET TIME ZONE 'UTC';
    CREATE TABLE app_block_publish_requests (
      id TEXT PRIMARY KEY, slug TEXT, version TEXT, status TEXT, forgejo_commit_sha TEXT,
      deploy_state TEXT, deploy_detail TEXT, deploy_updated_at TIMESTAMPTZ
    );
    CREATE TABLE "KeyValue" (key TEXT PRIMARY KEY, value JSONB NOT NULL);
  `);
});
afterAll(() => holder.db.close());

beforeEach(async () => {
  await holder.db.exec(`TRUNCATE app_block_publish_requests, "KeyValue";`);
  await holder.db.query(
    `INSERT INTO app_block_publish_requests (id, slug, version, status, deploy_state, deploy_detail)
     VALUES ($1, $2, $3, 'pending', 'preview-deploying', $4)`,
    [
      PUBREQ,
      SLUG,
      VERSION,
      JSON.stringify({
        sha: SHA,
        host: HOST,
        url: `https://${HOST}/${SLUG}`,
        verifiedSha: VERIFIED_SHA,
      }),
    ]
  );
  settledCalls.length = 0;
  mockFlag.bootCheck = 'shadow';
  checkerSays(FAILED);
  envMock.set({
    APP_BLOCK_BOOT_CHECK_URL: 'http://boot-checker.test',
    APPS_REVIEW_INGRESS_TARGET: undefined,
    APPS_DEV_TUNNEL_INGRESS_TARGET: undefined,
  });
  vi.stubEnv('NEXTAUTH_SECRET', 'test-nextauth-secret');
  fetchMock.mockImplementation(async (url: unknown) =>
    String(url).endsWith('/v1/boot-check')
      ? new Response(JSON.stringify(checker.body), { status: checker.status })
      : new Response('<!doctype html>', { status: 200 })
  );
  vi.stubGlobal('fetch', fetchMock);
  loggingMock.logToAxiom.mockClear();

  // The Prisma delegate calls these paths make, as SQL on the same database.
  dbMock.dbRead.appBlockPublishRequest.findUnique.mockImplementation((async (args: {
    where: { id: string };
  }) => {
    const r = (
      await holder.db.query<Record<string, unknown>>(
        `SELECT * FROM app_block_publish_requests WHERE id = $1`,
        [args.where.id]
      )
    ).rows[0];
    if (!r) return null;
    return {
      id: r.id,
      slug: r.slug,
      version: r.version,
      status: r.status,
      manifest: {},
      deployState: r.deploy_state,
      deployDetail: r.deploy_detail,
      deployUpdatedAt: r.deploy_updated_at,
    };
  }) as never);
  dbMock.dbWrite.appBlockPublishRequest.updateMany.mockImplementation((async (args: {
    where: Record<string, unknown>;
    data: { deployState: string | null; deployDetail: string | null };
  }) => {
    const w = args.where;
    // The build-slot release (`OR` shape) matches only rows that are not an active pending
    // preview; every row here is one, so it matches nothing, as it would.
    if (w.OR) return { count: 0 };
    const known = ['id', 'slug', 'forgejoCommitSha', 'status', 'deployState', 'deployDetail'];
    const unknown = Object.keys(w).filter((k) => !known.includes(k));
    if (unknown.length > 0) throw new Error(`updateMany where not modelled: ${unknown.join(',')}`);
    const ds = w.deployState as string | { startsWith: string } | undefined;
    const res = await holder.db.query(
      `UPDATE app_block_publish_requests
         SET deploy_state = $1, deploy_detail = $2, deploy_updated_at = now()
       WHERE ($3::text IS NULL OR id = $3)
         AND ($4::text IS NULL OR slug = $4)
         AND ($5::text IS NULL OR forgejo_commit_sha = $5)
         AND ($6::text IS NULL OR status = $6)
         AND ($7::text IS NULL OR deploy_state = $7)
         AND ($8::text IS NULL OR deploy_state LIKE $8 || '%')
         AND ($9::text IS NULL OR strpos(deploy_detail, $9) > 0)`,
      [
        args.data.deployState,
        args.data.deployDetail,
        (w.id as string) ?? null,
        (w.slug as string) ?? null,
        (w.forgejoCommitSha as string) ?? null,
        (w.status as string) ?? null,
        typeof ds === 'string' ? ds : null,
        typeof ds === 'object' ? ds.startsWith : null,
        (w.deployDetail as { contains?: string } | undefined)?.contains ?? null,
      ]
    );
    return { count: res.affectedRows ?? 0 };
  }) as never);
  dbMock.dbWrite.keyValue.upsert.mockImplementation((async (args: {
    where: { key: string };
    create: { key: string; value: unknown };
    update: { value: unknown };
  }) => {
    await holder.db.query(
      `INSERT INTO "KeyValue" (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [args.where.key, JSON.stringify(args.create.value)]
    );
    return args.create;
  }) as never);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

describe('the boot check result is kept where later writers do not reach it', () => {
  it('🔴 the record survives the approve and the production go-live writers', async () => {
    await settle();
    // The approve, then the production build going live: the same writer approveRequest and the
    // build callback use. Each REPLACES deploy_detail.
    await holder.db.query(
      `UPDATE app_block_publish_requests SET status = 'approved', forgejo_commit_sha = $2 WHERE id = $1`,
      [PUBREQ, SHA]
    );
    await markRequestDeployState(SLUG, SHA, 'building');
    await markRequestDeployState(SLUG, SHA, 'live');
    // The writers really did erase the detail's copy (else this test proves nothing).
    expect(await row()).toMatchObject({
      status: 'approved',
      deploy_state: 'live',
      deploy_detail: null,
    });

    const kept = await records();
    expect(kept).toHaveLength(1);
    expect(kept[0].key).toMatch(new RegExp(`^app-block-review-boot-check:${PUBREQ}:\\d{4}-`));
    expect(kept[0].value).toEqual({
      publishRequestId: PUBREQ,
      slug: SLUG,
      version: VERSION,
      sha: SHA,
      mode: 'shadow',
      result: 'failed',
      ms: 10012,
      checkedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      firstError: `TypeError: ${MARKER} is not a function (key [redacted])`,
      messagesSeen: ['BLOCK_HELLO'],
      unavailableReason: null,
    });
  });

  it('🔴 every check emits ONE structured log line, redacted, without the preview URL', async () => {
    await settle();
    const lines = bootLogLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      type: 'info',
      message: 'review boot check failed (shadow)',
      payload: {
        publishRequestId: PUBREQ,
        slug: SLUG,
        version: VERSION,
        sha: SHA,
        mode: 'shadow',
        result: 'failed',
        ms: 10012,
        firstError: `TypeError: ${MARKER} is not a function (key [redacted])`,
        messagesSeen: ['BLOCK_HELLO'],
        unavailableReason: null,
      },
    });
    const serialized = JSON.stringify(lines[0]);
    expect(serialized).not.toContain(SECRET);
    // The checker was sent a tokened URL; the log line never carries it.
    expect(serialized).not.toContain('mr=');
    expect(serialized).not.toContain(HOST);
  });
});

describe('routing: shadow records, enforce routes a clean failure to the author', () => {
  it('🔴 shadow + failed routes nothing: preview-live, still verified, settled live', async () => {
    mockFlag.bootCheck = 'shadow';
    await settle();
    expect((await row()).deploy_state).toBe('preview-live');
    expect(await gate()).toBe('verified');
    expect(settledCalls).toEqual([[PUBREQ, true]]);
  });

  it("🔴 enforce + failed: the app's own build failure; the author reads the browser error, no moderator read does", async () => {
    mockFlag.bootCheck = 'enforce';
    await settle();
    const r = await row();
    expect(r.deploy_state).toBe('preview-build-failed');
    // The earlier pass is dropped: out of the moderator queue, and Approve is refused by the gate.
    expect(await gate()).toBe('build-failed');
    // No agent review is spent on it.
    expect(settledCalls).toEqual([[PUBREQ, false, { startAgentReview: false }]]);

    // AUTHOR: the history / App Assistant view and the CLI's detail carry the redacted error.
    const authorView = reviewBuildAuthorView({
      status: r.status,
      deployState: r.deploy_state,
      deployDetail: r.deploy_detail,
    });
    expect(authorView?.state).toBe('failed');
    expect(authorView?.excerpt).toBe(
      [
        'The app loaded but never sent BLOCK_READY within 10s.',
        `First error: TypeError: ${MARKER} is not a function (key [redacted])`,
        'Messages the app sent: BLOCK_HELLO',
      ].join('\n')
    );
    const authorDetail = redactDeployDetailForAuthor(r.deploy_detail) ?? '';
    expect(JSON.parse(authorDetail).buildFailure.excerpt).toBe(authorView?.excerpt);
    expect(authorDetail).not.toContain(SECRET);

    // MODERATOR: the review page's status read and the history view for a non-team reader.
    const modStatus = await getReviewStatus({ publishRequestId: PUBREQ });
    expect(modStatus.detail.buildFailure).toEqual({
      cause: 'app',
      rule: 'boot-check',
      attempt: 1,
      at: expect.any(String),
    });
    expect(modStatus.detail.bootCheck).toMatchObject({ result: 'failed', mode: 'enforce' });
    expect(JSON.stringify(modStatus)).not.toContain(MARKER);
    expect(JSON.stringify(modStatus)).not.toContain('BLOCK_HELLO');
    expect(withoutBuildExcerpt(authorView ?? null)?.excerpt).toBeNull();
  });

  it('🔴 enforce + unavailable (checker down) fails open: preview-live, still verified', async () => {
    mockFlag.bootCheck = 'enforce';
    checkerSays({ error: 'down' }, 503);
    await settle();
    expect((await row()).deploy_state).toBe('preview-live');
    expect(await gate()).toBe('verified');
    expect(settledCalls).toEqual([[PUBREQ, true]]);
    // Recorded and logged all the same.
    expect((await records()).map((k) => k.value.result)).toEqual(['unavailable']);
    expect(bootLogLines().map((l) => l.payload.unavailableReason)).toEqual(['server']);
  });
});
