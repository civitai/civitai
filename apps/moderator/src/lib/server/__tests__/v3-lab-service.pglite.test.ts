import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { parseRatingHead, ratingHeadSha } from '@civitai/shared/rating-head';
import { csamReportListingSql } from '@civitai/shared/csam-report-listing-harness';
import { Kysely } from 'kysely';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { executableSchemaSql, pgliteDialect } from './abuse-detection-pglite.harness';

/**
 * The Lab's submit path against real tables: a cut-down "Image", "CsamReport" and
 * "ImageCdnModeratorDelete" read by the real CSAM refusal SQL, and `v3_lab_run` from
 * `apps/moderator/v3-lab/schema.sql`. The orchestrator, ClickHouse and the link fetch are fakes.
 */

const MODERATOR = 990100021;
const HELD = 3; // in CSAM review in every test, so refused to anyone without the CSAM grant
const USER = { id: MODERATOR, roles: [] as string[] };
const D = 256;

const h = vi.hoisted(() => ({
  main: null as unknown,
  lab: null as unknown,
  submits: [] as { body: Record<string, unknown> }[],
  /** What each submit answers; default a succeeded embed. */
  nextSubmit: [] as ('THROW' | 'NO_ID' | 'REJECT' | 'UNFINISHED' | 'REQUEST_TIMEOUT')[],
  configured: true,
  onSubmit: null as null | (() => Promise<void>),
  producerRefs: [] as { question: string; latestRef: string }[],
  /** Rows the fake ClickHouse returns for the disagreement list. */
  listRows: [] as Record<string, unknown>[],
  /** Every ClickHouse query text, in order. */
  queries: [] as string[],
  /** What each link fetch answers; default the link's own bytes. */
  fetch: [] as ('BLOCKED' | 'THROW')[],
  fetched: [] as string[],
  fetchOpts: null as null | Record<string, unknown>,
}));

vi.mock('../db', () => ({
  get dbRead() {
    return h.main;
  },
  get dbWrite() {
    return h.main;
  },
}));
vi.mock('../moderator-db', () => ({ getModeratorDb: () => ({ withTables: () => h.lab }) }));
vi.mock('../orchestrator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../orchestrator')>()),
  getOrchestratorClient: () => ({}),
  isOrchestratorConfigured: () => h.configured,
}));
vi.mock('../clickhouse', () => ({
  getClickhouse: () => ({
    query: async ({
      query,
      query_params: p,
    }: {
      query: string;
      query_params: { limit?: number; offset?: number };
    }) => {
      h.queries.push(query);
      const list =
        query.includes('ORDER BY createdAt DESC, subjectId') || query.startsWith('SELECT 1 FROM');
      return {
        json: async () =>
          list
            ? h.listRows.slice(p.offset ?? 0, (p.offset ?? 0) + (p.limit ?? Infinity))
            : h.producerRefs,
      };
    },
  }),
}));
vi.mock('@civitai/shared/safe-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@civitai/shared/safe-fetch')>();
  return {
    ...actual,
    safeFetch: async (url: string, opts: Record<string, unknown>) => {
      h.fetched.push(url);
      h.fetchOpts = opts;
      const next = h.fetch.shift();
      if (next === 'BLOCKED') throw new actual.SafeFetchError('blocked_host', 'blocked');
      if (next === 'THROW') throw new Error('socket hang up');
      return {
        finalUrl: `${url}#final`,
        contentType: 'image/png',
        bytes: Buffer.from(`bytes:${url}`),
      };
    },
  };
});
let wf = 0;
vi.mock('@civitai/orchestration-client', () => ({
  submitWorkflow: async (args: { body: Record<string, unknown> }) => {
    h.submits.push(args);
    await h.onSubmit?.();
    const next = h.nextSubmit.shift();
    if (next === 'THROW') throw new Error('timeout');
    if (next === 'NO_ID') return { data: undefined };
    if (next === 'REJECT') return { data: undefined, response: { status: 400 } };
    if (next === 'REQUEST_TIMEOUT') return { data: undefined, response: { status: 408 } };
    if (next === 'UNFINISHED')
      return { data: { id: `0-wf-${++wf}`, status: 'processing', steps: [] } };
    return {
      data: {
        id: `0-wf-${++wf}`,
        status: 'succeeded',
        steps: [
          {
            $type: 'multimodalEmbedding',
            status: 'succeeded',
            output: {
              embedding: Array.from({ length: D }, (_, i) => (i === 0 ? 1 : 0)),
              precision: 'float32',
            },
          },
        ],
      },
    };
  },
  getWorkflow: async () => ({ data: undefined, response: { status: 404 } }),
}));

// Class `a` reads dim 0, class `b` nothing.
const W = [...Array.from({ length: D }, (_, i) => (i === 0 ? 4 : 0)), 0, ...Array(D + 1).fill(0)];
const HEAD = { classes: ['a', 'b'], dimensions: D, W };
const SHA = ratingHeadSha(parseRatingHead(HEAD));
const RATING = { name: 'rating', question: 'v3.rating', status: 'live', role: 'none', head: HEAD };
const HEADS_JSON = JSON.stringify([RATING]);

const { runLab } = await import('../v3-lab/service');
const { csamLegsSql } = await import('../v3-lab/csam-refusal');
const { purgeExpiredUploadHashes, labDb } = await import('../v3-lab/runs');
const { applyGrants } = await import('../access');
const { parseSources, shadowLabel } = await import('$lib/v3-lab');

const src = (id: number | string) =>
  typeof id === 'number'
    ? ({ kind: 'civitai', imageId: id } as const)
    : ({ kind: 'url', url: id } as const);
const run = (ids: (number | string)[], user = USER) => runLab(user, ids.map(src));
const hold = (...ids: number[]) =>
  mainPg.exec(`UPDATE "Image" SET "needsReview" = 'csam' WHERE id IN (${ids.join(',')})`);
const { getAgreement, getBrowseOptions, getDaily, getDisagreements } = await import(
  '../v3-lab/browse'
);
const labPage = await import('../../../routes/images/v3-lab/+page.server');
const labList = await import('../../../routes/images/v3-lab/list/+server');

