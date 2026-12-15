import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Coverage for the `blockRenders` impression reader.
 *
 * Three things here are contracts rather than implementation details, and each
 * has a defect it is pinning:
 *
 *  1. A MEASURED zero and an UNMEASURED zero must be distinguishable. Returning
 *     bare zeros when ClickHouse is unreachable is the fabricated-zero defect
 *     civitai#3557 / civitai#3581 fixed on the sibling payloads.
 *  2. Unique viewers = distinct authed `userId` PLUS distinct anon `ip`.
 *     Deduping on `blockInstanceId` (which looks per-mount but is per-placement)
 *     or on `userId` alone (anon rows all carry 0) both silently under-count.
 *  3. Values must ride in `query_params`, never string interpolation — the
 *     client's `$query` template formats strings verbatim, so interpolation is
 *     an injection vector.
 *
 * The module-level `clickhouse` import is stubbed to `undefined` so the test
 * never reaches the real env/driver; every positive case injects `ch`
 * explicitly through the seam the service exposes for exactly this.
 */

vi.mock('~/server/clickhouse/client', () => ({ clickhouse: undefined }));
import {
  VIEWS_QUERY_TIMEOUT_SECONDS,
  emptyViews,
  getAppViews,
  unavailableViews,
} from '../app-views.service';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { CLICKHOUSE_UTC_TIME_BUCKET } from '~/server/services/blocks/clickhouse-time-buckets';

const IDS = ['apb_one', 'apb_two'];
const FROM = new Date('2026-07-01T00:00:00.000Z');
const TO = new Date('2026-07-31T23:59:59.000Z');

/**
 * A fake ClickHouse client. Records every `query()` call so the tests can
 * assert on the SQL text and the bound params, and answers the rollup and the
 * series by sniffing a token unique to each.
 *
 * Fixture values are pairwise DISTINCT on purpose: if the mapping ever swaps
 * two fields (anonImpressions for anonViewers, say) the assertions must fail
 * rather than coincide.
 */
type ChCall = { query: string; query_params: Record<string, unknown> };
type FakeCh = { calls: ChCall[]; query: ReturnType<typeof vi.fn> };

/**
 * How long the fake ClickHouse "takes". Must be > 0 so an over-aggressive
 * timeout can lose the race and be caught, and far below
 * VIEWS_QUERY_TIMEOUT_SECONDS so the correct implementation always wins it.
 * Under real timers this costs a few ms per test; under fake timers it costs
 * nothing.
 */
const FAKE_QUERY_LATENCY_MS = 5;

// vi.useFakeTimers() must never escape a test. The `finally` blocks below do
// NOT run if a test TIMES OUT (the awaited promise never settles), which would
// leave every subsequent test in the file on a frozen clock — and that is
// exactly the scenario where a timer test fails.
afterEach(() => {
  vi.useRealTimers();
});

function fakeCh(opts?: {
  rollup?: Record<string, unknown>;
  throws?: boolean;
  /** Resolve only after `signal` aborts, to exercise the timeout path. */
  hangUntilAborted?: boolean;
}): FakeCh {
  const calls: ChCall[] = [];
  // Pairwise-DISTINCT, and deliberately chosen so anonImpressions (40) EXCEEDS
  // uniqueViewers (9 + 3 = 12). That is the realistic shape — anonymous
  // visitors reload — and an earlier fixture used 4, which stayed below 12 and
  // hid the fact that the two numbers are different units.
  const rollup = opts?.rollup ?? {
    impressions: 124,
    authedViewers: 9,
    anonViewers: 3,
    anonImpressions: 40,
  };
  return {
    calls,
    query: vi.fn(async (arg: ChCall & { abort_signal?: AbortSignal }) => {
      calls.push({ query: arg.query, query_params: arg.query_params });
      if (opts?.throws) throw new Error('clickhouse exploded');
      if (opts?.hangUntilAborted) {
        return new Promise((_resolve, reject) => {
          arg.abort_signal?.addEventListener('abort', () =>
            reject(new Error('The user aborted a request.'))
          );
        });
      }
      // Take FAKE_QUERY_LATENCY_MS and honour the abort signal even on the
      // happy path. Resolving instantly instead made the "does NOT abort
      // within the timeout" control vacuous: the service clears its timer in
      // `finally` before any test can advance the clock, so a timeout of 1ms
      // — total breakage in production — was indistinguishable from 10s.
      // With a latency the abort can actually win the race, and it does.
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve({ json: async () => [rollup] }), FAKE_QUERY_LATENCY_MS);
        arg.abort_signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new Error('The user aborted a request.'));
        });
      });
    }),
  };
}

