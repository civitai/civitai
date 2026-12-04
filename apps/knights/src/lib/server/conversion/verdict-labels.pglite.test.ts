import type { PGlite } from '@electric-sql/pglite';
import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DB } from '@civitai/db-schema/kysely';
import { KNIGHTS_APP_ROLE } from '../../../test/knights-app-grants';
import { bootLabelStore, createQueueDb } from '../../../test/pglite-kysely';
import { seedImage } from '../../../test/seed';
import { ensureVotePartitions } from '../queue/queue.service';
import { runLabelPass } from './label-pass';
import {
  formatBatchFile,
  parseBatchFile,
  runVerdictBatch,
  type StampedItem,
} from './verdict-batch';
import { undoVerdictBatchSql } from './verdict-batch-undo';
import { VERDICT_RULE, verdictLabelConfig } from './verdict-labels';

const NOW = new Date('2026-12-20T12:00:00Z');
const ON = { enabled: true } as const;

let pg: PGlite;
let db: Kysely<DB>;
const log = vi.fn();

/** `null` runs the pass as the tick did before verdict labels existed: no verdict config at all. */
const pass = (verdict: { enabled: boolean; cap?: number } | null = ON, batchSize?: number) =>
  runLabelPass(db, { now: NOW, log, verdict: verdict ?? undefined, batchSize });

type Label = {
  sourceRef: string;
  value: string;
  labellerKind: string;
  labellerRef: string;
  question: string;
};
const verdictLabels = async () =>
  (
    await pg.query<Label>(
      `SELECT "sourceRef","value","labellerKind","labellerRef","question" FROM label_store.label
       WHERE "question" = 'image.rating' ORDER BY id`
    )
  ).rows;
const consensus = async (imageId: number) =>
  (
    await pg.query<{ outcome: string | null; trainable: boolean; humanLabels: number }>(
      `SELECT c."outcome", c."trainable", c."humanLabels" FROM label_store.consensus c
       JOIN label_store.subject s ON s."id" = c."subjectId"
       WHERE s."subjectType" = 'image' AND s."subjectId" = $1 AND c."question" = 'image.rating'`,
      [String(imageId)]
    )
  ).rows[0];