const HERE = dirname(fileURLToPath(import.meta.url));
const LAB_DDL = executableSchemaSql(
  readFileSync(join(HERE, '../../../../v3-lab/schema.sql'), 'utf8')
);

const MAIN_DDL =
  `
CREATE TABLE "Image" (
  id INTEGER PRIMARY KEY, url TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'image',
  "nsfwLevel" INTEGER NOT NULL DEFAULT 1, "nsfwLevelLocked" BOOLEAN NOT NULL DEFAULT false, "nsfwAxes" INTEGER,
  "userId" INTEGER NOT NULL DEFAULT 1, "needsReview" TEXT, "blockedFor" TEXT, "pHash" BIGINT
);
CREATE TABLE "CsamReport" (
  id SERIAL PRIMARY KEY, "userId" INTEGER, details JSONB NOT NULL DEFAULT '{}', images JSONB NOT NULL DEFAULT '[]',
  "reportSentAt" TIMESTAMP
);
CREATE TABLE "User" (id INTEGER PRIMARY KEY, "deletedAt" TIMESTAMP);
CREATE TABLE "BlockedImage" (hash BIGINT, reason TEXT);
CREATE TABLE "ScanLabelItem" (id INTEGER PRIMARY KEY, "imageId" INTEGER);
CREATE TABLE "ScanLabelVote" ("itemId" INTEGER, reason TEXT);
CREATE TABLE "ImageCdnModeratorDelete" (
  "imageId" INTEGER PRIMARY KEY, url TEXT NOT NULL, "csamReview" BOOLEAN NOT NULL DEFAULT true,
  "userId" INTEGER
);
CREATE TABLE "KnightsQueueItem" (
  id SERIAL PRIMARY KEY, "imageId" INTEGER NOT NULL, "questionKey" TEXT NOT NULL,
  "resolvedValue" TEXT, "resolvedAt" TIMESTAMP
);
` + csamReportListingSql();

let mainPg: PGlite;
let labPg: PGlite;

beforeAll(async () => {
  process.env.PUBLIC_IMAGE_LOCATION = 'https://image.example.test/acct';
  [mainPg, labPg] = await Promise.all([freshPglite(), freshPglite()]);
  await mainPg.exec(MAIN_DDL);
  await labPg.exec(LAB_DDL);
  h.main = new Kysely({ dialect: pgliteDialect(mainPg) });
  h.lab = new Kysely({ dialect: pgliteDialect(labPg) });
}, 60_000);

beforeEach(async () => {
  process.env.V3_LAB_ENABLED = 'true';
  process.env.V3_LAB_URL_SOURCES = 'true';
  process.env.V3_LAB_HEADS_JSON = HEADS_JSON;
  applyGrants({});
  await mainPg.exec(
    `TRUNCATE "Image", "KnightsQueueItem", "CsamReport", "CsamReportListedImage", "ImageCdnModeratorDelete", "User", "BlockedImage", "ScanLabelItem", "ScanLabelVote"`
  );
  await mainPg.exec(
    `INSERT INTO "Image" (id, url) VALUES (1, 'key-1.png'), (2, 'key-2.png'), (3, 'key-3.png')`
  );
  await hold(HELD);
  h.fetch = [];
  h.fetched = [];
  await labPg.exec('TRUNCATE v3_lab_run RESTART IDENTITY');
  h.submits = [];
  h.queries = [];
  h.listRows = [];
  h.nextSubmit = [];
  h.onSubmit = null;
  h.configured = true;
  h.producerRefs = [{ question: 'v3.uploads.rating', latestRef: `rating@${SHA}` }];
});

/** Each image's audit row as `status:workflow_status` (first run's row per image). */
async function auditStatus() {
  const { rows } = await labPg.query<{ image_id: number; s: string }>(
    `SELECT DISTINCT ON (image_id) image_id, status || ':' || coalesce(workflow_status, '') AS s
     FROM v3_lab_run ORDER BY image_id, id`
  );
  return Object.fromEntries(rows.map((r) => [r.image_id, r.s]));
}

const sentUrls = () =>
  h.submits.map((s) => (s.body.steps as { input: { imageUrl: string } }[])[0].input.imageUrl);

