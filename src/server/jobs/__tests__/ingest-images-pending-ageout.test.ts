import { describe, it, expect, vi, beforeEach } from 'vitest';

// A scan verdict returns via the fire-and-forget /image-scan-result webhook, which
// flips ingestion Pending -> Scanned/Blocked/Error. A fraction of scans never call
// back (dropped callback, or a stuck/unassigned workflow) and neither civitai nor
// the orchestrator times that out, so those images stay ingestion='Pending' forever
// and the retry cron re-drives them with no ceiling. The `ingest-images` cron now
// ages out a too-long-Pending NON-backfill image to Error, routing it into the
// existing capped Error-retry path so it can't be Pending forever.
//
// The age-out clock MUST be `createdAt`, not `scanRequestedAt`: `ingestImage` resets
// `scanRequestedAt = now` on every re-send, so an age test keyed on it never fires.
// These tests drive the real job with a controlled row set and assert:
//   1. an old (past-threshold) non-backfill Pending image is flipped to Error;
//   2. a fresh (under-threshold) Pending image is NOT flipped, and is still sent;
//   3. an old BACKFILL Pending image is NOT prematurely terminalized;
//   4. an aged-out image is NOT re-sent as Pending and stays in the JobQueue so it
//      enters the capped Error-retry, while an at-cap Error image is pruned
//      (terminal) — i.e. the loop is bounded, not infinite.

const HOUR = 60 * 60 * 1000;
// IMAGE_SCANNING_PENDING_TIMEOUT (minutes) under test. Inlined in the vi.mock env
// factory below (mock factories are hoisted above module consts, so they can't
// close over this) — OLD/FRESH are chosen relative to it: OLD (2h) is past it,
// FRESH (now) is under it.
const PENDING_TIMEOUT_MIN = 30;

// Fixture rows returned by the image SELECT. Fields mirror IngestImageRow.
const OLD = new Date(Date.now() - 2 * HOUR); // past the 30-min age-out threshold
// Under the age-out threshold, but past SUBMIT_IN_FLIGHT_GRACE — a just-created row
// with no `scanRequestedAt` is deferred as "first submit still in flight", which would
// mask the age-out behaviour under test here.
const FRESH = new Date(Date.now() - 10 * 60 * 1000);
const OLD_SCAN = new Date(Date.now() - 2 * HOUR); // past the 60-min Error retry delay

const ROWS = [
  // 1: old, non-backfill, Pending  -> AGED OUT to Error (not sent, kept in queue)
  mkRow({ id: 1, ingestion: 'Pending', createdAt: OLD, isBackfill: false, scanRequestedAt: null }),
  // 2: fresh, non-backfill, Pending -> NOT aged out; sent this run
  mkRow({
    id: 2,
    ingestion: 'Pending',
    createdAt: FRESH,
    isBackfill: false,
    scanRequestedAt: null,
  }),
  // 3: old, BACKFILL, Pending       -> NOT aged out (backfill excluded); sent low-pri
  mkRow({ id: 3, ingestion: 'Pending', createdAt: OLD, isBackfill: true, scanRequestedAt: null }),
  // 4: Error, under the cap, cooled  -> re-tried via the Error lane (proves the
  //    aged-out target lands in a working, capped retry path)
  mkRow({
    id: 4,
    ingestion: 'Error',
    createdAt: OLD,
    isBackfill: false,
    scanRequestedAt: OLD_SCAN,
    retryCount: 0,
  }),
  // 5: Error, at the historical 9-cap -> NOT retried; becomes stale + pruned
  //    (terminal) — the retry loop is bounded.
  mkRow({
    id: 5,
    ingestion: 'Error',
    createdAt: OLD,
    isBackfill: false,
    scanRequestedAt: OLD_SCAN,
    retryCount: 9,
  }),
];

function mkRow(overrides: {
  id: number;
  ingestion: string;
  createdAt: Date;
  isBackfill: boolean;
  isModelDescription?: boolean;
  scanRequestedAt: Date | null;
  retryCount?: number;
  failureClass?: string | null;
  rateLimitedSince?: Date | null;
}) {
  return {
    url: `img-${overrides.id}`,
    type: 'image',
    width: 100,
    height: 100,
    prompt: null,
    retryCount: 0,
    failureClass: null,
    rateLimitedSince: null,
    isModelDescription: false,
    ...overrides,
  };
}

const { execLog, mockIngestImage, mockDeleteImages, mockLimitConcurrency } = vi.hoisted(() => {
  const execLog: { sql: string; values: unknown[] }[] = [];
  return {
    execLog,
    mockIngestImage: vi.fn(async (_args: { image: { id: number }; lowPriority?: boolean }) => true),
    mockDeleteImages: vi.fn(async () => undefined),
    // Sequential for deterministic assertions.
    mockLimitConcurrency: vi.fn(async (tasks: Array<() => Promise<unknown>>) => {
      for (const t of tasks) await t();
    }),
  };
});

