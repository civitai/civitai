import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

// The sweep is a write-path job: it claims rows, stamps them and releases them, all on the
// primary, so every spy is on `dbWrite`. `$transaction` runs its callback against `dbWrite` in the
// canonical mock, so the stamp and the Outbox insert are observed on the same spies.
const queryRaw = dbMock.dbWrite.$queryRaw;
const updateMany = dbMock.dbWrite.placement.updateMany;
const updateManyAndReturn = dbMock.dbWrite.placement.updateManyAndReturn;
const outboxCreate = dbMock.dbWrite.outbox.create;

const logToAxiom = loggingMock.logToAxiom;
const isFlipt = vi.fn();

vi.mock('~/server/flipt/client', () => ({
  isFlipt,
  FLIPT_FEATURE_FLAGS: { PLACEMENT_METRIC_SWEEP: 'placement-metric-sweep' },
}));

const { sweepUncountedPlacements, PLACEMENT_COUNTED_EVENT } = await import(
  '~/server/services/placement-metrics.service'
);

type Row = {
  id: number;
  targetId: number;
  placerId: number;
  amount: number;
  metricClaimedAt: Date;
  metricAttempts: number;
};

const LEASE = new Date();

const row = (over: Partial<Row> & { id: number }): Row => ({
  targetId: 10,
  placerId: 20,
  amount: 100,
  metricClaimedAt: LEASE,
  metricAttempts: 1,
  ...over,
});

/** The claimed page, and the amounts the stamp reads back for those ids. */
let page: Row[] = [];
const claims = (rows: Row[]) => {
  page = rows;
  queryRaw.mockResolvedValue(rows);
};

/** Ids stamped counted. */
const stampedIds = () =>
  updateManyAndReturn.mock.calls.flatMap((call) => call[0].where.id.in as number[]);

/** The Outbox rows written, as the engine will read them. */
const outboxRows = () => outboxCreate.mock.calls.map((call) => call[0].data);

/** Ids handed back for the next tick. */
const releasedIds = () =>
  updateMany.mock.calls
    .filter((call) => call[0].data.metricClaimedAt === null)
    .flatMap((call) => call[0].where.id.in as number[]);

const claimSql = () => ((queryRaw.mock.calls[0]?.[0] as string[]) ?? []).join(' ? ');
const claimValues = () => (queryRaw.mock.calls[0] ?? []).slice(1);

beforeEach(() => {
  vi.clearAllMocks();
  claims([]);
  // Stamps every id it is asked for, as a run that still holds its lease does.
  updateManyAndReturn.mockImplementation(async ({ where }) =>
    page
      .filter((r) => (where.id.in as number[]).includes(r.id))
      .map((r) => ({ id: r.id, amount: r.amount }))
  );
  updateMany.mockImplementation(async ({ where }) => ({ count: where.id.in.length }));
  outboxCreate.mockResolvedValue({});
  logToAxiom.mockResolvedValue(undefined);
  isFlipt.mockImplementation(async (flag: string) => flag === 'placement-metric-sweep');
});