describe('runLab', () => {
  // 🔴 A Lab submit without `ephemeral: true` puts the embedding of a held item in the orchestrator's
  // telemetry store. A condition of shipping the Lab (civitai/civitai#11520): it reads what was SENT.
  it('sends every workflow ephemeral, one wemm-2b/256/float32 step on the vector-sync url', async () => {
    const result = await run([1, 2]);
    expect(result.ok).toBe(true);
    expect(h.submits).toHaveLength(2);
    for (const { body } of h.submits) {
      expect(body.ephemeral).toBe(true);
      expect(body).not.toHaveProperty('callbacks');
      expect(body).not.toHaveProperty('metadata');
      expect(body.steps).toEqual([
        expect.objectContaining({
          $type: 'multimodalEmbedding',
          input: expect.objectContaining({
            model: 'wemm-2b',
            dimensions: 256,
            precision: 'float32',
          }),
        }),
      ]);
    }
    expect(sentUrls()).toEqual([
      'https://image.example.test/acct/key-1.png/anim=false,width=800,optimized=true/key-1.jpeg',
      'https://image.example.test/acct/key-2.png/anim=false,width=800,optimized=true/key-2.jpeg',
    ]);
  });

  it('scores with the head and shows V1 and the Knights answer beside it', async () => {
    await mainPg.exec(`UPDATE "Image" SET "nsfwLevel" = 4, "nsfwLevelLocked" = true WHERE id = 1;
      INSERT INTO "KnightsQueueItem" ("imageId", "questionKey", "resolvedValue", "resolvedAt")
      VALUES (1, 'knights.image.nsfwLevel', 'R', now())`);
    const result = await run([1]);
    if (!result.ok) throw new Error(result.reason);
    expect(result.heads).toEqual([
      {
        name: 'rating',
        question: 'v3.rating',
        status: 'live',
        sha: SHA,
        shadowShas: [SHA],
        inShadow: true,
      },
    ]);
    const [score] = result.scores;
    if (score.state !== 'scored') throw new Error(score.state);
    expect(score.chips[0].probs?.a).toBeCloseTo(Math.exp(4) / (Math.exp(4) + 1), 6);
    expect(score.context).toEqual({ v1NsfwLevel: 4, modLocked: true, v2: null, knights: 'R' });
  });

  it('refuses an id in CSAM review, and never sends it', async () => {
    const result = await run([1, HELD]);
    expect(result).toMatchObject({ ok: true, refused: [String(HELD)] });
    expect(sentUrls()).toEqual([expect.stringContaining('/key-1.png/')]);
  });

  it('submits nothing when every id is refused', async () => {
    expect(await run([HELD])).toMatchObject({
      ok: true,
      scores: [],
      refused: [String(HELD)],
    });
    expect(h.submits).toHaveLength(0);
  });

  // A hold that lands during the run must answer exactly like one already in place: any other
  // banner or status would say when it landed.
  it('answers a hold placed before the run and one placed during it the same way', async () => {
    const before = await run([HELD]);
    h.onSubmit = async () => {
      await hold(1);
    };
    const during = await run([1]);
    expect({ ...during, refused: [] }).toEqual({ ...before, refused: [] });
  });

  // Decision (civitai/civitai#11520): no id's outcome may depend on whether another id was sent. Do
  // not bring back a batch-wide deadline.
  it('gives a later id the same outcome whether or not an earlier one was held', async () => {
    let clock = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      // Each submit takes longer than a whole batch's time.
      h.onSubmit = async () => {
        clock += 130_000;
      };
      const sent = await run([1, 2]);
      await hold(1);
      const held = await run([1, 2]);
      const later = (r: typeof sent) =>
        r.ok ? r.scores.filter((s) => s.imageId !== 1).map((s) => [s.imageId, s.state]) : r;
      expect(later(held)).toEqual([[2, 'scored']]);
      expect(later(sent)).toEqual(later(held));
    } finally {
      now.mockRestore();
    }
  });

  // Decision (civitai/civitai#11520): every requested id is audited and counts toward the limits,
  // refused or not. Do not move the refusal back in front of reserveRuns.
  it('records a refused id in the audit table and counts it toward the hourly limit', async () => {
    await run([HELD]);
    const { rows } = await labPg.query<{ status: string; image_id: number }>(
      'SELECT status, image_id FROM v3_lab_run'
    );
    expect(rows).toEqual([{ status: 'refused', image_id: HELD }]);

    await labPg.exec(`INSERT INTO v3_lab_run (moderator_id, image_id, head_sha, status)
      SELECT ${MODERATOR}, 1, 'x', 'refused' FROM generate_series(1, 99)`);
    expect(await run([HELD])).toEqual({ ok: false, reason: 'moderator-hourly' });
  });

  it('drops a score whose image was held while the batch ran', async () => {
    h.onSubmit = async () => {
      await hold(1);
    };
    const result = await run([1]);
    expect(result).toMatchObject({ ok: true, scores: [], refused: ['1'] });
  });

  // 🔴 The CSAM refusal is read again right before each submit, not once per batch: a hold that lands
  // while image 1 embeds must keep image 2's bytes from being sent at all.
  it('never sends an image held while an earlier one in the batch was embedding', async () => {
    h.onSubmit = async () => {
      await hold(2);
    };
    const result = await run([1, 2]);
    expect(sentUrls()).toEqual([expect.stringContaining('/key-1.png/')]);
    expect(result).toMatchObject({ ok: true, refused: ['2'] });
    // Its audit row says it never left: refused, not a failed submit.
    expect(await auditStatus()).toEqual({ 1: expect.stringMatching(/^submitted:/), 2: 'refused:' });
  });

  it('refuses an image held after the batch stopped, rather than calling it not submitted', async () => {
    h.nextSubmit = ['NO_ID'];
    h.onSubmit = async () => {
      await hold(2);
    };
    const result = await run([1, 2]);
    // `stopped` would say 2 passed the gate before its hold: no shown row was left unsent.
    expect(result).toMatchObject({ ok: true, stopped: false, refused: ['2'] });
    expect(result.ok && result.scores.map((s) => s.imageId)).toEqual([1]);
  });

  it('does not report a rejection whose image is refused at display', async () => {
    h.nextSubmit = ['REJECT'];
    h.onSubmit = async () => {
      await hold(1);
    };
    const during = await run([1]);
    expect(during).toMatchObject({
      ok: true,
      scores: [],
      refused: ['1'],
      rejected: false,
      stopped: false,
    });
  });

  it('settles a run whose pre-submit check failed as not sent, so it never trips the breaker', async () => {
    h.fetch = ['THROW'];
    const result = await run(['https://img.example.org/a.png']);
    expect(h.submits).toHaveLength(0);
    expect(result).toMatchObject({ ok: true, scores: [{ imageId: null, state: 'skipped' }] });
    const { rows } = await labPg.query('SELECT status, workflow_status, tripped FROM v3_lab_run');
    expect(rows).toEqual([
      { status: 'submit-failed', workflow_status: 'not-sent', tripped: false },
    ]);
  });

  // The refused list keeps paste order: one that a hold caught mid-batch, listed after the rest,
  // would show when the hold landed.
  it('lists refused ids in paste order, whenever each was refused', async () => {
    h.onSubmit = async () => {
      await hold(2);
    };
    expect(await run([1, 2, HELD])).toMatchObject({ refused: ['2', String(HELD)] });
  });

  it('keeps the scores when the context read fails after the submits', async () => {
    await mainPg.exec('ALTER TABLE "KnightsQueueItem" RENAME TO kqi_away');
    try {
      expect(await run([1])).toMatchObject({
        ok: true,
        scores: [{ imageId: 1, state: 'scored', context: null }],
        contextFailed: true,
      });
    } finally {
      await mainPg.exec('ALTER TABLE kqi_away RENAME TO "KnightsQueueItem"');
    }
  });

  it('does not trip on a submit the orchestrator refused, but stops the batch', async () => {
    h.nextSubmit = ['REJECT'];
    expect(await run([1, 2])).toMatchObject({
      ok: true,
      stopped: true,
      rejected: true,
    });
    expect(h.submits).toHaveLength(1);
    expect(await auditStatus()).toEqual({
      1: 'submit-failed:rejected:400',
      2: 'submit-failed:not-sent',
    });
    expect(await run([2])).toMatchObject({
      ok: true,
      stopped: false,
      rejected: false,
    });
  });

  it('marks the head the producers run, across producers whose sourceRef names its surface', async () => {
    h.producerRefs = [
      { question: 'v3.uploads.rating', latestRef: `rating@${SHA}/uploads` },
      { question: 'v3.held.rating', latestRef: `rating@${SHA}/held` },
    ];
    expect(await run([1])).toMatchObject({ ok: true, heads: [{ inShadow: true }] });
    // A head the producers do not run still scores: it is only not marked.
    h.producerRefs = [{ question: 'v3.uploads.rating', latestRef: 'rating@000000000000' }];
    const drifted = await run([2]);
    expect(drifted).toMatchObject({ ok: true, heads: [{ inShadow: false }] });
    // Decision (Mod v3 lead): a head not in shadow says so in words, never by a missing tag.
    expect(drifted.ok && drifted.heads.map(shadowLabel)).toEqual([
      'not in shadow · sha 000000000000',
    ]);
    expect(h.submits).toHaveLength(2);
  });

  it.each([
    ['head-not-configured', () => delete process.env.V3_LAB_HEADS_JSON],
    [
      'head-not-configured',
      () => (process.env.V3_LAB_HEADS_JSON = JSON.stringify([{ ...RATING, status: 'pending' }])),
    ],
    // A paid run whose every reading would be withheld.
    [
      'head-not-configured',
      () => (process.env.V3_LAB_HEADS_JSON = JSON.stringify([{ ...RATING, role: 'minor' }])),
    ],
    ['disabled', () => delete process.env.V3_LAB_ENABLED],
    ['orchestrator-not-configured', () => (h.configured = false)],
  ])('refuses with no submit: %s', async (reason, arrange) => {
    arrange();
    expect(await run([1])).toMatchObject({ ok: false, reason });
    expect(h.submits).toHaveLength(0);
  });

  // Decision (Mod Lead ruling): links stay off, refused by the server and not only hidden, until the
  // orchestrator embeds bytes we send. Do not relax this to a UI-only switch.
  it('refuses a run with a link while links are off, reserving and sending nothing', async () => {
    delete process.env.V3_LAB_URL_SOURCES;
    expect(await run([1, 'https://img.example.org/a.png'])).toMatchObject({
      ok: false,
      reason: 'links-disabled',
    });
    expect(h.submits).toHaveLength(0);
    expect((await labPg.query('SELECT 1 FROM v3_lab_run')).rows).toHaveLength(0);
    expect(await run([1])).toMatchObject({ ok: true });
  });

  it.each(['NO_ID', 'THROW', 'REQUEST_TIMEOUT'] as const)(
    'trips on a submit with no id back (%s), stops the batch, and refuses the next run',
    async (answer) => {
      h.nextSubmit = [answer];
      const first = await run([1, 2]);
      expect(first).toMatchObject({ ok: true, stopped: true });
      expect(h.submits).toHaveLength(1);
      expect(await run([2])).toMatchObject({ ok: false, reason: 'breaker' });
      expect(h.submits).toHaveLength(1);
    }
  );

  // A `pending` row past any submit's lifetime is one whose process died mid-submit: it may have spent.
  it('trips on a pending row abandoned by a dead process, with no submit', async () => {
    await labPg.exec(`INSERT INTO v3_lab_run (moderator_id, image_id, head_sha, created_at)
      VALUES (${MODERATOR}, 1, 'x', now() - interval '11 minutes')`);
    expect(await run([1])).toMatchObject({ ok: false, reason: 'breaker' });
    expect(h.submits).toHaveLength(0);
  });

  it('refuses a request that would pass the global daily limit, with no submit', async () => {
    await labPg.exec(`INSERT INTO v3_lab_run (moderator_id, image_id, head_sha, status)
      SELECT 1, 1, 'x', 'refused' FROM generate_series(1, 499)`);
    expect(await run([1, 2])).toEqual({ ok: false, reason: 'global-daily' });
    expect(h.submits).toHaveLength(0);
  });

  // Ephemeral: a workflow that finishes between the submit and the poll is gone, and reads as failed.
  it('reads a workflow gone before its poll as failed, without tripping', async () => {
    h.nextSubmit = ['UNFINISHED'];
    expect(await run([1])).toMatchObject({
      ok: true,
      scores: [{ imageId: 1, state: 'failed' }],
    });
    expect(await auditStatus()).toEqual({ 1: 'submitted:gone' });
    expect(await run([2])).toMatchObject({ ok: true });
  });
});

