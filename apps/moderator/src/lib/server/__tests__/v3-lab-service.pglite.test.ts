import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { parseRatingHead, ratingHeadSha } from '@civitai/shared/rating-head';
import { Kysely } from 'kysely';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { executableSchemaSql, pgliteDialect } from './abuse-detection-pglite.harness';

/**
 * The Lab's submit path against real tables: a cut-down "Image", a stand-in
 * `label_store.v3_allowed` (the real one ships in its own migration), and `v3_lab_run` from
 * `apps/moderator/v3-lab/schema.sql`. The orchestrator and ClickHouse are fakes.
 */

const MODERATOR = 990100021;
const MINOR = 3; // the stand-in allow-list refuses this id, as the real one refuses a minor-flagged image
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
const HEAD_JSON = JSON.stringify({ classes: ['a', 'b'], dimensions: D, W });
const SHA = ratingHeadSha(parseRatingHead(JSON.parse(HEAD_JSON)));

const { runLab } = await import('../v3-lab/service');
const { getDisagreements } = await import('../v3-lab/browse');
const labPage = await import('../../../routes/images/v3-lab/+page.server');
const labList = await import('../../../routes/images/v3-lab/list/+server');

const HERE = dirname(fileURLToPath(import.meta.url));
const LAB_DDL = executableSchemaSql(
  readFileSync(join(HERE, '../../../../v3-lab/schema.sql'), 'utf8')
);

// The stand-in `v3_route` reads a stand-in `v3_allowed`, which tests replace to place a hold.
const ALLOW_FN = `CREATE OR REPLACE FUNCTION label_store.v3_allowed(p_image_id integer) RETURNS boolean
  LANGUAGE sql STABLE AS $$ SELECT p_image_id <> ${MINOR} AND EXISTS (SELECT 1 FROM "Image" WHERE id = p_image_id) $$;
CREATE OR REPLACE FUNCTION label_store.v3_route(p_type text, p_id text) RETURNS text
  LANGUAGE sql STABLE AS $$ SELECT CASE WHEN label_store.v3_allowed(p_id::integer) THEN 'general' ELSE 'restricted' END $$;`;
