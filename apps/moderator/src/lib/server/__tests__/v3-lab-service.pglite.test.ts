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
 * `label_store.v3_allowed` (the real one is F's), and `v3_lab_run` from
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
  nextSubmit: [] as ('THROW' | 'NO_ID' | 'REJECT')[],
  configured: true,
  onSubmit: null as null | (() => Promise<void>),
  producerRefs: [] as { question: string; latestRef: string }[],
  /** Rows the fake ClickHouse returns for the disagreement list. */
  listRows: [] as Record<string, unknown>[],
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
vi.mock('../orchestrator', () => ({
  getOrchestratorClient: () => ({}),
  isOrchestratorConfigured: () => h.configured,
  isGoneStatus: (status: number) => status === 404 || status === 410,
}));
vi.mock('../clickhouse', () => ({
  getClickhouse: () => ({
    query: async ({ query }: { query: string }) => ({
      json: async () =>
        query.includes('ORDER BY createdAt DESC, subjectId') ? h.listRows : h.producerRefs,
    }),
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

const HERE = dirname(fileURLToPath(import.meta.url));
const LAB_DDL = executableSchemaSql(
  readFileSync(join(HERE, '../../../../v3-lab/schema.sql'), 'utf8')
);

const ALLOW_FN = `CREATE OR REPLACE FUNCTION label_store.v3_allowed(p_image_id integer) RETURNS boolean
  LANGUAGE sql STABLE AS $$ SELECT p_image_id <> ${MINOR} AND EXISTS (SELECT 1 FROM "Image" WHERE id = p_image_id) $$;`;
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
  h.nextSubmit = [];
  h.onSubmit = null;
  h.configured = true;
  h.producerRefs = [{ question: 'v3.uploads.rating', latestRef: `rating@${SHA}` }];
});

const sentUrls = () =>
  h.submits.map((s) => (s.body.steps as { input: { imageUrl: string } }[])[0].input.imageUrl);

describe('runLab', () => {
  // 🔴 A Lab submit without `ephemeral: true` puts the embedding of a held item in the orchestrator's
  // 31-day telemetry store. This is the test the Lead's condition asks for: it reads what was SENT.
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

  it('submits nothing when every id is refused', async () => {
    expect(await runLab(MODERATOR, [MINOR])).toEqual({
      ok: false,
      reason: 'nothing-eligible',
      refused: [MINOR],
    });
    expect(h.submits).toHaveLength(0);
  });

  // Decision (the project lead's): every requested id is audited and counts toward the limits,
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
    await mainPg.exec('DROP FUNCTION label_store.v3_allowed(integer)');
    expect(await runLab(MODERATOR, [1, 2])).toMatchObject({
      ok: false,
      reason: 'nothing-eligible',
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
  });

  it('does not trip on a submit the orchestrator refused, but stops the batch', async () => {
    h.nextSubmit = ['REJECT'];
    expect(await runLab(MODERATOR, [1, 2])).toMatchObject({ ok: true, stopped: true });
    expect(h.submits).toHaveLength(1);
    expect(await runLab(MODERATOR, [2])).toMatchObject({ ok: true, stopped: false });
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

  it('trips on a submit with no id back, stops the batch, and refuses the next run', async () => {
    h.nextSubmit = ['NO_ID'];
    const first = await runLab(MODERATOR, [1, 2]);
    expect(first).toMatchObject({ ok: true, stopped: true });
    expect(h.submits).toHaveLength(1);
    expect(await runLab(MODERATOR, [2])).toMatchObject({ ok: false, reason: 'breaker' });
    expect(h.submits).toHaveLength(1);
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

  it('shows nothing while the allow-list routine does not exist', async () => {
    await mainPg.exec('DROP FUNCTION label_store.v3_allowed(integer)');
    h.listRows = [row('1')];
    expect((await getDisagreements(filters)).rows).toEqual([]);
  });
});