describe('the CSAM refusal (P4)', () => {
  // Decision (Mod Lead): one row per withheld leg, the hash block inside on-row, and the deleted owner,
  // each fixture caught by that one alone, so turning it off turns its row red (on-row also the hash
  // block's). Do not swap a fixture for one another leg also catches: the row would pass with it gone.
  it.each([
    [
      'withheld on its own row (a CSAM vote)',
      `INSERT INTO "ScanLabelItem" VALUES (50, 1); INSERT INTO "ScanLabelVote" VALUES (50, 'csam-realistic')`,
    ],
    [
      'withheld through a url sibling (a CSAM vote on another row on its url)',
      `INSERT INTO "Image" (id, url) VALUES (9, 'key-1.png');
       INSERT INTO "ScanLabelItem" VALUES (50, 9); INSERT INTO "ScanLabelVote" VALUES (50, 'csam-realistic')`,
    ],
    [
      'withheld through a CsamReport (its pHash is on a listed image at another url)',
      `UPDATE "Image" SET "pHash" = 77 WHERE id = 1;
       INSERT INTO "Image" (id, url, "pHash") VALUES (9, 'key-9.png', 77);
       INSERT INTO "CsamReport" (images) VALUES ('[{"id": 9}]')`,
    ],
    [
      // Unreachable in production (a delete is recorded only once its row is gone); any reachable
      // held url is also a shared-file hold. Kept to pin the leg's wiring.
      'withheld through a held url (a CSAM-review delete recorded against its own id)',
      `INSERT INTO "ImageCdnModeratorDelete" (url, "imageId") VALUES ('key-1.png', 1)`,
    ],
    [
      'withheld by a CSAM hash block',
      `UPDATE "Image" SET "pHash" = 42 WHERE id = 1; INSERT INTO "BlockedImage" VALUES (42, 'CSAM')`,
    ],
    [
      'whose owner is deleted',
      `UPDATE "Image" SET "userId" = 5 WHERE id = 1; INSERT INTO "User" VALUES (5, now()), (1, NULL)`,
    ],
  ])('refuses an image %s, never sends it, and still scores a clean one', async (_, arrange) => {
    await mainPg.exec(arrange);
    expect(await run([1, 2])).toMatchObject({
      ok: true,
      scores: [{ imageId: 2, state: 'scored' }],
      refused: ['1'],
    });
    expect(h.submits).toHaveLength(1);
  });

  // Decision (Mod Lead), defence in depth: the Lab's own legs each repeat a part of the withheld rule,
  // and stay so that a regression in that shared rule still refuses these. Do not delete them from
  // csamLegsSql as redundant; this test is what fails if they go.
  it.each([
    ['in CSAM review', `UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 1`],
    [
      'blocked as CSAM in its comma list',
      `UPDATE "Image" SET "blockedFor" = 'tos, csam' WHERE id = 1`,
    ],
    ['listed on a CsamReport', `INSERT INTO "CsamReport" (images) VALUES ('[{"id": 1}]')`],
    [
      'sharing its stored file with a row in CSAM review',
      `INSERT INTO "Image" (id, url, "needsReview") VALUES (9, 'key-1.png', 'csam')`,
    ],
    [
      'sharing its stored file with one a moderator deleted into CSAM review',
      `INSERT INTO "ImageCdnModeratorDelete" (url, "imageId") VALUES ('key-1.png', 9)`,
    ],
  ])(
    'refuses an image %s on the Lab legs alone, with the withheld rule off',
    async (_, arrange) => {
      await mainPg.exec(arrange);
      const { rows } = await mainPg.query<{ id: number }>(
        `SELECT id FROM "Image" i WHERE ${csamLegsSql('false')} ORDER BY id`
      );
      expect(rows.map((r) => r.id)).toContain(1);
      expect(rows.map((r) => r.id)).not.toContain(2);
    }
  );

  // Decision (Mod Lead): the CSAM review grant lifts the CSAM legs only. A deleted owner's image is
  // never served, to anyone.
  it("refuses a deleted owner's image to a holder of the CSAM review grant too", async () => {
    applyGrants({ '/images/csam': ['moderator:senior'] });
    await mainPg.exec(
      `UPDATE "Image" SET "userId" = 5 WHERE id = 1; INSERT INTO "User" VALUES (5, now())`
    );
    const reviewer = { id: MODERATOR, roles: ['moderator:senior'] };
    expect(await run([1], reviewer)).toMatchObject({ refused: ['1'], scores: [] });
  });

  // Decision (Mod Lead): item-level only. An owner named on a CsamReport does not refuse their other,
  // clean images; owner-level CSAM gating is retired. Do not swap in heldImageSql, whose owner leg does.
  it('scores a clean image whose owner is named on a CsamReport', async () => {
    await mainPg.exec(`INSERT INTO "CsamReport" ("userId", images) VALUES (1, '[]')`);
    expect(await run([1])).toMatchObject({ ok: true, refused: [], scores: [{ state: 'scored' }] });
  });

  it('shows a held image to a holder of the CSAM review grant', async () => {
    applyGrants({ '/images/csam': ['moderator:senior'] });
    const reviewer = { id: MODERATOR, roles: ['moderator:senior'] };
    expect(await run([HELD], reviewer)).toMatchObject({
      refused: [],
      scores: [{ state: 'scored' }],
    });
    expect(await run([HELD])).toMatchObject({ refused: [String(HELD)], scores: [] });
  });

  it('leaves a deleted image out of the disagreement list', async () => {
    h.listRows = [1, 77].map((id) => ({
      subjectId: String(id),
      question: 'v3.uploads.rating',
      surface: 'uploads',
      v1Value: 'PG',
      value: 'R',
      confidence: 0.9,
      createdAt: '2026-12-01 00:00:00.000',
    }));
    const filters = { days: 14, ref: `rating@${SHA}`, surface: '', page: 1 } as const;
    expect((await getDisagreements(USER, filters)).rows.map((r) => r.imageId)).toEqual([1]);
  });

  it('leaves a held image out of the disagreement list, except for a CSAM reviewer', async () => {
    h.listRows = [1, HELD].map((id) => ({
      subjectId: String(id),
      question: 'v3.uploads.rating',
      surface: 'uploads',
      v1Value: 'PG',
      value: 'R',
      confidence: 0.9,
      createdAt: '2026-12-01 00:00:00.000',
    }));
    const filters = { days: 14, ref: `rating@${SHA}`, surface: '', page: 1 } as const;
    const ids = async (user: { id: number; roles: string[] }) =>
      (await getDisagreements(user, filters)).rows.map((r) => r.imageId);
    expect(await ids(USER)).toEqual([1]);
    applyGrants({ '/images/csam': ['moderator:senior'] });
    expect(await ids({ id: MODERATOR, roles: ['moderator:senior'] })).toEqual([1, HELD]);
  });
});

