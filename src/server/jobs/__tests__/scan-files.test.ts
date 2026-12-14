import { PGlite } from '@electric-sql/pglite';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';

const { mockCreateModelFileScanRequest, mockModelFileScanSubmissionError, mockLimitConcurrency } =
  vi.hoisted(() => {
    // Test-local copy of the real error class so we can construct one in mock
    // rejections without importing the real orchestrator module (which would
    // pull in env validation). The shape only needs to match what scan-files.ts
    // branches on: `instanceof ModelFileScanSubmissionError && code`.
    class MockModelFileScanSubmissionError extends Error {
      constructor(
        message: string,
        public readonly code: 'not-found' | 'transient',
        public readonly status?: number,
        public readonly orchestratorMessages?: string[],
        public readonly retryAfter?: number
      ) {
        super(message);
        this.name = 'ModelFileScanSubmissionError';
      }
    }
    return {
      mockCreateModelFileScanRequest: vi.fn(),
      mockModelFileScanSubmissionError: MockModelFileScanSubmissionError,
      // Run all tasks sequentially so we can assert on their effects deterministically.
      mockLimitConcurrency: vi.fn(async (tasks: Array<() => Promise<unknown>>) => {
        for (const t of tasks) await t();
      }),
    };
  });

vi.mock('~/server/services/orchestrator/orchestrator.service', () => ({
  createModelFileScanRequest: mockCreateModelFileScanRequest,
  ModelFileScanSubmissionError: mockModelFileScanSubmissionError,
}));