const MAIN_DDL = `
CREATE TABLE "Image" (
  id INTEGER PRIMARY KEY, url TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'image',
  "nsfwLevel" INTEGER NOT NULL DEFAULT 1, "nsfwLevelLocked" BOOLEAN NOT NULL DEFAULT false, "nsfwAxes" INTEGER
);
CREATE TABLE "KnightsQueueItem" (
  id SERIAL PRIMARY KEY, "imageId" INTEGER NOT NULL, "questionKey" TEXT NOT NULL,
  "resolvedValue" TEXT, "resolvedAt" TIMESTAMP
);
CREATE SCHEMA label_store;
${ALLOW_FN}`;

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
  process.env.CURATION_HEAD_JSON = HEAD_JSON;
  await mainPg.exec(`TRUNCATE "Image", "KnightsQueueItem"; ${ALLOW_FN}`);
  await mainPg.exec(
    `INSERT INTO "Image" (id, url) VALUES (1, 'key-1.png'), (2, 'key-2.png'), (3, 'key-3.png')`
  );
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
    const result = await runLab(MODERATOR, [1, 2]);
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
    const result = await runLab(MODERATOR, [1]);
    if (!result.ok) throw new Error(result.reason);
    expect(result.headSha).toBe(SHA);
    const [score] = result.scores;
    if (score.state !== 'scored') throw new Error(score.state);
    expect(score.probs.a).toBeCloseTo(Math.exp(4) / (Math.exp(4) + 1), 6);
    expect(score.context).toEqual({ v1NsfwLevel: 4, modLocked: true, v2: null, knights: 'R' });
  });

  it('refuses an id the allow-list does not pass, and never sends it', async () => {
    const result = await runLab(MODERATOR, [1, MINOR]);
    expect(result).toMatchObject({ ok: true, refused: [MINOR] });
    expect(sentUrls()).toEqual([expect.stringContaining('/key-1.png/')]);
  });

  // 🔴 Only 'general' passes: a routing class added later must refuse until the Lab is taught it.
  it('refuses a route other than general, and never sends it', async () => {
    await mainPg.exec(`CREATE OR REPLACE FUNCTION label_store.v3_route(p_type text, p_id text) RETURNS text
      LANGUAGE sql STABLE AS $$ SELECT CASE WHEN p_id = '2' THEN 'review' ELSE 'general' END $$;`);
    expect(await runLab(MODERATOR, [1, 2])).toMatchObject({ ok: true, refused: [2] });
    expect(sentUrls()).toEqual([expect.stringContaining('/key-1.png/')]);
  });

  it('submits nothing when every id is refused', async () => {
    expect(await runLab(MODERATOR, [MINOR])).toMatchObject({
      ok: true,
      scores: [],
      refused: [MINOR],
    });
    expect(h.submits).toHaveLength(0);
  });

  // A hold that lands during the run must answer exactly like one already in place: any other
  // banner or status would say when it landed.
  it('answers a hold placed before the run and one placed during it the same way', async () => {
    const before = await runLab(MODERATOR, [MINOR]);
    h.onSubmit = async () => {
      await mainPg.exec(`CREATE OR REPLACE FUNCTION label_store.v3_allowed(p_image_id integer)
        RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT p_image_id NOT IN (1, ${MINOR}) $$;`);
    };
    const during = await runLab(MODERATOR, [1]);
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
      const sent = await runLab(MODERATOR, [1, 2]);
      await mainPg.exec(`CREATE OR REPLACE FUNCTION label_store.v3_allowed(p_image_id integer)
        RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT p_image_id NOT IN (1, ${MINOR}) $$;`);
      const held = await runLab(MODERATOR, [1, 2]);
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
    await runLab(MODERATOR, [MINOR]);
    const { rows } = await labPg.query<{ status: string; image_id: number }>(
      'SELECT status, image_id FROM v3_lab_run'
    );
    expect(rows).toEqual([{ status: 'refused', image_id: MINOR }]);

    await labPg.exec(`INSERT INTO v3_lab_run (moderator_id, image_id, head_sha, status)
      SELECT ${MODERATOR}, 1, 'x', 'refused' FROM generate_series(1, 99)`);
    expect(await runLab(MODERATOR, [MINOR])).toEqual({
      ok: false,
      reason: 'moderator-hourly',
      refused: [],
    });
  });

  it('refuses everything, with no submit, while the allow-list routine does not exist', async () => {
    await mainPg.exec('DROP FUNCTION label_store.v3_route(text, text)');
    expect(await runLab(MODERATOR, [1, 2])).toMatchObject({
      ok: true,
      scores: [],
      refused: [1, 2],
    });
    expect(h.submits).toHaveLength(0);
  });

  it('drops a score whose image was held while the batch ran', async () => {
    h.onSubmit = async () => {
      await mainPg.exec(`CREATE OR REPLACE FUNCTION label_store.v3_allowed(p_image_id integer)
        RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT p_image_id NOT IN (1, ${MINOR}) $$;`);
    };
    const result = await runLab(MODERATOR, [1]);
    expect(result).toMatchObject({ ok: true, scores: [], refused: [1] });
  });

  // 🔴 The allow-list is read again right before each submit, not once per batch: a hold that lands
  // while image 1 embeds must keep image 2's bytes from being sent at all.
  it('never sends an image held while an earlier one in the batch was embedding', async () => {
    h.onSubmit = async () => {
      await mainPg.exec(`CREATE OR REPLACE FUNCTION label_store.v3_allowed(p_image_id integer)
        RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT p_image_id NOT IN (2, ${MINOR}) $$;`);
    };
    const result = await runLab(MODERATOR, [1, 2]);
    expect(sentUrls()).toEqual([expect.stringContaining('/key-1.png/')]);
    expect(result).toMatchObject({ ok: true, refused: [2] });
    // Its audit row says it never left: refused, not a failed submit.
    expect(await auditStatus()).toEqual({ 1: expect.stringMatching(/^submitted:/), 2: 'refused:' });
  });

  it('refuses an image held after the batch stopped, rather than calling it not submitted', async () => {
    h.nextSubmit = ['NO_ID'];
    h.onSubmit = async () => {
      await mainPg.exec(`CREATE OR REPLACE FUNCTION label_store.v3_allowed(p_image_id integer)
        RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT p_image_id NOT IN (2, ${MINOR}) $$;`);
    };
    const result = await runLab(MODERATOR, [1, 2]);
    // `stopped` would say 2 passed the gate before its hold: no shown row was left unsent.
    expect(result).toMatchObject({ ok: true, stopped: false, refused: [2] });
    expect(result.ok && result.scores.map((s) => s.imageId)).toEqual([1]);
  });

  it('does not report a rejection whose image is refused at display', async () => {
    h.nextSubmit = ['REJECT'];
    h.onSubmit = async () => {
      await mainPg.exec(`CREATE OR REPLACE FUNCTION label_store.v3_allowed(p_image_id integer)
        RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT p_image_id NOT IN (1, ${MINOR}) $$;`);
    };
    const during = await runLab(MODERATOR, [1]);
    expect(during).toMatchObject({
      ok: true,
      scores: [],
      refused: [1],
      rejected: false,
      stopped: false,
    });
  });

  it('settles a run whose pre-submit check failed as not sent, so it never trips the breaker', async () => {
    // The gate's second call, the per-run check, errors; the first and the final one answer.
    await mainPg.exec(`CREATE SEQUENCE IF NOT EXISTS gate_calls; SELECT setval('gate_calls', 1, false);
      CREATE OR REPLACE FUNCTION label_store.v3_route(p_type text, p_id text) RETURNS text
      LANGUAGE sql VOLATILE AS $$ SELECT CASE WHEN nextval('gate_calls') = 2
        THEN (p_id || 'x')::int::text ELSE 'general' END $$;`);
    const result = await runLab(MODERATOR, [1]);
    expect(h.submits).toHaveLength(0);
    expect(result).toMatchObject({ ok: true, scores: [{ imageId: 1, state: 'skipped' }] });
    expect(await auditStatus()).toEqual({ 1: 'submit-failed:not-sent' });
  });

  // The refused list keeps paste order: one that a hold caught mid-batch, listed after the rest,
  // would show when the hold landed.
  it('lists refused ids in paste order, whenever each was refused', async () => {
    h.onSubmit = async () => {
      await mainPg.exec(`CREATE OR REPLACE FUNCTION label_store.v3_allowed(p_image_id integer)
        RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT p_image_id NOT IN (2, ${MINOR}) $$;`);
    };
    expect(await runLab(MODERATOR, [1, 2, MINOR])).toMatchObject({ refused: [2, MINOR] });
  });

  it('keeps the scores when the context read fails after the submits', async () => {
    await mainPg.exec('ALTER TABLE "KnightsQueueItem" RENAME TO kqi_away');
    try {
      expect(await runLab(MODERATOR, [1])).toMatchObject({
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
    expect(await runLab(MODERATOR, [1, 2])).toMatchObject({
      ok: true,
      stopped: true,
      rejected: true,
    });
    expect(h.submits).toHaveLength(1);
    expect(await auditStatus()).toEqual({
      1: 'submit-failed:rejected:400',
      2: 'submit-failed:not-sent',
    });
    expect(await runLab(MODERATOR, [2])).toMatchObject({
      ok: true,
      stopped: false,
      rejected: false,
    });
  });

  it('reads one head across producers whose sourceRef names its surface', async () => {
    h.producerRefs = [
      { question: 'v3.uploads.rating', latestRef: `rating@${SHA}/uploads` },
      { question: 'v3.held.rating', latestRef: `rating@${SHA}/held` },
    ];
    expect(await runLab(MODERATOR, [1])).toMatchObject({ ok: true });
    expect(h.submits).toHaveLength(1);
  });

  it.each([
    [
      'head-drift',
      () =>
        (h.producerRefs = [{ question: 'v3.uploads.rating', latestRef: 'rating@000000000000' }]),
    ],
    ['no-producer', () => (h.producerRefs = [])],
    [
      'producers-split',
      () => h.producerRefs.push({ question: 'v3.held.rating', latestRef: 'rating@000000000000' }),
    ],
    ['head-not-configured', () => delete process.env.CURATION_HEAD_JSON],
    ['disabled', () => delete process.env.V3_LAB_ENABLED],
    ['orchestrator-not-configured', () => (h.configured = false)],
  ])('refuses with no submit: %s', async (reason, arrange) => {
    arrange();
    expect(await runLab(MODERATOR, [1])).toMatchObject({ ok: false, reason });
    expect(h.submits).toHaveLength(0);
  });

  it.each(['NO_ID', 'THROW', 'REQUEST_TIMEOUT'] as const)(
    'trips on a submit with no id back (%s), stops the batch, and refuses the next run',
    async (answer) => {
      h.nextSubmit = [answer];
      const first = await runLab(MODERATOR, [1, 2]);
      expect(first).toMatchObject({ ok: true, stopped: true });
      expect(h.submits).toHaveLength(1);
      expect(await runLab(MODERATOR, [2])).toMatchObject({ ok: false, reason: 'breaker' });
      expect(h.submits).toHaveLength(1);
    }
  );

  // A `pending` row past any submit's lifetime is one whose process died mid-submit: it may have spent.
  it('trips on a pending row abandoned by a dead process, with no submit', async () => {
    await labPg.exec(`INSERT INTO v3_lab_run (moderator_id, image_id, head_sha, created_at)
      VALUES (${MODERATOR}, 1, 'x', now() - interval '11 minutes')`);
    expect(await runLab(MODERATOR, [1])).toMatchObject({ ok: false, reason: 'breaker' });
    expect(h.submits).toHaveLength(0);
  });

  it('refuses a request that would pass the global daily limit, with no submit', async () => {
    await labPg.exec(`INSERT INTO v3_lab_run (moderator_id, image_id, head_sha, status)
      SELECT 1, 1, 'x', 'refused' FROM generate_series(1, 499)`);
    expect(await runLab(MODERATOR, [1, 2])).toEqual({
      ok: false,
      reason: 'global-daily',
      refused: [],
    });
    expect(h.submits).toHaveLength(0);
  });

  // Ephemeral: a workflow that finishes between the submit and the poll is gone, and reads as failed.
  it('reads a workflow gone before its poll as failed, without tripping', async () => {
    h.nextSubmit = ['UNFINISHED'];
    expect(await runLab(MODERATOR, [1])).toMatchObject({
      ok: true,
      scores: [{ imageId: 1, state: 'failed' }],
    });
    expect(await auditStatus()).toEqual({ 1: 'submitted:gone' });
    expect(await runLab(MODERATOR, [2])).toMatchObject({ ok: true });
  });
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

  // 🔴 A hold can land after a row is written and before the sweep deletes it: the list must not
  // show that image, whatever ClickHouse still holds.
  it('leaves out every image the allow-list no longer passes', async () => {
    h.listRows = [row('1'), row(String(MINOR)), row('2')];
    const { rows } = await getDisagreements(filters);
    expect(rows.map((r) => r.imageId)).toEqual([1, 2]);
  });

  // A page holds 50 allowed rows whenever 50 exist, so its size and `more` say nothing about how
  // many were left out.
  it('reads ahead to fill the page with allowed rows', async () => {
    const allowed = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...row('1'), question: `v3.s${i}.rating` }));
    const held = Array.from({ length: 10 }, (_, i) => ({
      ...row(String(MINOR)),
      question: `v3.h${i}.rating`,
    }));
    h.listRows = [...held, ...allowed(50)];
    expect(await getDisagreements(filters)).toMatchObject({ rows: { length: 50 }, more: false });

    h.listRows = [...held, ...allowed(250)];
    expect(await getDisagreements(filters)).toMatchObject({ rows: { length: 50 }, more: true });
    const last = await getDisagreements({ ...filters, page: 5 });
    expect(last).toMatchObject({ rows: { length: 50 }, more: false });
  });

  it('shows a row once when a write between two reads shifts it into the next chunk', async () => {
    const rows = Array.from({ length: 260 }, (_, i) => ({
      ...row('1'),
      question: `v3.s${i}.rating`,
    }));
    // Chunk two starts one row early, as if a new row had landed at the top.
    h.listRows = [...rows.slice(0, 200), rows[199], ...rows.slice(200)];
    const page5 = await getDisagreements({ ...filters, page: 5 });
    const page4 = await getDisagreements({ ...filters, page: 4 });
    const keys = [...page4.rows, ...page5.rows].map((r) => r.question);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toHaveLength(100);
  });

  it('says the list is capped, rather than ended, once reading stops at its limit', async () => {
    h.listRows = Array.from({ length: 6000 }, (_, i) => ({
      ...row(i < 25 ? String(MINOR) : '1'),
      question: `v3.s${i}.rating`,
    }));
    // 5000 read, 4975 shown: page 100 holds the last 25 read, and older rows exist unread.
    expect(await getDisagreements({ ...filters, page: 99 })).toMatchObject({
      rows: { length: 50 },
      more: true,
      capped: false,
    });
    expect(await getDisagreements({ ...filters, page: 100 })).toMatchObject({
      rows: { length: 25 },
      more: false,
      capped: true,
    });
  });

  // Without the gate every row is filtered out; an empty list would read as a clean window.
  it('fails, rather than shows an empty list, while the gate routine does not exist', async () => {
    await mainPg.exec('DROP FUNCTION label_store.v3_route(text, text)');
    h.listRows = [row('1')];
    await expect(getDisagreements(filters)).rejects.toThrow('v3_route');
  });

  it('leaves out a subject id past int4 instead of failing the page', async () => {
    h.listRows = [row('9999999999'), row('1')];
    expect((await getDisagreements(filters)).rows.map((r) => r.imageId)).toEqual([1]);
  });

  it('does not call exactly 5000 rows capped', async () => {
    h.listRows = Array.from({ length: 5000 }, (_, i) => ({
      ...row('1'),
      question: `v3.s${i}.rating`,
    }));
    expect(await getDisagreements({ ...filters, page: 100 })).toMatchObject({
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