/** Narrow the fake to the `ch` seam's type at the single call boundary. */
type ChArg = Parameters<typeof getAppViews>[0]['ch'];
const asCh = (ch: FakeCh): ChArg => ch as unknown as ChArg;

const baseArgs = { appBlockIds: IDS, from: FROM, to: TO };

describe('getAppViews — measured vs unmeasured zeros', () => {
  it('returns a MEASURED zero (no flag) when the caller owns no apps', async () => {
    const ch = fakeCh();
    const views = await getAppViews({ ...baseArgs, appBlockIds: [], ch: asCh(ch) });

    expect(views).toEqual(emptyViews());
    // The distinguishing assertion: absent, not false. A client branches on it.
    expect(views.unavailable).toBeUndefined();
    // Owning nothing must not cost a query.
    expect(ch.calls).toHaveLength(0);
  });

  it('returns an UNMEASURED zero when ClickHouse is not configured', async () => {
    const views = await getAppViews({ ...baseArgs, ch: undefined });

    expect(views).toEqual(unavailableViews());
    expect(views.unavailable).toBe(true);
    expect(views.count).toBe(0);
  });

  it('degrades to an UNMEASURED zero when the query throws, and never rethrows', async () => {
    const ch = fakeCh({ throws: true });

    // The whole point: one flaky store must not take down the analytics panel.
    await expect(getAppViews({ ...baseArgs, ch: asCh(ch) })).resolves.toEqual(unavailableViews());
  });

  it('a real all-zero result is NOT flagged unavailable', async () => {
    const ch = fakeCh({
      rollup: { impressions: 0, authedViewers: 0, anonViewers: 0, anonImpressions: 0 },
    });

    const views = await getAppViews({ ...baseArgs, ch: asCh(ch) });

    // Genuinely measured "nobody looked yet" — byte-distinguishable from the
    // outage case above, which is the entire contract.
    expect(views).toEqual(emptyViews());
    expect(views.unavailable).toBeUndefined();
  });
});

describe('getAppViews — aggregation', () => {
  it('sums authenticated and anonymous viewers into uniqueViewers', async () => {
    const ch = fakeCh();
    const views = await getAppViews({ ...baseArgs, ch: asCh(ch) });

    expect(views.count).toBe(124);
    // 9 distinct authed userIds + 3 distinct anon ips. NOT 9 (userId only,
    // which drops anon) and NOT 12 by coincidence of equal fixtures.
    expect(views.uniqueViewers).toBe(12);
    // anonCount is IMPRESSIONS, a different unit — and here deliberately
    // LARGER than uniqueViewers, which is the realistic shape and the one a
    // renderer can misread as "40 of those 12 viewers".
    expect(views.anonCount).toBe(40);
    expect(views.anonCount).toBeGreaterThan(views.uniqueViewers);
  });

  it('coerces ClickHouse string-encoded numbers', async () => {
    // JSONEachRow can hand back 64-bit ints as strings; a missing Number()
    // would turn `count` into a string and `uniqueViewers` into '93'.
    const ch = fakeCh({
      rollup: { impressions: '124', authedViewers: '9', anonViewers: '3', anonImpressions: '40' },
    });

    const views = await getAppViews({ ...baseArgs, ch: asCh(ch) });

    expect(views.count).toBe(124);
    expect(views.uniqueViewers).toBe(12);
    expect(views.anonCount).toBe(40);
  });

  it('survives an empty rollup result set', async () => {
    const ch = fakeCh();
    ch.query.mockImplementation(async () => ({ json: async () => [] }));

    await expect(getAppViews({ ...baseArgs, ch: asCh(ch) })).resolves.toEqual(emptyViews());
  });

  it('issues exactly ONE ClickHouse query per call', async () => {
    // This read sits inside an 11-way Promise.all that AppAnalyticsInline fans
    // out per approved-app row, so a second round-trip is N extra queries per
    // page load. An earlier revision ran a bucketed series query that nothing
    // rendered; this pins that it does not come back unnoticed.
    const ch = fakeCh();
    await getAppViews({ ...baseArgs, ch: asCh(ch) });

    expect(ch.calls).toHaveLength(1);
  });
});