// The batch selection runs as real SQL against PGlite; Prisma, which only shapes the picked rows,
// is mocked.
const holder = vi.hoisted(() => ({ pg: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => ({ kyselyWrite: pgliteKysely(() => holder.pg) }));

vi.mock('~/server/utils/concurrency-helpers', () => ({
  limitConcurrency: mockLimitConcurrency,
}));

import { scanFilesFallbackJob } from '~/server/jobs/scan-files';
import { dbMock } from '~/__tests__/mocks/db.mock';
const mockDbWrite = dbMock.dbWrite;

const ctx = {} as Parameters<typeof scanFilesFallbackJob.run>[0];

// Fixed clock so the backoff timestamp can be pinned as a LITERAL rather than
// recomputed with the same dayjs expression the implementation uses.
// Deliberately not on a round minute/second: the expected backoff instant must
// not coincide with `now`, with `now - 1 day`, or with any round value a
// hardcoding mutant might produce.
const FIXED_NOW = new Date('2026-03-05T12:07:13.000Z');

// FIXED_NOW - 1 day + 30 min. Written out literally, NOT derived from dayjs.
const EXPECTED_BACKOFF_AT = new Date('2026-03-04T12:37:13.000Z');

// Distinct from the 180s budget and from the 300s job lock, and strictly
// between them: a mutant that confuses the budget with `lockExpiration` fails
// to skip at this elapsed time, so it dies rather than surviving.
const PAST_BUDGET_MS = 240_000;

// createJob wraps the function so .run() returns { result, cancel }.
// Await `.result` to get the actual return value of the inner async fn.
async function runJob<T extends { run: (ctx: any) => { result: Promise<unknown> } }>(
  job: T
): Promise<unknown> {
  return await job.run(ctx).result;
}

/** Makes `rows` the run's batch: due in the database, and what the shaping query returns. */
async function pending<T extends { id: number }>(rows: T[]) {
  for (const { id } of rows)
    await holder.pg.query('INSERT INTO "ModelFile" (id) VALUES ($1)', [id]);
  mockDbWrite.modelFile.findMany.mockResolvedValue(rows);
}

beforeAll(async () => {
  holder.pg = await PGlite.create();
  await holder.pg.exec(`
    CREATE TYPE "ScanResultCode" AS ENUM ('Pending', 'Success', 'Danger', 'Error');
    CREATE TABLE "ModelFile" (
      id int PRIMARY KEY, type text NOT NULL DEFAULT 'Model',
      "virusScanResult" "ScanResultCode" NOT NULL DEFAULT 'Pending', "exists" boolean,
      "scanRequestedAt" timestamp(3), "rawScanResult" jsonb
    );
  `);
}, 60_000);
afterAll(() => holder.pg?.close());

beforeEach(async () => {
  await holder.pg.exec('TRUNCATE "ModelFile"');
  vi.useFakeTimers();
  vi.setSystemTime(FIXED_NOW);
  // Reset call records but keep mockResolvedValue defaults set above.
  mockDbWrite.modelFile.findMany.mockReset().mockResolvedValue([]);
  mockDbWrite.modelFile.updateMany.mockReset().mockResolvedValue({ count: 0 });
  mockDbWrite.modelFile.update.mockReset().mockResolvedValue({});
  mockDbWrite.modelFileHash.create.mockReset().mockResolvedValue(undefined);
  mockCreateModelFileScanRequest.mockReset();
  // limitConcurrency stays as our sequential runner — never reset
});

afterEach(() => {
  vi.useRealTimers();
});

describe('scanFilesFallbackJob', () => {
  it('returns submitted=0 with no DB writes when no pending files', async () => {
    await pending([]);

    const result = await runJob(scanFilesFallbackJob);

    expect(result).toEqual({ submitted: 0 });
    expect(mockDbWrite.modelFile.updateMany).not.toHaveBeenCalled();
    expect(mockCreateModelFileScanRequest).not.toHaveBeenCalled();
  });

  it('marks the batch as scanRequestedAt=now upfront before per-file submission', async () => {
    await pending([
      {
        id: 1,
        modelVersion: { id: 10, baseModel: 'SD 1.5', model: { id: 100, type: 'Checkpoint' } },
      },
      {
        id: 2,
        modelVersion: { id: 20, baseModel: 'SDXL', model: { id: 200, type: 'LORA' } },
      },
    ]);
    mockCreateModelFileScanRequest.mockResolvedValue(undefined);

    await runJob(scanFilesFallbackJob);

    expect(mockDbWrite.modelFile.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [1, 2] } },
      data: { scanRequestedAt: expect.any(Date) },
    });
  });

  it('calls createModelFileScanRequest per file at normal priority and counts submitted', async () => {
    await pending([
      {
        id: 1,
        modelVersion: { id: 10, baseModel: 'SD 1.5', model: { id: 100, type: 'Checkpoint' } },
      },
    ]);
    mockCreateModelFileScanRequest.mockResolvedValue(undefined);

    const result = await runJob(scanFilesFallbackJob);

    expect(mockCreateModelFileScanRequest).toHaveBeenCalledWith({
      fileId: 1,
      modelVersionId: 10,
      modelId: 100,
      modelType: 'Checkpoint',
      baseModel: 'SD 1.5',
      priority: 'normal',
    });
    expect(result).toEqual({ submitted: 1, failed: 0, skipped: 0 });
  });

  it('backs off files with a null modelVersion (soft-deleted) instead of resetting them', async () => {
    await pending([{ id: 99, modelVersion: null }]);

    const result = await runJob(scanFilesFallbackJob);

    expect(mockCreateModelFileScanRequest).not.toHaveBeenCalled();
    // A soft-deleted ModelVersion never starts resolving again, so a null reset
    // would re-pick this file every 5 minutes forever.
    expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith({
      where: { id: 99 },
      data: { scanRequestedAt: EXPECTED_BACKOFF_AT },
    });
    expect(mockDbWrite.modelFile.update).not.toHaveBeenCalledWith({
      where: { id: 99 },
      data: { scanRequestedAt: null },
    });
    expect(result).toEqual({ submitted: 0, failed: 1, skipped: 0 });
  });

  it('on submission failure, backs off scanRequestedAt', async () => {
    await pending([
      {
        id: 5,
        modelVersion: { id: 50, baseModel: 'SD 1.5', model: { id: 500, type: 'Checkpoint' } },
      },
    ]);
    mockCreateModelFileScanRequest.mockRejectedValue(new Error('orchestrator down'));

    const result = await runJob(scanFilesFallbackJob);

    expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith({
      where: { id: 5 },
      data: { scanRequestedAt: EXPECTED_BACKOFF_AT },
    });
    expect(result).toEqual({ submitted: 0, failed: 1, skipped: 0 });
  });

  it('on ModelFileScanSubmissionError code=not-found, tombstones via exists=false (no scanRequestedAt reset)', async () => {
    await pending([
      {
        id: 7,
        modelVersion: { id: 70, baseModel: 'SD 1.5', model: { id: 700, type: 'Checkpoint' } },
      },
    ]);
    mockCreateModelFileScanRequest.mockRejectedValue(
      new mockModelFileScanSubmissionError(
        'Failed to submit model file scan workflow for file 7 (status 400)',
        'not-found',
        400,
        ['Resource urn:air:... does not exist or is not valid.']
      )
    );

    const result = await runJob(scanFilesFallbackJob);

    // Tombstone fires.
    expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { exists: false },
    });
    // And neither retry path fires — the file exits the scan poll permanently
    // via the WHERE-clause `exists` filter.
    expect(mockDbWrite.modelFile.update).not.toHaveBeenCalledWith({
      where: { id: 7 },
      data: { scanRequestedAt: null },
    });
    expect(mockDbWrite.modelFile.update).not.toHaveBeenCalledWith({
      where: { id: 7 },
      data: { scanRequestedAt: EXPECTED_BACKOFF_AT },
    });
    expect(result).toEqual({ submitted: 0, failed: 1, skipped: 0 });
  });

  it('on ModelFileScanSubmissionError code=transient, backs off scanRequestedAt (no tombstone)', async () => {
    await pending([
      {
        id: 8,
        modelVersion: { id: 80, baseModel: 'SDXL', model: { id: 800, type: 'LORA' } },
      },
    ]);
    mockCreateModelFileScanRequest.mockRejectedValue(
      new mockModelFileScanSubmissionError(
        'Failed to submit model file scan workflow for file 8 (status 503)',
        'transient',
        503
      )
    );

    const result = await runJob(scanFilesFallbackJob);

    expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith({
      where: { id: 8 },
      data: { scanRequestedAt: EXPECTED_BACKOFF_AT },
    });
    // Not `null` (retried every 5 min) and not `now` (hidden for 24h).
    expect(mockDbWrite.modelFile.update).not.toHaveBeenCalledWith({
      where: { id: 8 },
      data: { scanRequestedAt: null },
    });
    expect(mockDbWrite.modelFile.update).not.toHaveBeenCalledWith({
      where: { id: 8 },
      data: { scanRequestedAt: FIXED_NOW },
    });
    expect(mockDbWrite.modelFile.update).not.toHaveBeenCalledWith({
      where: { id: 8 },
      data: { exists: false },
    });
    expect(result).toEqual({ submitted: 0, failed: 1, skipped: 0 });
  });

  describe('an orchestrator 429', () => {
    const rejectWith = async (status: number, retryAfter: number) => {
      await pending([
        { id: 9, modelVersion: { id: 90, baseModel: 'SDXL', model: { id: 900, type: 'LORA' } } },
      ]);
      mockCreateModelFileScanRequest.mockRejectedValue(
        new mockModelFileScanSubmissionError(
          'rate limited',
          'transient',
          status,
          undefined,
          retryAfter
        )
      );
    };

    it('retries at Retry-After instead of the 30-minute failure back-off', async () => {
      await rejectWith(429, 420);

      await runJob(scanFilesFallbackJob);

      // FIXED_NOW - 1 day + 7 min.
      expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith({
        where: { id: 9 },
        data: { scanRequestedAt: new Date('2026-03-04T12:14:13.000Z') },
      });
    });

    it('floors a short Retry-After at one 5-minute tick', async () => {
      await rejectWith(429, 20);

      await runJob(scanFilesFallbackJob);

      expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith({
        where: { id: 9 },
        data: { scanRequestedAt: new Date('2026-03-04T12:12:13.000Z') },
      });
    });

    it('control: a 503 carrying Retry-After keeps the 30-minute back-off', async () => {
      await rejectWith(503, 420);

      await runJob(scanFilesFallbackJob);

      expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith({
        where: { id: 9 },
        data: { scanRequestedAt: EXPECTED_BACKOFF_AT },
      });
    });
  });

  it('processes mixed batches: counts per-file successes and failures correctly', async () => {
    await pending([
      {
        id: 1,
        modelVersion: { id: 10, baseModel: 'SD 1.5', model: { id: 100, type: 'Checkpoint' } },
      },
      { id: 2, modelVersion: null }, // soft-deleted
      {
        id: 3,
        modelVersion: { id: 30, baseModel: 'SDXL', model: { id: 300, type: 'LORA' } },
      },
    ]);
    mockCreateModelFileScanRequest
      .mockResolvedValueOnce(undefined) // file 1 ok
      .mockRejectedValueOnce(new Error('orchestrator')); // file 3 fail

    const result = await runJob(scanFilesFallbackJob);

    expect(result).toEqual({ submitted: 1, failed: 2, skipped: 0 });
  });
});