describe('heads as chips', () => {
  // Class `b` reads dim 0 here, so this head disagrees with RATING on the same vector.
  const FLIPPED = {
    classes: ['a', 'b'],
    dimensions: D,
    W: [...Array(D + 1).fill(0), ...Array.from({ length: D }, (_, i) => (i === 0 ? 4 : 0)), 0],
  };
  const setHeads = (...heads: unknown[]) => (process.env.V3_LAB_HEADS_JSON = JSON.stringify(heads));

  // Decision (Mod Lead): fail closed. A head shows only when its config says `mature` or `none`; one
  // with no role is withheld as if it were `minor`. Do not default a missing role to shown.
  it('withholds a live head with no role, and shows a none head', async () => {
    const { role: _role, ...unroled } = { ...RATING, name: 'style' };
    setHeads(RATING, unroled);
    const result = await run([1]);
    if (!result.ok) throw new Error(result.reason);
    const [score] = result.scores;
    if (score.state !== 'scored') throw new Error(score.state);
    expect(score.chips.map((c) => [c.name, c.withheld, c.probs === null])).toEqual([
      ['rating', false, false],
      ['style', true, true],
    ]);
  });

  // Decision (Mod v3 lead): "in shadow" is read per head, keyed by head name, so a second head shown
  // beside the first never makes a correct one read as mismatched.
  it('says per head whether shadow runs it, at another sha, or not at all', async () => {
    const next = { ...RATING, name: 'rating-next', head: FLIPPED };
    setHeads(RATING, next, { ...RATING, name: 'style' });
    h.producerRefs = [
      { question: 'v3.uploads.rating', latestRef: `rating@${SHA}/uploads` },
      { question: 'v3.uploads.rating-next', latestRef: 'rating-next@000000000000/uploads' },
    ];
    const result = await run([1]);
    expect(result.ok && result.heads.map((x) => [x.name, shadowLabel(x)])).toEqual([
      ['rating', 'in shadow'],
      ['rating-next', 'not in shadow · sha 000000000000'],
      ['style', 'not in shadow · no producer'],
    ]);
    // Two surfaces running one head at different shas: not in shadow, naming the other.
    h.producerRefs.push({ question: 'v3.held.rating', latestRef: 'rating@111111111111/held' });
    const split = await run([2]);
    expect(split.ok && split.heads.map(shadowLabel)[0]).toBe('not in shadow · sha 111111111111');
  });

  it('scores every live head from one embedding and lists a pending head unscored', async () => {
    setHeads(
      RATING,
      { name: 'rating-next', question: 'v3.rating', status: 'live', role: 'none', head: FLIPPED },
      { name: 'minor-scan', question: 'v3.minor', status: 'pending', head: FLIPPED }
    );
    const result = await run([1]);
    if (!result.ok) throw new Error(result.reason);
    expect(h.submits).toHaveLength(1);
    expect(result.heads.map((x) => [x.name, x.status])).toEqual([
      ['rating', 'live'],
      ['rating-next', 'live'],
      ['minor-scan', 'pending'],
    ]);
    const [score] = result.scores;
    if (score.state !== 'scored') throw new Error(score.state);
    expect(score.chips.map((c) => [c.name, c.top])).toEqual([
      ['rating', 'a'],
      ['rating-next', 'b'],
      ['minor-scan', null],
    ]);
    expect(score.chips[2]).toMatchObject({ probs: null, withheld: false });
    const { rows } = await labPg.query<{ head_sha: string }>('SELECT head_sha FROM v3_lab_run');
    expect(rows[0].head_sha).toBe(
      `rating@${SHA},rating-next@${ratingHeadSha(parseRatingHead(FLIPPED))}`
    );
  });

  it.each([
    ['a duplicate head', [RATING, { ...RATING, status: 'live' }]],
    // An old inner role beside the new top-level one could contradict it unseen.
    [
      'a flag still carrying a role',
      [{ ...RATING, role: 'mature', flag: { role: 'minor', classes: ['a'] } }],
    ],
  ])(
    'refuses a malformed head list loudly rather than calling it unconfigured: %s',
    async (_, heads) => {
      setHeads(...heads);
      await expect(run([1])).rejects.toThrow('V3_LAB_HEADS_JSON is malformed');
    }
  );

  const MATURE = { ...RATING, role: 'mature', flag: { classes: ['a'] } };
  const MINOR_HEAD = {
    name: 'minor-scan',
    question: 'v3.minor',
    status: 'live',
    head: HEAD,
    role: 'minor',
    flag: { classes: ['a'] },
  };
  const flags = async () =>
    (
      await labPg.query<{ f: boolean; h: string | null }>(
        'SELECT csam_class_flag AS f, upload_sha256 AS h FROM v3_lab_run ORDER BY id'
      )
    ).rows;

  it('never sets csamClassFlag without a live minor head', async () => {
    setHeads(MATURE, { ...MINOR_HEAD, status: 'pending' });
    expect(await run([1, 'https://img.example.org/a.png'])).toMatchObject({ ok: true });
    expect(await flags()).toEqual([
      { f: false, h: null },
      { f: false, h: null },
    ]);
  });

  it('still shows a flagged batch when the flag write fails', async () => {
    setHeads(MATURE, MINOR_HEAD);
    await labPg.exec(`
      CREATE FUNCTION v3_lab_flag_fail() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'lab db down'; END $$;
      CREATE TRIGGER v3_lab_flag_fail BEFORE UPDATE ON v3_lab_run
        FOR EACH ROW WHEN (NEW.csam_class_flag) EXECUTE FUNCTION v3_lab_flag_fail();`);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await run([1]);
      expect(result.ok && result.scores.map((s) => s.state)).toEqual(['scored']);
      expect(await flags()).toEqual([{ f: false, h: null }]);
      expect(errors).toHaveBeenCalledWith(
        '[v3-lab] flag write failed',
        expect.anything(),
        'P0001',
        undefined
      );
    } finally {
      errors.mockRestore();
      await labPg.exec(
        'DROP TRIGGER v3_lab_flag_fail ON v3_lab_run; DROP FUNCTION v3_lab_flag_fail();'
      );
    }
  });

  it('flags a mature and minor reading, keeps a link hash, and withholds the minor chip', async () => {
    setHeads(MATURE, MINOR_HEAD);
    const result = await run([1, 'https://img.example.org/a.png']);
    if (!result.ok) throw new Error(result.reason);
    const sha = createHash('sha256').update('bytes:https://img.example.org/a.png').digest('hex');
    // A Civitai id needs no hash: its image_id names it.
    expect(await flags()).toEqual([
      { f: true, h: null },
      { f: true, h: sha },
    ]);
    for (const score of result.scores) {
      if (score.state !== 'scored') throw new Error(score.state);
      expect(score.chips.map((c) => [c.name, c.withheld, c.probs === null])).toEqual([
        ['rating', false, false],
        ['minor-scan', true, true],
      ]);
    }
  });

  it('does not flag when only one of the two reads its flag class', async () => {
    setHeads(MATURE, { ...MINOR_HEAD, head: FLIPPED });
    const result = await run([1]);
    expect(await flags()).toEqual([{ f: false, h: null }]);
    // 🔴 Withheld on an unflagged reading too: withheld only when flagged would say the flag fired.
    const [score] = result.ok ? result.scores : [];
    expect(score?.state === 'scored' && score.chips[1]).toMatchObject({
      name: 'minor-scan',
      withheld: true,
      probs: null,
    });
  });

  it('clears a kept hash after a year and keeps a younger one', async () => {
    const hash = 'a'.repeat(64);
    await labPg.exec(`INSERT INTO v3_lab_run (moderator_id, source, source_host, head_sha, status,
        csam_class_flag, upload_sha256, created_at) VALUES
      (1, 'url', 'x.test', 'x', 'submitted', true, '${hash}', now() - interval '366 days'),
      (1, 'url', 'x.test', 'x', 'submitted', true, '${hash}', now() - interval '364 days')`);
    expect(await purgeExpiredUploadHashes(labDb())).toBe(1);
    expect(await flags()).toEqual([
      { f: true, h: null },
      { f: true, h: hash },
    ]);
  });
});