describe('sweepUncountedPlacements', () => {
  it('does nothing at all while the flag is off, and says so', async () => {
    isFlipt.mockResolvedValue(false);
    claims([row({ id: 1 })]);

    const result = await sweepUncountedPlacements({ limit: 100 });

    expect(queryRaw).not.toHaveBeenCalled();
    expect(outboxCreate).not.toHaveBeenCalled();
    expect(result.skipped).toBe(true);
    expect(result.counted).toBe(0);
  });

  it('claims only countable rows, skipping locked ones, oldest first', async () => {
    await sweepUncountedPlacements({ limit: 100 });

    const sql = claimSql();
    // Every clause the sweep's correctness rests on, because nothing downstream
    // of this query can tell that one of them is missing.
    expect(sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(sql).toMatch(/SET "metricClaimedAt" = now\(\)/);
    expect(sql).toMatch(/"metricCountedAt" IS NULL/);
    expect(sql).toMatch(/"metricClaimedAt" IS NULL OR "metricClaimedAt" </);
    expect(sql).toMatch(/status = 'approved' OR/);
    expect(sql).toMatch(/"targetType" = 'image'/);
    expect(sql).toMatch(/"metricAttempts" </);
    expect(sql).toMatch(/ORDER BY "resolvedAt" ASC/);
    const [staleBefore, attempts, limit] = claimValues();
    expect(staleBefore).toBeInstanceOf(Date);
    expect(attempts).toBeGreaterThan(0);
    expect(limit).toBe(100);
  });

  it('excludes a placement that went straight from pending to removed', async () => {
    await sweepUncountedPlacements({ limit: 100 });

    // A moderator clearing an abusive placer forfeits that escrow: nothing was
    // ever live, and counting it would inflate the images the abuse targeted.
    expect(claimSql()).toMatch(/status = 'removed' AND "takenDownAt" IS NOT NULL/);
    expect(claimSql()).not.toMatch(/status IN \('approved', 'removed'\)/);
  });

  it('stamps a group and writes one summed Outbox row for the image and placer', async () => {
    claims([row({ id: 1, amount: 100 }), row({ id: 2, amount: 250 })]);

    const result = await sweepUncountedPlacements({ limit: 100 });

    // One row, not one per placement: two events for the same image, placer and
    // second collapse in the metric pipeline and the second payment would vanish.
    expect(outboxRows()).toEqual([
      {
        event: PLACEMENT_COUNTED_EVENT,
        entityType: 'Image',
        entityId: 10,
        details: {
          placerId: 20,
          amount: 350,
          at: expect.any(String),
          placementIds: [1, 2],
        },
      },
    ]);
    const { at } = outboxRows()[0].details;
    // The row's `at` is the stamp's own instant, so the counter and the stamp agree.
    expect(updateManyAndReturn.mock.calls[0][0].data.metricCountedAt.toISOString()).toBe(at);
    expect(result).toMatchObject({ considered: 2, counted: 2, amount: 350, deferred: 0 });
  });

  it('fences the stamp on the lease it was handed', async () => {
    claims([row({ id: 1 })]);

    await sweepUncountedPlacements({ limit: 100 });

    expect(updateManyAndReturn.mock.calls[0][0].where).toEqual({
      id: { in: [1] },
      metricCountedAt: null,
      metricClaimedAt: LEASE,
    });
  });

  it('counts only the rows it actually stamped when another run took some over', async () => {
    claims([row({ id: 1, amount: 100 }), row({ id: 2, amount: 250 })]);
    // Row 2's claim went stale and another run holds it now: the fence skips it.
    updateManyAndReturn.mockResolvedValue([{ id: 1, amount: 100 }]);

    const result = await sweepUncountedPlacements({ limit: 100 });

    expect(outboxRows()[0].details).toMatchObject({ amount: 100, placementIds: [1] });
    expect(result).toMatchObject({ counted: 1, amount: 100 });
  });

  it('writes nothing to the Outbox when the lease was lost entirely', async () => {
    claims([row({ id: 1 })]);
    updateManyAndReturn.mockResolvedValue([]);

    const result = await sweepUncountedPlacements({ limit: 100 });

    expect(outboxCreate).not.toHaveBeenCalled();
    expect(result).toMatchObject({ counted: 0, amount: 0 });
  });

  it('keeps different placers on one image apart, so neither is attributed to the other', async () => {
    claims([row({ id: 1, placerId: 20, amount: 100 }), row({ id: 2, placerId: 21, amount: 300 })]);

    await sweepUncountedPlacements({ limit: 100 });

    expect(outboxRows().map((r) => [r.details.placerId, r.details.amount])).toEqual([
      [20, 100],
      [21, 300],
    ]);
  });

  it('defers a group already counted earlier in the same run rather than counting it twice', async () => {
    const alreadyEmitted = new Set<string>();
    claims([row({ id: 1, amount: 100 })]);
    await sweepUncountedPlacements({ limit: 100, alreadyEmitted });

    // Page two of the same drain, same (image, placer): a second row inside the
    // same second would collapse against the first and lose one of them.
    claims([row({ id: 2, amount: 400 })]);
    const second = await sweepUncountedPlacements({ limit: 100, alreadyEmitted });

    expect(outboxCreate).toHaveBeenCalledTimes(1);
    expect(stampedIds()).toEqual([1]);
    expect(second).toMatchObject({ deferred: 1, counted: 0 });
    // Released, with its attempt given back, only while this run still holds it.
    expect(releasedIds()).toEqual([2]);
    const release = updateMany.mock.calls.find((call) => call[0].data.metricClaimedAt === null);
    expect(release?.[0].where.metricClaimedAt).toEqual(LEASE);
    expect(release?.[0].data.metricAttempts).toEqual({ decrement: 1 });
  });

  it('stamps a zero-amount group without an Outbox row, so it cannot be re-claimed forever', async () => {
    claims([row({ id: 1, amount: 0 })]);

    const result = await sweepUncountedPlacements({ limit: 100 });

    expect(stampedIds()).toEqual([1]);
    expect(outboxCreate).not.toHaveBeenCalled();
    expect(result.counted).toBe(1);
  });

  it('leaves a group unstamped when its transaction fails, and still counts the rest', async () => {
    claims([row({ id: 1, targetId: 10, amount: 100 }), row({ id: 2, targetId: 11, amount: 400 })]);
    outboxCreate.mockImplementation(async ({ data }) => {
      if (data.entityId === 10) throw new Error('connection terminated');
      return {};
    });

    const result = await sweepUncountedPlacements({ limit: 100 });

    // The failed group's stamp rolls back with its Outbox insert, so its claim goes
    // stale and the rows come back. Only the other group counts.
    expect(result).toMatchObject({ counted: 1, amount: 400 });
    expect(logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'placement-metrics', imageId: 10, placementIds: [1] })
    );
  });

  it('reports an idle run when nothing is claimable, having tried to claim', async () => {
    const result = await sweepUncountedPlacements({ limit: 100 });

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(updateManyAndReturn).not.toHaveBeenCalled();
    expect(outboxCreate).not.toHaveBeenCalled();
    expect(result).toEqual({ considered: 0, counted: 0, amount: 0, deferred: 0, skipped: false });
  });
});