describe('scanFilesFallbackJob per-run budget', () => {
  // Two files; the first submission burns PAST_BUDGET_MS of wall clock, so the
  // second must be refused admission rather than started.
  const twoFiles = [
    {
      id: 1,
      modelVersion: { id: 10, baseModel: 'SD 1.5', model: { id: 100, type: 'Checkpoint' } },
    },
    {
      id: 2,
      modelVersion: { id: 20, baseModel: 'SDXL', model: { id: 200, type: 'LORA' } },
    },
  ];

  it('stops starting new submissions once the run budget is spent', async () => {
    await pending(twoFiles);
    mockCreateModelFileScanRequest.mockImplementation(async () => {
      vi.setSystemTime(new Date(FIXED_NOW.getTime() + PAST_BUDGET_MS));
    });

    const result = await runJob(scanFilesFallbackJob);

    // File 1 was admitted; file 2 was not even attempted.
    expect(mockCreateModelFileScanRequest).toHaveBeenCalledTimes(1);
    expect(mockCreateModelFileScanRequest).toHaveBeenCalledWith(
      expect.objectContaining({ fileId: 1 })
    );
    expect(mockCreateModelFileScanRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ fileId: 2 })
    );
    expect(result).toEqual({ submitted: 1, failed: 0, skipped: 1 });
  });

  it('releases a budget-skipped file with scanRequestedAt=null, not the retry backoff', async () => {
    await pending(twoFiles);
    mockCreateModelFileScanRequest.mockImplementation(async () => {
      vi.setSystemTime(new Date(FIXED_NOW.getTime() + PAST_BUDGET_MS));
    });

    await runJob(scanFilesFallbackJob);

    // It was never attempted, so it must be immediately eligible again — the
    // backoff is for files that were tried and failed. The upfront updateMany
    // already stamped it, so without this reset it hides for the 24h window.
    expect(mockDbWrite.modelFile.update).toHaveBeenCalledWith({
      where: { id: 2 },
      data: { scanRequestedAt: null },
    });
    expect(mockDbWrite.modelFile.update).not.toHaveBeenCalledWith({
      where: { id: 2 },
      data: { scanRequestedAt: EXPECTED_BACKOFF_AT },
    });
  });

  // 🔴 Boundary pair. These two are what pin the budget's VALUE behaviourally.
  // Without them the constant is only pinned by the `runBudgetMs` field in the
  // Axiom payload — an observability field, and itself hardcodable — so the
  // budget could be anything under the test's overshoot and still run green.
  // The literals are written out rather than derived from the constant, so
  // moving the constant in either direction fails one of these.
  it('still submits at one millisecond under the budget', async () => {
    await pending(twoFiles);
    mockCreateModelFileScanRequest.mockImplementation(async () => {
      vi.setSystemTime(new Date(FIXED_NOW.getTime() + 179_999));
    });

    const result = await runJob(scanFilesFallbackJob);

    expect(mockCreateModelFileScanRequest).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ submitted: 2, failed: 0, skipped: 0 });
  });

  it('still submits at exactly the budget (the bound is exclusive)', async () => {
    await pending(twoFiles);
    mockCreateModelFileScanRequest.mockImplementation(async () => {
      vi.setSystemTime(new Date(FIXED_NOW.getTime() + 180_000));
    });

    const result = await runJob(scanFilesFallbackJob);

    // Pins `>` rather than `>=`. Without this the two differ only at this exact
    // millisecond, which no other test visits, so flipping the operator is
    // otherwise invisible.
    expect(mockCreateModelFileScanRequest).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ submitted: 2, failed: 0, skipped: 0 });
  });

  it('skips at one millisecond over the budget', async () => {
    await pending(twoFiles);
    mockCreateModelFileScanRequest.mockImplementation(async () => {
      vi.setSystemTime(new Date(FIXED_NOW.getTime() + 180_001));
    });

    const result = await runJob(scanFilesFallbackJob);

    expect(mockCreateModelFileScanRequest).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ submitted: 1, failed: 0, skipped: 1 });
  });

  it('counts time spent in the batch query against the budget', async () => {
    // 🔴 This pins WHERE the run clock starts, which is the whole point of
    // moving `runStartedAt` above the batch query. The job lock is already
    // running during the select and the upfront stamp, so that time has to
    // count; if the clock started afterwards, two DB round-trips would fall
    // outside the bound and quietly overspend it.
    //
    // Observable precisely because the query is a mock: advancing the clock
    // INSIDE it makes the query itself consume the entire budget. With the
    // clock started before the query, nothing may be admitted; with it started
    // after, elapsed time reads as 0 and everything is admitted.
    await pending(twoFiles);
    mockDbWrite.modelFile.findMany.mockImplementation(async () => {
      vi.setSystemTime(new Date(FIXED_NOW.getTime() + 180_001));
      return twoFiles;
    });

    const result = await runJob(scanFilesFallbackJob);

    expect(mockCreateModelFileScanRequest).not.toHaveBeenCalled();
    expect(result).toEqual({ submitted: 0, failed: 0, skipped: 2 });
  });

  it('does not skip when the run stays inside the budget', async () => {
    await pending(twoFiles);
    // Well inside 180s, and a different magnitude from PAST_BUDGET_MS.
    mockCreateModelFileScanRequest.mockImplementation(async () => {
      vi.setSystemTime(new Date(FIXED_NOW.getTime() + 1_000));
    });

    const result = await runJob(scanFilesFallbackJob);

    expect(mockCreateModelFileScanRequest).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ submitted: 2, failed: 0, skipped: 0 });
  });
});