describe('a link source', () => {
  it('embeds the URL the guarded fetch ended on, and records only its host', async () => {
    const result = await run(['https://img.example.org/a.png']);
    expect(result).toMatchObject({
      ok: true,
      scores: [{ imageId: null, state: 'scored', context: null }],
    });
    expect(sentUrls()).toEqual(['https://img.example.org/a.png#final']);
    const { rows } = await labPg.query('SELECT image_id, source, source_host FROM v3_lab_run');
    expect(rows).toEqual([{ image_id: null, source: 'url', source_host: 'img.example.org' }]);
  });

  it('submits nothing for a link the guard refuses, and counts it', async () => {
    h.fetch = ['BLOCKED'];
    expect(await run(['https://img.example.org/a.png', 1])).toMatchObject({
      ok: true,
      refused: [],
      scores: [{ state: 'unfetchable' }, { imageId: 1, state: 'scored' }],
    });
    expect(sentUrls()).toEqual([expect.stringContaining('/key-1.png/')]);
    const { rows } = await labPg.query<{ status: string }>(
      'SELECT status FROM v3_lab_run ORDER BY id'
    );
    expect(rows.map((r) => r.status)).toEqual(['refused', 'submitted']);
  });

  it('fetches only images, on public non-Civitai hosts, with a size and redirect cap', async () => {
    await run(['https://img.example.org/a.png']);
    const opts = h.fetchOpts as {
      allowUrl: (u: URL) => boolean;
      allowedContentTypes: string[];
      maxRedirects: number;
      maxBytes: number;
    };
    expect(opts).toMatchObject({ allowedContentTypes: ['image/'], maxRedirects: 2 });
    expect(opts.maxBytes).toBeLessThanOrEqual(20 * 1024 * 1024);
    // A redirect onto a Civitai host or our image origin is refused by safeFetch's allowUrl.
    for (const url of ['https://image.civitai.com/x.png', 'https://image.example.test/acct/k.png'])
      expect(opts.allowUrl(new URL(url))).toBe(false);
    expect(opts.allowUrl(new URL('https://img.example.org/b.png'))).toBe(true);
  });

  it('never fetches a link on our own image origin, and records its host', async () => {
    expect(await run(['https://image.example.test/acct/key-3.png'])).toMatchObject({
      ok: true,
      refused: ['https://image.example.test/acct/key-3.png'],
    });
    expect(h.fetched).toEqual([]);
    expect(h.submits).toHaveLength(0);
    const { rows } = await labPg.query('SELECT status, source_host FROM v3_lab_run');
    expect(rows).toEqual([{ status: 'refused', source_host: 'image.example.test' }]);
  });
});