vi.mock('~/server/services/image.service', () => ({
  ingestImage: mockIngestImage,
  deleteImages: mockDeleteImages,
}));
vi.mock('~/server/utils/concurrency-helpers', () => ({ limitConcurrency: mockLimitConcurrency }));
vi.mock('~/env/other', () => ({ isProd: true }));
vi.mock('~/env/server', () => ({
  env: {
    IMAGE_SCANNING_MAX_PER_RUN: 100,
    IMAGE_SCANNING_RETRY_MAX_PER_RUN: 200,
    IMAGE_SCANNING_RETRY_DELAY: 5,
    IMAGE_SCANNING_PENDING_TIMEOUT: 30, // must equal PENDING_TIMEOUT_MIN above
    DATABASE_IS_PROD: true,
  },
}));

import { ingestImages } from '~/server/jobs/image-ingestion';
import { dbMock } from '~/__tests__/mocks/db.mock';
const mockDbRead = dbMock.dbRead;
const mockDbWrite = dbMock.dbWrite;
dbMock.dbRead.jobQueue.findMany.mockImplementation(async () =>
  [1, 2, 3, 4, 5].map((entityId) => ({ entityId }))
);
dbMock.dbWrite.$queryRaw.mockImplementation(async () => ROWS);
dbMock.dbWrite.$executeRaw.mockImplementation(
  async (strings: TemplateStringsArray, ...values: unknown[]) => {
    execLog.push({ sql: strings.join('?'), values });
    return 0;
  }
);

const ctx = {} as Parameters<typeof ingestImages.run>[0];
async function runJob<T extends { run: (ctx: any) => { result: Promise<unknown> } }>(
  job: T
): Promise<unknown> {
  return await job.run(ctx).result;
}

// Ids passed to ingestImage this run (the images actually (re-)sent for scanning).
function sentIds() {
  return mockIngestImage.mock.calls.map(([arg]) => arg.image.id);
}
// The id array targeted by a raw write is the sole array among its interpolated
// values (the UPDATE interpolates only the ids; the DELETE also interpolates the
// enum type/entityType strings first).
function targetIds(call?: { values: unknown[] }): number[] {
  return (call?.values.find(Array.isArray) as number[] | undefined) ?? [];
}
// The age-out UPDATE: flips Pending -> Error. Distinguished from the exhaustedRescan
// UPDATE by the guarded status literal in the SQL text.
function ageOutUpdate() {
  return execLog.find((c) => c.sql.includes('UPDATE "Image"') && c.sql.includes("'Pending'"));
}
function pruneDelete() {
  return execLog.find((c) => c.sql.includes('DELETE FROM "JobQueue"'));
}

function runWith(rows: ReturnType<typeof mkRow>[]) {
  mockDbRead.jobQueue.findMany.mockImplementationOnce(async () =>
    rows.map(({ id }) => ({ entityId: id }))
  );
  mockDbWrite.$queryRaw.mockImplementationOnce(async () => rows);
  return runJob(ingestImages) as Promise<{ agedOutPending: number }>;
}
// The lowPriority flag each image was sent with, by id.
function sentLowPriority() {
  return new Map(mockIngestImage.mock.calls.map(([arg]) => [arg.image.id, !!arg.lowPriority]));
}

beforeEach(() => {
  execLog.length = 0;
  mockDbRead.jobQueue.findMany.mockClear();
  mockDbWrite.$queryRaw.mockClear();
  mockDbWrite.$executeRaw.mockClear();
  mockIngestImage.mockClear();
});

describe('ingest-images pending age-out', () => {
  it('flips an old, non-backfill Pending image to Error (guarded on ingestion=Pending)', async () => {
    const result = (await runJob(ingestImages)) as { agedOutPending: number };

    const update = ageOutUpdate();
    expect(update).toBeDefined();
    // Bound UPDATE targeting exactly the aged-out id, guarded on the current status
    // so a concurrent verdict is never clobbered.
    expect(targetIds(update)).toEqual([1]);
    expect(update!.sql).toContain('ingestion = \'Pending\'::"ImageIngestionStatus"');
    expect(result.agedOutPending).toBe(1);
  });

  it('does NOT flip a fresh (under-threshold) Pending image, and still sends it', async () => {
    await runJob(ingestImages);

    const update = ageOutUpdate();
    expect(targetIds(update)).not.toContain(2);
    // The fresh Pending image is still submitted for scanning this run.
    expect(sentIds()).toContain(2);
  });

  it('does NOT terminalize an old BACKFILL Pending image', async () => {
    const result = (await runJob(ingestImages)) as { agedOutPending: number };

    const update = ageOutUpdate();
    // Only id 1 aged out; the old backfill id 3 is excluded.
    expect(targetIds(update)).toEqual([1]);
    expect(targetIds(update)).not.toContain(3);
    expect(result.agedOutPending).toBe(1);
    // Backfill still scans via its (low-priority) lane rather than being dropped.
    expect(sentIds()).toContain(3);
  });

  it('aged-out image enters the capped Error-retry (not re-sent, kept in queue); at-cap Error is terminal', async () => {
    await runJob(ingestImages);

    // Aged-out id 1 is flipped, NOT re-driven as Pending this run.
    expect(sentIds()).not.toContain(1);
    // ...and it is NOT pruned from the JobQueue — it stays so next run it is
    // re-pulled as Error and retried through the existing capped Error path.
    const del = pruneDelete();
    expect(del).toBeDefined();
    expect(targetIds(del)).not.toContain(1);

    // An Error image under the cap IS retried (bounded retry path is live)...
    expect(sentIds()).toContain(4);
    // ...and an Error image at the 9-cap is NOT retried and IS pruned — terminal,
    // so the retry loop is bounded, never infinite.
    expect(sentIds()).not.toContain(5);
    expect(targetIds(del)).toContain(5);
  });
});