describe('scanFilesFallbackJob batch selection', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  type Row = {
    id: number;
    type?: string;
    virusScanResult?: string;
    exists?: boolean;
    scanRequestedAt?: Date;
    rawScanResult?: unknown;
  };

  /** The file ids a run over `rows` submits, in submission order. */
  let beforeRun: (() => Promise<unknown>) | undefined;
  beforeEach(() => {
    beforeRun = undefined;
  });

  async function submittedFrom(...rows: Row[]) {
    for (const r of rows) {
      await holder.pg.query(
        `INSERT INTO "ModelFile" (id, type, "virusScanResult", "exists", "scanRequestedAt", "rawScanResult")
         VALUES ($1, $2, $3::"ScanResultCode", $4, $5, $6::jsonb)`,
        [
          r.id,
          r.type ?? 'Model',
          r.virusScanResult ?? 'Pending',
          r.exists ?? null,
          r.scanRequestedAt ?? null,
          r.rawScanResult === undefined ? null : JSON.stringify(r.rawScanResult),
        ]
      );
    }
    // Shapes the rows asked for by id, reversed: the submission order must come from the selection.
    // A virusScanResult clause is answered from the rows as they stand now.
    mockDbWrite.modelFile.findMany.mockImplementation((async (args: {
      where?: { id?: { in?: number[] }; virusScanResult?: string };
    }) => {
      const { rows: now } = await holder.pg.query<{ id: number; virusScanResult: string }>(
        'SELECT id, "virusScanResult" FROM "ModelFile"'
      );
      const verdict = new Map(now.map((r) => [r.id, r.virusScanResult]));
      return [...(args.where?.id?.in ?? rows.map((r) => r.id))]
        .reverse()
        .filter(
          (id) => !args.where?.virusScanResult || verdict.get(id) === args.where.virusScanResult
        )
        .map((id) => ({
          id,
          url: `s3://bucket/${id}`,
          modelVersion: { id: id * 10, baseModel: 'SDXL', model: { id: id * 100, type: 'LORA' } },
        }));
    }) as never);
    mockCreateModelFileScanRequest.mockResolvedValue(undefined);
    await beforeRun?.();

    await runJob(scanFilesFallbackJob);
    return mockCreateModelFileScanRequest.mock.calls.map(([input]) => input.fileId);
  }

  const steps = (...s: unknown[]) => ({ source: 'orchestrator', workflowId: 'wf', steps: s });
  const clam = (status: string) => ({ $type: 'modelClamScan', output: { status } });

  it('does not resubmit a Pending file whose last virus scan came back unverified', async () => {
    const submitted = await submittedFrom(
      { id: 1, rawScanResult: steps(clam('limitsExceeded')) },
      { id: 2, rawScanResult: steps({ $type: 'modelHash', output: {} }, clam('encrypted')) },
      { id: 3 },
      { id: 4, rawScanResult: steps(clam('LimitsExceeded')) }
    );

    expect(submitted).toEqual([3]);
  });

  it('still picks a file with no stored result, no steps, or any other virus verdict', async () => {
    const submitted = await submittedFrom(
      { id: 1 }, // SQL NULL: a new upload
      { id: 2, rawScanResult: null }, // JSON null
      { id: 3, rawScanResult: {} },
      { id: 4, rawScanResult: { steps: null } },
      { id: 5, rawScanResult: { steps: {} } },
      { id: 6, rawScanResult: { steps: 'x' } },
      { id: 7, rawScanResult: 'a string' },
      { id: 8, rawScanResult: steps() },
      { id: 9, rawScanResult: steps(clam('clean')) },
      { id: 10, rawScanResult: steps(clam('error')) },
      { id: 11, rawScanResult: steps({ $type: 'modelClamScan' }) },
      {
        id: 12,
        rawScanResult: steps({ $type: 'modelPickleScan', output: { status: 'encrypted' } }),
      },
      { id: 13, rawScanResult: { output: { status: 'limitsExceeded' } } }
    );

    expect(submitted).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  });

  it('picks only Pending, non-Training-Data files that exist and are not recently requested', async () => {
    const submitted = await submittedFrom(
      { id: 1 },
      { id: 2, virusScanResult: 'Success' },
      { id: 3, virusScanResult: 'Error' },
      { id: 4, type: 'Training Data' },
      { id: 5, exists: false },
      { id: 6, exists: true },
      { id: 7, scanRequestedAt: new Date(FIXED_NOW.getTime() - 60_000) },
      { id: 8, scanRequestedAt: new Date(FIXED_NOW.getTime() - DAY_MS - 60_000) }
    );

    expect(submitted).toEqual([1, 6, 8]);
  });

  it('orders unattempted files first, then the longest-waiting, then by id', async () => {
    const daysAgo = (days: number) => new Date(FIXED_NOW.getTime() - days * DAY_MS);
    const submitted = await submittedFrom(
      // Ties are inserted in descending id order, so only the id tiebreaker gives ascending.
      { id: 5 },
      { id: 4, scanRequestedAt: daysAgo(3) },
      { id: 3 },
      { id: 2, scanRequestedAt: daysAgo(3) },
      { id: 1, scanRequestedAt: daysAgo(2) }
    );

    expect(submitted).toEqual([3, 5, 2, 4, 1]);
  });

  it('submits one batch per run when more files are due', async () => {
    const batchSize = 200;
    const rows = Array.from({ length: batchSize + 1 }, (_, i) => ({ id: i + 1 }));
    const submitted = await submittedFrom(...rows);

    expect(submitted).toEqual(rows.slice(0, batchSize).map((r) => r.id));
  });

  it('does not submit a file whose verdict landed after it was selected', async () => {
    // The webhook settles file 2 between the selection query and the read that shapes the batch.
    beforeRun = async () => {
      const shape = mockDbWrite.modelFile.findMany.getMockImplementation()!;
      mockDbWrite.modelFile.findMany.mockImplementation((async (args: unknown) => {
        await holder.pg.query(`UPDATE "ModelFile" SET "virusScanResult" = 'Success' WHERE id = 2`);
        return shape(args as never);
      }) as never);
    };
    const submitted = await submittedFrom({ id: 1 }, { id: 2 }, { id: 3 });

    expect(submitted).toEqual([1, 3]);
  });
});