describe('parseSources', () => {
  it('reads links, bare ids and https links, de-duplicated in paste order', () => {
    expect(
      parseSources('https://civitai.com/images/12?x=1 12, 7\nhttps://img.example.org/a,b.png', 10)
    ).toEqual([
      { kind: 'civitai', imageId: 12 },
      { kind: 'civitai', imageId: 7 },
      { kind: 'url', url: 'https://img.example.org/a,b.png' },
    ]);
  });

  it.each([
    'http://img.example.org/a.png',
    'https://civitai.com/models/4',
    'https://image.civitai.com/x.png',
    'https://civitai.blue/x.png',
    'https://a.civit.ai/x.png',
    'https://civitaic.com/x.png',
  ])('refuses %s', (raw) =>
    expect(parseSources(raw, 10)).toEqual(
      expect.stringContaining('Not an image link or an image id')
    )
  );
});

describe('getDisagreements', () => {
  const row = (subjectId: string) => ({
    subjectId,
    question: 'v3.uploads.rating',
    surface: 'uploads',
    v1Value: 'pg',
    value: 'r',
    confidence: 0.9,
    createdAt: '2026-12-03 10:00:00.000',
  });
  const filters = { days: 14, ref: `rating@${SHA}`, surface: '', page: 1 };

  // 🔴 The minor head's readings are withheld in the run view, so browse must not show them either.
  it('browses only configured heads, never one in the minor role or with no role', async () => {
    const MINOR = { ...RATING, name: 'age', role: 'minor', flag: { classes: ['a'] } };
    const { role: _role, ...UNROLED } = { ...RATING, name: 'style' };
    process.env.V3_LAB_HEADS_JSON = JSON.stringify([RATING, MINOR, UNROLED]);
    h.producerRefs = [
      { ref: `age@${SHA}`, surfaces: ['uploads'] },
      { ref: `style@${SHA}`, surfaces: ['uploads'] },
      { ref: 'other@000000000000', surfaces: ['uploads'] },
      // Decision (Mod Lead, M1): only the configured sha of a head is browsable, never an older one.
      { ref: 'rating@000000000000/uploads', surfaces: ['uploads'] },
      { ref: `rating@${SHA}`, surfaces: ['uploads'] },
    ] as never;
    expect(await getBrowseOptions({ days: 14, ref: '', surface: '' })).toMatchObject({
      refs: [`rating@${SHA}`],
      hiddenOnly: false,
    });
    h.listRows = [row('1')];
    // Predictions that exist but may not be shown must not read as no predictions at all.
    const hidden = h.producerRefs;
    h.producerRefs = hidden.slice(0, 2);
    expect(await getBrowseOptions({ days: 14, ref: '', surface: '' })).toMatchObject({
      refs: [],
      hiddenOnly: true,
    });
    h.producerRefs = hidden;
    for (const ref of [
      `age@${SHA}`,
      `style@${SHA}`,
      'other@000000000000',
      'rating@000000000000/uploads',
    ]) {
      expect((await getDisagreements(USER, { ...filters, ref })).rows).toEqual([]);
      expect(await getDaily({ ...filters, ref })).toEqual([]);
      expect(await getAgreement({ ...filters, ref })).toEqual([]);
    }
    expect((await getDisagreements(USER, filters)).rows.map((r) => r.imageId)).toEqual([1]);
  });

  // 🔴 A hold can land after a row is written and before the sweep deletes it: the list must not
  // show that image, whatever ClickHouse still holds.
  it('leaves out every image the CSAM refusal names', async () => {
    h.listRows = [row('1'), row(String(HELD)), row('2')];
    const { rows } = await getDisagreements(USER, filters);
    expect(rows.map((r) => r.imageId)).toEqual([1, 2]);
  });

  // A page holds 50 allowed rows whenever 50 exist, so its size and `more` say nothing about how
  // many were left out.
  it('reads ahead to fill the page with allowed rows', async () => {
    const allowed = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...row('1'), question: `v3.s${i}.rating` }));
    const held = Array.from({ length: 10 }, (_, i) => ({
      ...row(String(HELD)),
      question: `v3.h${i}.rating`,
    }));
    h.listRows = [...held, ...allowed(50)];
    expect(await getDisagreements(USER, filters)).toMatchObject({
      rows: { length: 50 },
      more: false,
    });

    h.listRows = [...held, ...allowed(250)];
    expect(await getDisagreements(USER, filters)).toMatchObject({
      rows: { length: 50 },
      more: true,
    });
    const last = await getDisagreements(USER, { ...filters, page: 5 });
    expect(last).toMatchObject({ rows: { length: 50 }, more: false });
  });

  it('shows a row once when a write between two reads shifts it into the next chunk', async () => {
    const rows = Array.from({ length: 260 }, (_, i) => ({
      ...row('1'),
      question: `v3.s${i}.rating`,
    }));
    // Chunk two starts one row early, as if a new row had landed at the top.
    h.listRows = [...rows.slice(0, 200), rows[199], ...rows.slice(200)];
    const page5 = await getDisagreements(USER, { ...filters, page: 5 });
    const page4 = await getDisagreements(USER, { ...filters, page: 4 });
    const keys = [...page4.rows, ...page5.rows].map((r) => r.question);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toHaveLength(100);
  });

  it('says the list is capped, rather than ended, once reading stops at its limit', async () => {
    h.listRows = Array.from({ length: 6000 }, (_, i) => ({
      ...row(i < 25 ? String(HELD) : '1'),
      question: `v3.s${i}.rating`,
    }));
    // 5000 read, 4975 shown: page 100 holds the last 25 read, and older rows exist unread.
    expect(await getDisagreements(USER, { ...filters, page: 99 })).toMatchObject({
      rows: { length: 50 },
      more: true,
      capped: false,
    });
    expect(await getDisagreements(USER, { ...filters, page: 100 })).toMatchObject({
      rows: { length: 25 },
      more: false,
      capped: true,
    });
  });

  // Without the gate every row is filtered out; an empty list would read as a clean window.
  it('leaves out a subject id past int4 instead of failing the page', async () => {
    h.listRows = [row('9999999999'), row('1')];
    expect((await getDisagreements(USER, filters)).rows.map((r) => r.imageId)).toEqual([1]);
  });

  it('does not call exactly 5000 rows capped', async () => {
    h.listRows = Array.from({ length: 5000 }, (_, i) => ({
      ...row('1'),
      question: `v3.s${i}.rating`,
    }));
    expect(await getDisagreements(USER, { ...filters, page: 100 })).toMatchObject({
      rows: { length: 50 },
      more: false,
      capped: false,
    });
  });
});