const failures = async () =>
  Number(
    (
      await pg.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM label_store.record_failure WHERE "sourceRef" LIKE 'KnightsVerdict:%'`
      )
    ).rows[0].n
  );
/** Moves every recorded failure back past the retry age, as if the time had passed. */
const wait = () =>
  pg.exec(`UPDATE label_store.record_failure SET "createdAt" = "createdAt" - interval '1 hour'`);

let nextItem = 1;
/** A rating queue item for the image, settled on `value` and written back unless told otherwise. */
async function item(
  imageId: number,
  value: string | null,
  {
    status = 'Resolved',
    resolvedAt = '2026-12-10 11:00:00',
    hidden = false,
    reason = null,
    questionKey = 'knights.image.nsfwLevel',
    applied = true,
  }: {
    status?: string;
    resolvedAt?: string;
    hidden?: boolean;
    reason?: string | null;
    questionKey?: string;
    applied?: boolean;
  } = {}
): Promise<number> {
  const id = nextItem++;
  await pg.query(
    `INSERT INTO "KnightsQueueItem" ("id","questionKey","imageId","source","minRank","votesNeeded","status","isHiddenCheck",
       "resolvedValue","resolvedAt","reason","appliedAt","updatedAt")
     VALUES ($1,$2,$3,'test','Knight',5,$4,$5,$6,$7::timestamp,$8,CASE WHEN $9 THEN $7::timestamp END,now())`,
    [
      id,
      questionKey,
      imageId,
      status,
      hidden,
      value,
      value === null ? null : resolvedAt,
      reason,
      applied && value !== null,
    ]
  );
  return id;
}

beforeAll(async () => {
  ({ pg, db } = await createQueueDb());
  await bootLabelStore(pg);
  await ensureVotePartitions(db, { now: NOW, monthsAhead: 1 });
  for (const id of [101, 102, 103, 104, 105, 106, 107])
    await seedImage(pg, id, { userId: id + 1000 });
  await pg.exec(
    `INSERT INTO "KnightsQuestion" ("key","kind","prompt","options") VALUES ('knights.yesno.test','bool','?','[]'::jsonb)
     ON CONFLICT DO NOTHING`
  );
}, 120_000);
afterAll(async () => {
  await pg.close();
});
beforeEach(async () => {
  log.mockReset();
  await pg.exec(
    `TRUNCATE "KnightsVote", "KnightsQueueItem", "CsamReport" RESTART IDENTITY CASCADE;
     TRUNCATE label_store.subject, label_store.erased_subject, label_store.record_failure CASCADE;
     DELETE FROM label_store.rule WHERE "question" = 'image.rating';
     INSERT INTO label_store.rule ("question","questionVersion","minHuman","requireUnanimous")
       VALUES ('image.rating', 1, ${VERDICT_RULE.minHuman}, ${VERDICT_RULE.requireUnanimous});
     UPDATE "Image" SET "needsReview" = NULL, "blockedFor" = NULL, "postId" = "id";
     UPDATE "Post" SET "publishedAt" = '2020-01-01'`
  );
});

describe('verdict labels', () => {
  it('records one knight label per settled rating verdict, and its consensus is the verdict', async () => {
    const id = await item(101, '8');

    expect(await pass()).toMatchObject({ verdictLabelsWritten: 1, labelFailures: 0 });

    expect(await verdictLabels()).toEqual([
      {
        sourceRef: `KnightsVerdict:${id}:8`,
        value: '8',
        labellerKind: 'knight',
        labellerRef: 'knights:verdict',
        question: 'image.rating',
      },
    ]);
    expect(await consensus(101)).toEqual({ outcome: '8', trainable: true, humanLabels: 1 });
  });

  it('records nothing on a second pass', async () => {
    await item(101, '8');
    await item(102, '2');
    await pass();

    expect(await pass()).toMatchObject({ verdictLabelsWritten: 0, labelFailures: 0 });
    expect(await verdictLabels()).toHaveLength(2);
  });

  it('records nothing again when an item lost its mark but kept its label', async () => {
    await item(101, '8');
    await pass();
    await pg.exec(`UPDATE "KnightsQueueItem" SET "verdictLabelledValue" = NULL`);

    expect(await pass()).toMatchObject({ verdictLabelsWritten: 0, labelFailures: 0 });
    expect(await verdictLabels()).toHaveLength(1);
    expect(await failures()).toBe(0);
    expect(
      (await pg.query(`SELECT 1 FROM "KnightsQueueItem" WHERE "verdictLabelledValue" = '8'`)).rows
    ).toHaveLength(1);
  });

  it('lets a later verdict on the same image supersede the earlier one', async () => {
    await item(101, '4', { resolvedAt: '2026-12-10 11:00:00' });
    await pass();
    expect((await consensus(101)).outcome).toBe('4');

    await item(101, '16', { resolvedAt: '2026-12-12 09:00:00' });
    expect(await pass()).toMatchObject({ verdictLabelsWritten: 1 });

    expect((await verdictLabels()).map((l) => l.value)).toEqual(['4', '16']);
    expect(await consensus(101)).toMatchObject({ outcome: '16', trainable: true });
  });

  it('labels an item again, exactly once, when its settled value changes', async () => {
    const id = await item(101, '4');
    await pass();

    await pg.query(
      `UPDATE "KnightsQueueItem" SET "resolvedValue" = '8', "resolvedAt" = '2026-12-11 10:00:00' WHERE "id" = $1`,
      [id]
    );
    expect(await pass()).toMatchObject({ verdictLabelsWritten: 1 });
    expect(await pass()).toMatchObject({ verdictLabelsWritten: 0 });

    expect((await verdictLabels()).map((l) => l.sourceRef)).toEqual([
      `KnightsVerdict:${id}:4`,
      `KnightsVerdict:${id}:8`,
    ]);
    expect((await consensus(101)).outcome).toBe('8');
  });

  it('writes nothing, and creates no rule, while image.rating has no rule or another one', async () => {
    await item(101, '8');
    const rule = async () =>
      (await pg.query(`SELECT "minHuman" FROM label_store.rule WHERE "question" = 'image.rating'`))
        .rows;

    await pg.exec(`DELETE FROM label_store.rule WHERE "question" = 'image.rating'`);
    expect(await pass()).toMatchObject({ verdictLabelsWritten: 0, done: false });
    expect(await rule()).toEqual([]);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'knights-verdict-rule-not-ready' })
    );

    for (const [minHuman, unanimous] of [
      [2, false],
      [1, true],
    ] as const) {
      await pg.exec(`DELETE FROM label_store.rule WHERE "question" = 'image.rating';
        INSERT INTO label_store.rule VALUES ('image.rating', 1, ${minHuman}, ${unanimous})`);
      log.mockReset();
      expect(await pass()).toMatchObject({ verdictLabelsWritten: 0, done: false });
      expect(await rule()).toEqual([{ minHuman }]);
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'knights-verdict-rule-not-ready' })
      );
    }
    expect(await verdictLabels()).toEqual([]);
  });

  // The no-consensus exclusion: docs/features/label-store.md, Knights verdicts.
  it('labels no verdict the panel never agreed on, and marks it so the pass moves on', async () => {
    const rerated = await item(101, '8', { reason: 'no-consensus-rerate' });
    const agreed = await item(102, '2');

    expect(await pass()).toMatchObject({ verdictLabelsWritten: 1, verdictLabelsExcluded: 1 });
    expect((await verdictLabels()).map((l) => l.sourceRef)).toEqual([`KnightsVerdict:${agreed}:2`]);
    expect(
      (
        await pg.query(
          `SELECT 1 FROM "KnightsQueueItem" WHERE "id" = $1 AND "verdictLabelledValue" = '8'`,
          [rerated]
        )
      ).rows
    ).toHaveLength(1);
  });

  // Excluded verdicts must be marked: the pass starts at the oldest unmarked verdict every tick, so a full cap of unmarked
  // ones at the head would be taken again every tick and the backlog behind them never reached.
  it('reaches the verdicts behind a full cap of no-consensus ones', async () => {
    await pg.exec(
      `INSERT INTO "KnightsQueueItem" ("id","questionKey","imageId","source","minRank","votesNeeded","status","isHiddenCheck",
         "resolvedValue","resolvedAt","reason","appliedAt","updatedAt")
       SELECT 100000 + n, 'knights.image.nsfwLevel', 101, 'test', 'Knight', 5, 'Resolved', false, '8',
         timestamp '2026-12-01 00:00:00' + n * interval '1 second', 'no-consensus-rerate',
         timestamp '2026-12-01 00:00:00' + n * interval '1 second', now()
       FROM generate_series(1, 501) n`
    );
    const agreed = await item(102, '2', { resolvedAt: '2026-12-10 11:00:00' });

    const capped = { enabled: true, cap: 500 };
    expect(await pass(capped)).toMatchObject({
      verdictLabelsWritten: 0,
      verdictLabelsExcluded: 500,
      done: false,
    });
    expect(await pass(capped)).toMatchObject({
      verdictLabelsWritten: 1,
      verdictLabelsExcluded: 1,
      done: true,
    });
    expect((await verdictLabels()).map((l) => l.sourceRef)).toEqual([`KnightsVerdict:${agreed}:2`]);
  });

  describe('labels only an image the image gate calls servable, and does not try another again', () => {
    const cases: [string, () => Promise<unknown>][] = [
      [
        'needsReview csam',
        () => pg.exec(`UPDATE "Image" SET "needsReview" = 'csam' WHERE "id" = 101`),
      ],
      [
        'blockedFor CSAM',
        () => pg.exec(`UPDATE "Image" SET "blockedFor" = 'CSAM' WHERE "id" = 101`),
      ],
      [
        'its owner in a CSAM report',
        () => pg.exec(`INSERT INTO "CsamReport" ("userId") VALUES (1101)`),
      ],
      [
        'listed in a CSAM report',
        () =>
          pg.exec(
            `INSERT INTO "CsamReport" ("userId","images") VALUES (999, '[{"id": 101}]'::jsonb)`
          ),
      ],
      [
        'its owner named as a secondary user in a CSAM report',
        () =>
          pg.exec(
            `INSERT INTO "CsamReport" ("userId","details") VALUES (999, '{"secondaryUserId": 1101}'::jsonb)`
          ),
      ],
      [
        'its post not published',
        () => pg.exec(`UPDATE "Post" SET "publishedAt" = NULL WHERE "id" = 101`),
      ],
      [
        'not on a post, so the gate has no row for it',
        () => pg.exec(`UPDATE "Image" SET "postId" = NULL WHERE "id" = 101`),
      ],
    ];
    it.each(cases)('%s', async (_, exclude) => {
      await exclude();
      await item(101, '8');
      await item(102, '2');

      expect(await pass()).toMatchObject({ verdictLabelsWritten: 1, labelFailures: 0 });
      expect((await verdictLabels()).map((l) => l.value)).toEqual(['2']);
      expect(
        (await pg.query(`SELECT 1 FROM label_store.subject WHERE "subjectId" = '101'`)).rows
      ).toHaveLength(0);
      expect(await pass()).toMatchObject({ verdictLabelsWritten: 0, labelFailures: 0 });
    });
  });

  it('labels a settled verdict only once it is written back, and never one the write-back rerouted', async () => {
    const pendingId = await item(101, '8', { applied: false });
    await item(102, null, { status: 'Inquisitor', applied: false });
    await item(103, '4', { status: 'Closed', reason: 'moderator-ruled', applied: false });

    expect(await pass()).toMatchObject({ verdictLabelsWritten: 0, labelFailures: 0 });
    expect(await verdictLabels()).toEqual([]);

    await pg.query(`UPDATE "KnightsQueueItem" SET "appliedAt" = "resolvedAt" WHERE "id" = $1`, [
      pendingId,
    ]);
    expect(await pass()).toMatchObject({ verdictLabelsWritten: 1 });
    expect((await verdictLabels()).map((l) => l.sourceRef)).toEqual([
      `KnightsVerdict:${pendingId}:8`,
    ]);
  });

  it('walks the backlog in batches, counting the verdicts the gate keeps out', async () => {
    await item(101, '8', { resolvedAt: '2026-12-10 11:00:00' });
    await item(102, '2', { resolvedAt: '2026-12-10 12:00:00' });
    await item(103, '4', { resolvedAt: '2026-12-10 13:00:00' });
    await pg.exec(`UPDATE "Image" SET "needsReview" = 'csam' WHERE "id" = 102`);

    expect(await pass(ON, 1)).toMatchObject({
      verdictLabelsWritten: 2,
      verdictLabelsExcluded: 1,
      done: true,
    });
    expect((await verdictLabels()).map((l) => l.value)).toEqual(['8', '4']);
  });

  it('labels only settled rating verdicts the panel agreed on', async () => {
    await item(101, null, { status: 'Open' });
    await item(102, null, { status: 'Inquisitor' });
    await item(103, '8', { status: 'Closed', reason: 'moderator-ruled' });
    await item(104, '8', { hidden: true });
    await item(105, 'yes', { questionKey: 'knights.yesno.test' });
    await item(106, '2', { reason: 'no-consensus-rerate' });
    await item(107, '4');

    await pass();

    expect((await verdictLabels()).map((l) => l.value)).toEqual(['4']);
  });

  it('only marks an item whose image is gone', async () => {
    await item(999, '8');

    expect(await pass()).toMatchObject({ verdictLabelsWritten: 0, labelFailures: 0 });
    expect(await verdictLabels()).toEqual([]);
    expect(
      (await pg.query(`SELECT 1 FROM "KnightsQueueItem" WHERE "verdictLabelledValue" = '8'`)).rows
    ).toHaveLength(1);
  });

  it('retries a verdict the store refuses, and gives up after a few tries', async () => {
    await item(101, '8');
    await pg.exec(
      `INSERT INTO label_store.erased_subject ("subjectType","subjectId") VALUES ('image','101')`
    );

    for (let i = 0; i < 5; i++) {
      expect(await pass()).toMatchObject({ verdictLabelsWritten: 0, labelFailures: 1 });
      await wait();
    }
    expect(await pass()).toMatchObject({ verdictLabelsWritten: 0, labelFailures: 0 });
    expect(await failures()).toBe(5);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ name: 'knights-label-given-up' }));
  });

  it('writes no verdict label while the switch is off', async () => {
    await item(101, '8');

    expect(await pass(null)).toMatchObject({ verdictLabelsWritten: 0 });
    expect(await pass({ enabled: false })).toMatchObject({ verdictLabelsWritten: 0 });

    expect(await verdictLabels()).toEqual([]);
  });

  it('writes at most the cap in one pass, and the rest on later passes', async () => {
    await item(101, '8', { resolvedAt: '2026-12-10 11:00:00' });
    await item(102, '2', { resolvedAt: '2026-12-10 12:00:00' });
    await item(103, '4', { resolvedAt: '2026-12-10 13:00:00' });

    expect(await pass({ enabled: true, cap: 2 })).toMatchObject({ verdictLabelsWritten: 2 });
    expect((await verdictLabels()).map((l) => l.value)).toEqual(['8', '2']);
    expect(await pass({ enabled: true, cap: 2 })).toMatchObject({ verdictLabelsWritten: 1 });
  });

  it('writes nothing, and marks nothing, when the image gate cannot be read', async () => {
    await item(101, '8');
    await pg.exec(`REVOKE SELECT ON "KnightsImageGate" FROM ${KNIGHTS_APP_ROLE}`);
    try {
      const result = await pass();
      expect(result).toMatchObject({ verdictLabelsWritten: 0 });
      expect(result.labelFailures).toBeGreaterThan(0);
      expect(await verdictLabels()).toEqual([]);
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'knights-verdict-labels-failed' })
      );
      expect(
        (
          await pg.query(
            `SELECT 1 FROM "KnightsQueueItem" WHERE "verdictLabelledValue" IS NOT NULL`
          )
        ).rows
      ).toHaveLength(0);
    } finally {
      await pg.exec(`GRANT SELECT ON "KnightsImageGate" TO ${KNIGHTS_APP_ROLE}`);
    }
    expect(await pass()).toMatchObject({ verdictLabelsWritten: 1, labelFailures: 0 });
  });
});

describe('runVerdictBatch', () => {
  const stamped = async () =>
    (await pg.query(`SELECT 1 FROM "KnightsQueueItem" WHERE "verdictLabelledValue" IS NOT NULL`))
      .rows.length;
  const counts = (c: Partial<Record<string, number>>) => ({
    written: 0,
    excluded: 0,
    noImage: 0,
    labelled: 0,
    gaveUp: 0,
    failed: 0,
    ...c,
  });

  it('dry-runs exactly the batch an apply writes, and a re-run of that batch writes nothing', async () => {
    const first = await item(101, '8', { resolvedAt: '2026-12-10 10:00:00' });
    const second = await item(102, '2', { resolvedAt: '2026-12-10 11:00:00' });
    await item(103, '4', { resolvedAt: '2026-12-10 12:00:00' }); // past the limit
    await pg.exec(`UPDATE "Image" SET "needsReview" = 'poi' WHERE "id" = 101`);
    const expected = {
      scanned: 2,
      counts: counts({ written: 1, excluded: 1 }),
      // The first item is excluded: the control is the first one written.
      control: `KnightsVerdict:${second}:2`,
    };

    const onStamped = vi.fn();
    expect(await runVerdictBatch(db, { mode: 'dry-run', limit: 2, onStamped })).toEqual({
      mode: 'dry-run',
      ...expected,
    });
    expect(onStamped).not.toHaveBeenCalled();
    expect(await verdictLabels()).toEqual([]);
    expect(await stamped()).toBe(0);

    expect(await runVerdictBatch(db, { mode: 'apply', limit: 2, onStamped })).toEqual({
      mode: 'apply',
      ...expected,
    });
    expect(onStamped).toHaveBeenCalledWith([
      { itemId: first, outcome: 'excluded', ref: `KnightsVerdict:${first}:8`, labelId: null },
      {
        itemId: second,
        outcome: 'written',
        ref: `KnightsVerdict:${second}:2`,
        labelId: expect.any(String),
      },
    ]);
    expect((await verdictLabels()).map((l) => l.sourceRef)).toEqual([`KnightsVerdict:${second}:2`]);
    expect(await stamped()).toBe(2);

    // A pending verdict that sorts before the apply's items: the re-run must take only the apply's items.
    await item(104, '4', { resolvedAt: '2026-12-09 10:00:00' });
    expect(await runVerdictBatch(db, { mode: 'rerun-check', itemIds: [first, second] })).toEqual({
      mode: 'rerun-check',
      scanned: 2,
      counts: counts({ labelled: 1, excluded: 1 }),
      control: null,
    });
    expect(await verdictLabels()).toHaveLength(1);
    expect(await stamped()).toBe(2);
  });

  it('keeps nothing from an apply whose ids cannot be kept', async () => {
    await item(101, '8');
    const onStamped = () => {
      throw new Error('cannot write the ids file');
    };

    await expect(runVerdictBatch(db, { mode: 'apply', limit: 1, onStamped })).rejects.toThrow(
      'cannot write the ids file'
    );
    expect(await verdictLabels()).toEqual([]);
    expect(await stamped()).toBe(0);
  });

  it('keeps nothing from an apply whose batch file could not be read back', async () => {
    await item(101, "8'");

    await expect(runVerdictBatch(db, { mode: 'apply', limit: 1 })).rejects.toThrow(
      'not a batch file line'
    );
    expect(await verdictLabels()).toEqual([]);
    expect(await stamped()).toBe(0);
  });

  it('reports no control when the batch writes nothing', async () => {
    await item(101, '8');
    await pg.exec(`UPDATE "Image" SET "needsReview" = 'poi' WHERE "id" = 101`);

    expect(await runVerdictBatch(db, { mode: 'dry-run', limit: 5 })).toEqual({
      mode: 'dry-run',
      scanned: 1,
      counts: counts({ excluded: 1 }),
      control: null,
    });
  });

  it('refuses a re-run check on ids no apply stamped, or one that cannot re-run them all', async () => {
    const first = await item(101, '8', { resolvedAt: '2026-12-10 10:00:00' });
    const second = await item(102, '2', { resolvedAt: '2026-12-10 11:00:00' });
    await runVerdictBatch(db, { mode: 'apply', limit: 1 });

    await expect(
      runVerdictBatch(db, { mode: 'rerun-check', itemIds: [first, second] })
    ).rejects.toThrow('not every id is stamped');
    await expect(runVerdictBatch(db, { mode: 'rerun-check', itemIds: [] })).rejects.toThrow(
      'rerun-check needs the ids'
    );
    await expect(
      runVerdictBatch(db, {
        mode: 'rerun-check',
        itemIds: Array.from({ length: 501 }, (_, i) => i + 1),
      })
    ).rejects.toThrow('limit must be');

    // A refusal in the last few minutes keeps an item out of the batch, so it was not re-run.
    await pg.exec(`SELECT label_store.note_failure('KnightsVerdict:${first}:8', 'test')`);
    await expect(runVerdictBatch(db, { mode: 'rerun-check', itemIds: [first] })).rejects.toThrow(
      'did not take every id again'
    );
    expect(await stamped()).toBe(1);
  });

  it('fails a re-run check that would write, and keeps nothing it wrote', async () => {
    const first = await item(101, '8');
    await runVerdictBatch(db, { mode: 'apply', limit: 1 });
    // The label is gone but the mark stayed: a re-run writes it again.
    await pg.exec(`TRUNCATE label_store.subject CASCADE`);

    await expect(runVerdictBatch(db, { mode: 'rerun-check', itemIds: [first] })).rejects.toThrow(
      'a re-run wrote a label'
    );
    expect(await verdictLabels()).toEqual([]);
    expect(await stamped()).toBe(1);
  });

  it('counts every outcome, and leaves a refused item out of the batch file', async () => {
    const gone = await item(999, '8', { resolvedAt: '2026-12-10 10:00:00' });
    await item(101, '8', { resolvedAt: '2026-12-10 11:00:00' });
    await pg.exec(
      `INSERT INTO label_store.erased_subject ("subjectType","subjectId") VALUES ('image','101')`
    );
    const refused = await item(102, '2', { resolvedAt: '2026-12-10 12:00:00' });
    for (let i = 0; i < 5; i++)
      await pg.exec(`SELECT label_store.note_failure('KnightsVerdict:${refused}:2', 'test')`);
    await wait();
    const onStamped = vi.fn();

    expect(await runVerdictBatch(db, { mode: 'apply', limit: 5, onStamped })).toMatchObject({
      counts: counts({ noImage: 1, failed: 1, gaveUp: 1 }),
      control: null,
    });
    expect(onStamped).toHaveBeenCalledWith([
      { itemId: gone, outcome: 'noImage', ref: `KnightsVerdict:${gone}:8`, labelId: null },
      { itemId: refused, outcome: 'gaveUp', ref: `KnightsVerdict:${refused}:2`, labelId: null },
    ]);
    // The refused item stays unmarked, for a later batch to retry.
    expect(await stamped()).toBe(2);
  });

  it('refuses a limit outside 1 to the cap, before touching anything', async () => {
    await item(101, '8');
    // NaN is what a missing --limit becomes.
    for (const limit of [0, 501, Number.NaN])
      await expect(runVerdictBatch(db, { mode: 'apply', limit })).rejects.toThrow(
        'limit must be a whole number from 1 to 500'
      );
    expect(await runVerdictBatch(db, { mode: 'dry-run', limit: 500 })).toMatchObject({
      scanned: 1,
    });
  });

  it('refuses to run while image.rating has no rule', async () => {
    await item(101, '8');
    await pg.exec(`DELETE FROM label_store.rule WHERE "question" = 'image.rating'`);

    await expect(runVerdictBatch(db, { mode: 'apply', limit: 1 })).rejects.toThrow(
      'image.rating rule is missing'
    );
    expect(await stamped()).toBe(0);
  });
});

describe('undoVerdictBatchSql', () => {
  const stamped = async () =>
    (await pg.query(`SELECT 1 FROM "KnightsQueueItem" WHERE "verdictLabelledValue" IS NOT NULL`))
      .rows.length;
  const trainable = async (imageId: number) => (await consensus(imageId))?.trainable ?? null;
  const labelIds = async (refs: string[]) =>
    (
      await pg.query<{ id: number }>(
        `SELECT "id"::int FROM label_store.label WHERE "sourceRef" = ANY($1) ORDER BY "id"`,
        [refs]
      )
    ).rows.map((r) => r.id);
  const labelChangesFor = async (ids: number[]) =>
    (
      await pg.query<{ n: number }>(
        `SELECT count(c."refId")::int AS n FROM unnest($1::bigint[]) WITH ORDINALITY AS u(id, o)
         LEFT JOIN label_store.change c ON c."kind" = 'label' AND c."refId" = u.id
         GROUP BY u.o ORDER BY u.o`,
        [ids]
      )
    ).rows.map((r) => r.n);

  it('takes back the labels the batch wrote: consensus no longer trainable, marks reset', async () => {
    const knightOnly = await item(101, '8', { resolvedAt: '2026-12-10 10:00:00' });
    const shared = await item(102, '2', { resolvedAt: '2026-12-10 11:00:00' });
    const earlier = await item(103, '4', { resolvedAt: '2026-12-10 12:00:00' });
    await pg.query(
      `SELECT label_store.record_label(p_subject_type => 'image', p_subject_id => '102',
         p_content_hash => label_store.text_hash(i."url"), p_family => 'moderation', p_question => 'image.rating',
         p_value => '4', p_labeller_kind => 'moderator', p_source_ref => 'test:moderator:102',
         p_labelled_at => now(), p_labeller_ref => 'test-moderator')
       FROM "Image" i WHERE i."id" = 102`
    );
    // 103's label predates the batch: an earlier pass wrote it, and its mark was lost.
    await runVerdictBatch(db, { mode: 'apply', limit: 3 });
    await pg.exec(`UPDATE "KnightsQueueItem" SET "verdictLabelledValue" = NULL;
      DELETE FROM label_store.label
      WHERE "sourceRef" LIKE 'KnightsVerdict:%' AND "sourceRef" <> 'KnightsVerdict:${earlier}:4';
      SELECT label_store.refresh_consensus(c."subjectId", c."question", c."questionVersion")
      FROM label_store.consensus c;
      DELETE FROM label_store.consensus c
      WHERE NOT EXISTS (SELECT 1 FROM label_store.label l WHERE l."subjectId" = c."subjectId");`);
    const stampedItems: StampedItem[] = [];
    await runVerdictBatch(db, {
      mode: 'apply',
      limit: 5,
      onStamped: (s) => stampedItems.push(...s),
    });
    expect(stampedItems).toEqual([
      {
        itemId: knightOnly,
        outcome: 'written',
        ref: `KnightsVerdict:${knightOnly}:8`,
        labelId: expect.any(String),
      },
      {
        itemId: shared,
        outcome: 'written',
        ref: `KnightsVerdict:${shared}:2`,
        labelId: expect.any(String),
      },
      { itemId: earlier, outcome: 'labelled', ref: `KnightsVerdict:${earlier}:4`, labelId: null },
    ]);
    expect(await verdictLabels()).toHaveLength(4);
    expect(await trainable(101)).toBe(true);
    const undone = await labelIds([`KnightsVerdict:${knightOnly}:8`, `KnightsVerdict:${shared}:2`]);

    const report = await pg.exec(undoVerdictBatchSql(stampedItems));

    expect(report.at(-2)?.rows).toEqual([{ marksReset: 2, labelsDeleted: 2, consensusDeleted: 1 }]);
    expect((await verdictLabels()).map((l) => l.sourceRef).sort()).toEqual(
      [`KnightsVerdict:${earlier}:4`, 'test:moderator:102'].sort()
    );
    // One `label` change when each was written, one when it was taken back.
    expect(await labelChangesFor(undone)).toEqual(undone.map(() => 2));
    expect(await trainable(101)).toBe(null);
    // The moderator's label is all that is left on 102, and its consensus is computed from it alone.
    expect(await consensus(102)).toEqual({ outcome: '4', trainable: true, humanLabels: 1 });
    expect(await trainable(103)).toBe(true);
    expect(
      (
        await pg.query(
          `SELECT "id" FROM "KnightsQueueItem" WHERE "verdictLabelledValue" IS NOT NULL`
        )
      ).rows
    ).toEqual([{ id: earlier }]);

    const none = [{ marksReset: 0, labelsDeleted: 0, consensusDeleted: 0 }];
    // Run twice: nothing left to take back.
    expect((await pg.exec(undoVerdictBatchSql(stampedItems))).at(-2)?.rows).toEqual(none);

    // Undone means pending again: the next batch writes the same refs, as new labels.
    expect(await runVerdictBatch(db, { mode: 'apply', limit: 5 })).toMatchObject({
      counts: expect.objectContaining({ written: 2 }),
    });
    // The old file names the old label ids, so it leaves the new labels and their marks alone.
    expect((await pg.exec(undoVerdictBatchSql(stampedItems))).at(-2)?.rows).toEqual(none);
    expect(await verdictLabels()).toHaveLength(4);
    expect(await stamped()).toBe(3);
  });

  it('leaves a later verdict alone: deletes only the label the batch wrote', async () => {
    const id = await item(101, '8');
    const batch: StampedItem[] = [];
    await runVerdictBatch(db, { mode: 'apply', limit: 1, onStamped: (s) => batch.push(...s) });
    // Re-ruled after the batch: a later pass writes the new verdict and marks the item with it.
    await pg.query(`UPDATE "KnightsQueueItem" SET "resolvedValue" = '4' WHERE "id" = $1`, [id]);
    await pass();
    expect((await verdictLabels()).map((l) => l.sourceRef)).toEqual([
      `KnightsVerdict:${id}:8`,
      `KnightsVerdict:${id}:4`,
    ]);

    const report = await pg.exec(undoVerdictBatchSql(batch));

    expect(report.at(-2)?.rows).toEqual([{ marksReset: 0, labelsDeleted: 1, consensusDeleted: 0 }]);
    expect((await verdictLabels()).map((l) => l.sourceRef)).toEqual([`KnightsVerdict:${id}:4`]);
    expect(
      (
        await pg.query(`SELECT "verdictLabelledValue" FROM "KnightsQueueItem" WHERE "id" = $1`, [
          id,
        ])
      ).rows
    ).toEqual([{ verdictLabelledValue: '4' }]);
  });

  it('refuses a batch that wrote nothing, or a line it would not have written', () => {
    expect(() =>
      undoVerdictBatchSql([
        { itemId: 1, outcome: 'labelled', ref: 'KnightsVerdict:1:4', labelId: null },
      ])
    ).toThrow('the batch wrote no label');
    for (const item of [
      { itemId: 0, ref: 'KnightsVerdict:0:4', labelId: '7' },
      { itemId: 1, ref: 'KnightsVerdict:2:4', labelId: '7' },
      { itemId: 1, ref: "KnightsVerdict:1:4'); DROP TABLE x; --", labelId: '7' },
      { itemId: 1, ref: 'KnightsVerdict:1:4', labelId: '7); DROP TABLE x; --' },
      { itemId: 1, ref: 'KnightsVerdict:1:4', labelId: null },
    ])
      expect(() => undoVerdictBatchSql([{ ...item, outcome: 'written' }])).toThrow(
        'not an item the batch wrote'
      );
  });
});

describe('batch file', () => {
  it('reads back what it writes, and nothing else', () => {
    const items: StampedItem[] = [
      { itemId: 12, outcome: 'written', ref: 'KnightsVerdict:12:8', labelId: '9007199254740993' },
      { itemId: 13, outcome: 'excluded', ref: 'KnightsVerdict:13:2', labelId: null },
    ];
    expect(parseBatchFile(formatBatchFile(items))).toEqual(items);
    for (const line of [
      '12\twritten\tKnightsVerdict:13:8\t5',
      '12\tfailed\tKnightsVerdict:12:8\t5',
      '012\twritten\tKnightsVerdict:012:8\t5',
      '12\twritten\tKnightsVerdict:12:8\t5\r',
      ' 12\twritten\tKnightsVerdict:12:8\t5',
      "12\twritten\tKnightsVerdict:12:8'\t5",
      '12\twritten\tKnightsVerdict:12:8\t05',
      '12\twritten\tKnightsVerdict:12:8',
    ])
      expect(() => parseBatchFile(`${line}\n`)).toThrow('not a batch file line');
  });
});

describe('verdictLabelConfig', () => {
  it('is off unless switched on, and reads a whole positive cap', () => {
    expect(verdictLabelConfig({})).toEqual({ enabled: false });
    expect(verdictLabelConfig({ KNIGHTS_VERDICT_LABELS: 'off' })).toEqual({ enabled: false });
    expect(verdictLabelConfig({ KNIGHTS_VERDICT_LABELS: 'garbage' })).toEqual({ enabled: false });
    expect(verdictLabelConfig({ KNIGHTS_VERDICT_LABELS: ' On ' })).toEqual({
      enabled: true,
      cap: 500,
    });
    expect(
      verdictLabelConfig({ KNIGHTS_VERDICT_LABELS: 'true', KNIGHTS_VERDICT_LABEL_CAP: '40' })
    ).toEqual({ enabled: true, cap: 40 });
    expect(
      verdictLabelConfig({ KNIGHTS_VERDICT_LABELS: 'true', KNIGHTS_VERDICT_LABEL_CAP: '100000' })
    ).toEqual({ enabled: true, cap: 500 });
    // A cap that does not parse keeps the switch off rather than writing without a limit.
    expect(
      verdictLabelConfig({ KNIGHTS_VERDICT_LABELS: 'true', KNIGHTS_VERDICT_LABEL_CAP: 'lots' })
    ).toEqual({ enabled: false });
    expect(
      verdictLabelConfig({ KNIGHTS_VERDICT_LABELS: 'true', KNIGHTS_VERDICT_LABEL_CAP: '0' })
    ).toEqual({ enabled: false });
  });
});