describe('getAppViews — latency is bounded, not just errors', () => {
  it('caps execution SERVER-side and passes an abort signal', async () => {
    const ch = fakeCh();
    await getAppViews({ ...baseArgs, ch: asCh(ch) });

    const arg = ch.query.mock.calls[0][0] as {
      abort_signal?: AbortSignal;
      clickhouse_settings?: { max_execution_time?: number };
    };
    // Client-side abort alone leaves the query running on the cluster, so the
    // server-side cap is the one that actually protects ClickHouse.
    //
    // Pin the VALUE, not just its existence. `toBeGreaterThan(0)` lets the
    // constant drift — measured: raising it 10s → 25s left the suite fully
    // green, so a regression to ~29s on a per-app-row fan-out path would ship
    // silently. The magnitude is the whole point of the guard.
    expect(VIEWS_QUERY_TIMEOUT_SECONDS).toBe(10);
    expect(arg.clickhouse_settings?.max_execution_time).toBe(VIEWS_QUERY_TIMEOUT_SECONDS);
    expect(arg.abort_signal).toBeInstanceOf(AbortSignal);
  });

  it('degrades to UNAVAILABLE when the query hangs past the timeout', async () => {
    // The degrade-don't-throw contract originally covered errors only. A SLOW
    // ClickHouse is the more likely failure: the shared client pins request_timeout
    // to five minutes, which would hold the whole Promise.all open.
    //
    // Fake timers so this costs ~0ms instead of a real 10s on every unit run.
    // The guard is unweakened: the promise still resolves only via the abort
    // event, so if the timer never fired or the signal were not wired the
    // assertion below could not pass — it would instead hit the project-wide
    // 60s testTimeout (measured, when `controller.abort()` is neutered).
    vi.useFakeTimers();
    try {
      const ch = fakeCh({ hangUntilAborted: true });
      const pending = getAppViews({ ...baseArgs, ch: asCh(ch) });

      await vi.advanceTimersByTimeAsync(VIEWS_QUERY_TIMEOUT_SECONDS * 1000 + 1);

      const views = await pending;
      expect(views).toEqual(unavailableViews());
      expect(views.unavailable).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does NOT abort a query that answers within the timeout', async () => {
    // Positive control for the test above: a query that takes
    // FAKE_QUERY_LATENCY_MS must still return a MEASURED result when the clock
    // is advanced to just before the deadline.
    //
    // This only discriminates because the fake client takes real (fake) time
    // AND honours the abort signal. With an instantly-resolving fake it was
    // vacuous — the service clears its timer in `finally` before any test can
    // advance the clock, so shortening the timeout to 1ms (every production
    // query aborted) still passed. Verified by mutation: with the latency in
    // place, that same 1ms mutant now fails here.
    vi.useFakeTimers();
    try {
      const ch = fakeCh();
      const pending = getAppViews({ ...baseArgs, ch: asCh(ch) });

      await vi.advanceTimersByTimeAsync(VIEWS_QUERY_TIMEOUT_SECONDS * 1000 - 1);

      const views = await pending;
      expect(views.unavailable).toBeUndefined();
      expect(views.count).toBe(124);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('getAppViews — query construction', () => {
  it('binds every value through query_params instead of interpolating', async () => {
    const ch = fakeCh();
    await getAppViews({ ...baseArgs, ch: asCh(ch) });

    expect(ch.calls.length).toBeGreaterThan(0);
    for (const call of ch.calls) {
      // The placeholder is present...
      expect(call.query).toContain('{appBlockIds:Array(String)}');
      // ...and the literal id never appears in the SQL text. This is the
      // injection guard: `$query` would have formatted it verbatim.
      expect(call.query).not.toContain('apb_one');
      expect(call.query_params.appBlockIds).toEqual(IDS);
      expect(call.query_params.from).toBe('2026-07-01 00:00:00');
      expect(call.query_params.to).toBe('2026-07-31 23:59:59');
    }
  });

  /**
   * 🔴 Pin the WHOLE normalised WHERE clause, not fragments of it.
   *
   * This clause is the only thing that applies tenant isolation to the read.
   * With per-fragment `toContain` assertions, an adversarial sweep flipped
   * `AND` → `OR` (id filter becomes a no-op — every author's impressions) and
   * `IN` → `NOT IN` (every OTHER author's impressions) and BOTH mutants
   * SURVIVED a fully green suite, because each fragment it looked for was
   * still present. Substring matching cannot see boolean structure or
   * polarity; only the whole statement can.
   *
   * The trade is explicit: a cosmetic reformat of the clause fails this test.
   * That is correct — reformatting the one predicate enforcing isolation
   * should require someone to look at it.
   */
  it('pins the ENTIRE isolation predicate, structure and polarity included', async () => {
    const ch = fakeCh();
    await getAppViews({ ...baseArgs, ch: asCh(ch) });

    const normalise = (s: string) => s.replace(/\s+/g, ' ').trim();
    const where = normalise(
      `WHERE appBlockId IN {appBlockIds:Array(String)}
       AND createdDate >= toDate({from:DateTime})
       AND createdDate <= toDate({to:DateTime})
       AND time >= {from:DateTime}
       AND time <= {to:DateTime}`
    );

    expect(ch.calls.length).toBeGreaterThan(0);
    for (const call of ch.calls) {
      const normalised = normalise(call.query);
      expect(normalised).toContain(where);
      // 🔴 Ban comment markers across the WHOLE query, not just the predicate.
      // A commented-out line keeps the TEXT present while killing the code, so
      // neither the clause match above nor any aggregation test can see it —
      // the fake client never executes SQL, so it returns the fixture whatever
      // the SELECT list says.
      //
      // This was briefly scoped to the predicate to leave room for a
      // ClickHouse query-tag comment. That was a hypothetical need (no such
      // tag exists here) paid for with a real regression: with the narrower
      // check, commenting out `uniqExactIf(ip, isAnon = 1) AS anonViewers` and
      // rebinding it to `0` — in the SELECT list, above the WHERE — SURVIVED,
      // silently dropping every anonymous viewer from `uniqueViewers`. If a
      // query tag is ever wanted, widen this deliberately to allow exactly one
      // leading `/* … */` and keep the `--` ban absolute.
      expect(normalised).not.toMatch(/--|\/\*/);
    }
  });

  it('separates anonymous from authenticated viewers in the rollup', async () => {
    const ch = fakeCh();
    await getAppViews({ ...baseArgs, ch: asCh(ch) });

    const rollup = ch.calls.find((c) => !c.query.includes('bucketTs'));
    expect(rollup?.query).toContain('uniqExactIf(userId, isAnon = 0)');
    expect(rollup?.query).toContain('uniqExactIf(ip, isAnon = 1)');
    // Never dedup on blockInstanceId — it is per-placement, ~1:1 with the app.
    expect(rollup?.query).not.toContain('blockInstanceId');
  });
});

describe('getAppViews — the opt-in loads series', () => {
  /** A fake that answers the series query with buckets and the rollup with totals. */
  function seriesCh(opts?: { seriesThrows?: boolean }) {
    const calls: ChCall[] = [];
    return {
      calls,
      query: vi.fn(async (arg: ChCall) => {
        calls.push({ query: arg.query, query_params: arg.query_params });
        if (/GROUP BY bucket/.test(arg.query)) {
          if (opts?.seriesThrows) throw new Error('series exploded');
          return {
            json: async () => [
              { bucket: '2026-11-09', value: '17' },
              { bucket: '2026-11-10', value: 5 },
            ],
          };
        }
        return {
          json: async () => [
            { impressions: 22, authedViewers: 6, anonViewers: 2, anonImpressions: 8 },
          ],
        };
      }),
    };
  }

  it('is NOT read unless asked for — the fan-out path still costs one query', async () => {
    const ch = seriesCh();
    const views = await getAppViews({ ...baseArgs, ch: asCh(ch as unknown as FakeCh) });
    expect(ch.calls).toHaveLength(1);
    expect('series' in views).toBe(false);
  });

  it('when asked: daily buckets as ISO midnights, totals untouched', async () => {
    const ch = seriesCh();
    const views = await getAppViews({
      ...baseArgs,
      series: { granularity: 'day' },
      ch: asCh(ch as unknown as FakeCh),
    });
    expect(ch.calls).toHaveLength(2);
    expect(views.series).toEqual([
      { bucket: '2026-11-09T00:00:00.000Z', value: 17 },
      { bucket: '2026-11-10T00:00:00.000Z', value: 5 },
    ]);
    expect(views.count).toBe(22);
    expect(views.unavailable).toBeUndefined();
    const seriesCall = ch.calls.find((c) => /GROUP BY bucket/.test(c.query));
    expect(seriesCall?.query).toContain(CLICKHOUSE_UTC_TIME_BUCKET.day);
  });

  it('weeks start on MONDAY, like the Postgres series on the same chart', async () => {
    const ch = seriesCh();
    await getAppViews({
      ...baseArgs,
      series: { granularity: 'week' },
      ch: asCh(ch as unknown as FakeCh),
    });
    const seriesCall = ch.calls.find((c) => /GROUP BY bucket/.test(c.query));
    // Monday parity: the loads line must bucket weeks like the Postgres runs/installs lines.
    expect(seriesCall?.query).toContain(CLICKHOUSE_UTC_TIME_BUCKET.week);
  });

  it('the series query carries the SAME isolation predicate and bound params', async () => {
    const ch = seriesCh();
    await getAppViews({
      ...baseArgs,
      series: { granularity: 'day' },
      ch: asCh(ch as unknown as FakeCh),
    });
    const normalise = (s: string) => s.replace(/\s+/g, ' ').trim();
    const seriesCall = ch.calls.find((c) => /GROUP BY bucket/.test(c.query));
    expect(normalise(seriesCall!.query)).toContain(
      'WHERE appBlockId IN {appBlockIds:Array(String)} AND createdDate >= toDate({from:DateTime}) ' +
        'AND createdDate <= toDate({to:DateTime}) AND time >= {from:DateTime} AND time <= {to:DateTime}'
    );
    expect(seriesCall!.query_params.appBlockIds).toEqual(IDS);
  });

  it('a failed series read leaves the totals MEASURED and the series ABSENT', async () => {
    // Absent, not [] — an empty array would chart as "no loads", a fabricated zero.
    const ch = seriesCh({ seriesThrows: true });
    const views = await getAppViews({
      ...baseArgs,
      series: { granularity: 'day' },
      ch: asCh(ch as unknown as FakeCh),
    });
    expect(views.count).toBe(22);
    expect(views.unavailable).toBeUndefined();
    expect('series' in views).toBe(false);
  });
});