// Decision (civitai/civitai#11520): browsing is gated on the run grant, not the page path alone.
describe('browse access', () => {
  const event = (grants: Record<string, true>, search = '') =>
    ({
      locals: { user: { id: MODERATOR, roles: [] }, grants },
      url: new URL(`http://x/images/v3-lab/list?ref=rating@${SHA}${search}`),
    } as never);
  const status = async (p: Promise<unknown>) =>
    p.then(
      (r) => (r as Response).status,
      (e: { status?: number }) => e.status
    );

  it('refuses the list without the run grant, and reads nothing', async () => {
    expect(await status(labList.GET(event({})) as Promise<unknown>)).toBe(403);
    expect(h.queries).toEqual([]);
    expect(await status(labList.GET(event({ 'image.v3Lab.run': true })) as Promise<unknown>)).toBe(
      200
    );
  });

  it('loads no panel without the run grant', async () => {
    const data = (await labPage.load(event({}))) as Record<string, unknown>;
    expect(data).toMatchObject({ canBrowse: false, options: null, daily: null, agreement: null });
    expect(h.queries.filter((q) => q.includes('groupUniqArray'))).toEqual([]);
    const granted = (await labPage.load(event({ 'image.v3Lab.run': true }))) as Record<
      string,
      unknown
    >;
    expect(granted).toMatchObject({ canBrowse: true });
    expect(h.queries.filter((q) => q.includes('groupUniqArray'))).toHaveLength(1);
  });
});