// A run of orchestrator 429s must not age an upload out to Error: it is old because we were
// told to wait, and the Error lane's retry ceilings would then drop the scan.
describe('ingest-images pending age-out — rate-limited uploads', () => {
  const COOLED = new Date(Date.now() - 10 * 60 * 1000); // past the 5-min retry delay

  it('an old Pending upload whose last submit was a 429 stays Pending and is re-sent', async () => {
    const result = await runWith([
      mkRow({
        id: 6,
        ingestion: 'Pending',
        createdAt: OLD,
        isBackfill: false,
        scanRequestedAt: COOLED,
        failureClass: 'transient',
        rateLimitedSince: OLD,
      }),
    ]);

    expect(result.agedOutPending).toBe(0);
    expect(ageOutUpdate()).toBeUndefined();
    expect(sentIds()).toEqual([6]);
  });

  // The exemption is bounded: a limit that never lifts must still surface the upload as Error.
  it('ages out an upload that has been rate limited for more than 6 hours', async () => {
    const result = await runWith([
      mkRow({
        id: 8,
        ingestion: 'Pending',
        createdAt: new Date(Date.now() - 8 * HOUR),
        isBackfill: false,
        scanRequestedAt: COOLED,
        failureClass: 'transient',
        rateLimitedSince: new Date(Date.now() - 7 * HOUR),
      }),
    ]);

    expect(result.agedOutPending).toBe(1);
    expect(targetIds(ageOutUpdate())).toEqual([8]);
  });

  it('control: the same upload with an unknown-class failure still ages out', async () => {
    const result = await runWith([
      mkRow({
        id: 7,
        ingestion: 'Pending',
        createdAt: OLD,
        isBackfill: false,
        scanRequestedAt: COOLED,
        failureClass: 'unknown',
        retryCount: 3,
      }),
    ]);

    expect(result.agedOutPending).toBe(1);
    expect(targetIds(ageOutUpdate())).toEqual([7]);
    expect(sentIds()).not.toContain(7);
  });
});

// The SELECT reports a model description image as isBackfill=false (no Published Article
// connection); the job moves it to the backfill lane and ages it out on its own 24h clock.
describe('ingest-images — model description images', () => {
  const DAY_OLD = new Date(Date.now() - 25 * HOUR);

  it('sends a description image on the low-priority lane, not on the 30-min upload clock', async () => {
    const result = await runWith([
      mkRow({
        id: 20,
        ingestion: 'Pending',
        createdAt: OLD,
        isBackfill: false,
        isModelDescription: true,
        scanRequestedAt: null,
      }),
      // Control: an upload of the same age is aged out by the upload clock.
      mkRow({
        id: 21,
        ingestion: 'Pending',
        createdAt: OLD,
        isBackfill: false,
        scanRequestedAt: null,
      }),
    ]);

    expect(targetIds(ageOutUpdate())).toEqual([21]);
    expect(result.agedOutPending).toBe(1);
    expect(sentLowPriority().get(20)).toBe(true);
  });

  it('ages a description image Pending for over a day out to Error, and does not re-send it', async () => {
    const result = await runWith([
      mkRow({
        id: 22,
        ingestion: 'Pending',
        createdAt: DAY_OLD,
        isBackfill: false,
        isModelDescription: true,
        scanRequestedAt: OLD_SCAN,
      }),
      // Control: an article backfill row of the same age stays Pending and is sent.
      mkRow({
        id: 23,
        ingestion: 'Pending',
        createdAt: DAY_OLD,
        isBackfill: true,
        scanRequestedAt: null,
      }),
    ]);

    expect(targetIds(ageOutUpdate())).toEqual([22]);
    expect(result.agedOutPending).toBe(1);
    expect(sentIds()).toEqual([23]);
    // Kept in the queue so the next run picks it up through the Error lane.
    expect(targetIds(pruneDelete())).not.toContain(22);
  });

  // The Error lane retries only a row with scanRequestedAt, so a never-sent row aged out to Error
  // would never be scanned (an old row a backfill linked).
  it('sends a day-old description image that was never sent, instead of aging it out', async () => {
    const result = await runWith([
      mkRow({
        id: 24,
        ingestion: 'Pending',
        createdAt: DAY_OLD,
        isBackfill: false,
        isModelDescription: true,
        scanRequestedAt: null,
      }),
    ]);

    expect(ageOutUpdate()).toBeUndefined();
    expect(result.agedOutPending).toBe(0);
    expect(sentLowPriority().get(24)).toBe(true);
  });
});
