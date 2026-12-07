import { describe, expect, it } from 'vitest';
import { Registry } from 'prom-client';
import type { Principal } from '~/server/registry-adapter/auth';
import { ANONYMOUS_AUDIENCE } from '~/server/registry-adapter/audience';
import { createDocFeed } from '~/server/registry-adapter/doc-feed';
import { composeAdapter } from '~/server/registry-adapter/doc-streams';
import { createPrivateDocFeed, parsePrivateRelays } from '~/server/registry-adapter/private-feed';
import type { PrivateFeedStep } from '~/server/registry-adapter/private-feed-timing';
import {
  PRIVATE_FEED_STEPS,
  createPrivateFeedTimingMetrics,
  privateFeedTiming,
} from '~/server/registry-adapter/private-feed-timing';
import type { Adapter, StreamEvent } from '~/server/registry-adapter/protocol';
import { createSubscriber } from '~/server/registry-adapter/subscription';
import type { CollectionReadDecision } from '~/server/services/apps/data-read-grant';
import type { PrivateFeedDocument } from '~/server/services/apps/doc-store';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { createMemorySnapshotStore } from '../../../../scripts/registry-adapter-fixture/fixture-source';

/**
 * TIME TO LIVE of a private stream (`private-feed-timing.ts`), through the real subscriber, the
 * composed adapter and the private feed, over fakes that each advance one manual clock by a cost
 * of their own. Every cost is distinct, so each step's observed duration names which reads it
 * covered: a step that swallowed, or lost, a neighbour's read sums to a different number.
 */

const USER = 6143;
const CLIENT = 'oc-tm-8e21';
const RELAY = 'relay-tm-3f90';
const APP_ID = 'apb_tm_4417';
const SLUG = 'diary-tm-7702';
const SCHEMA = `urn:schema:apps.civitai.com:${SLUG}/pages@v1`;

/** What each fake costs, ms; pairwise distinct. */
const COST = {
  resolve: 3,
  decide: 11,
  head: 17,
  versions: 29,
  documents: 41,
  put: 53,
  get: 67,
  touch: 71,
  upsertSend: 5,
  liveSend: 7,
  progressSend: 13,
};

/** A histogram value's series name (`_count`, `_sum`, `_bucket`), which `MetricValue` does not type. */
const nameOf = (v: object) => (v as { metricName?: string }).metricName ?? '';

const docs = (n: number): PrivateFeedDocument[] =>
  Array.from({ length: n }, (_, i) => ({
    key: `k-${i}`,
    recordId: `0f1e2d3c-4b5a-4968-8776-${String(i).padStart(12, '0')}`,
    version: i + 1,
    seq: i + 1,
    data: { t: `body-${i}` },
  }));

function harness(opts: {
  slowMs: number;
  docCount: number;
  polls?: number;
  /** false: the catalog resolves no private stream, so the subscription goes to the public feed. */
  resolvesPrivate?: boolean;
  /** The consumer goes away while the subscriber sends this snapshot upsert (1-based). */
  abortAtUpsert?: number;
  /** The snapshot store's write fails. */
  failPut?: boolean;
}) {
  let t = 10_000;
  const clock = () => t;
  const lines: string[] = [];
  const registry = new Registry();
  const histogram = createPrivateFeedTimingMetrics(registry);
  const rows = docs(opts.docCount);
  const mem = createMemorySnapshotStore();
  let abort = new AbortController();
  let sleeps = 0;
  const pollsBeforeAbort = opts.polls ?? 1;

  const privateDocs = createPrivateDocFeed({
    relays: parsePrivateRelays(RELAY),
    onReadHooked: () => undefined,
    source: {
      head: async () => {
        t += COST.head;
        return 9;
      },
      versions: async (_a, _c, _u, after) => {
        t += COST.versions;
        return after === '' ? rows.map(({ data: _d, ...v }) => v) : [];
      },
      documents: async (_a, _c, _u, after) => {
        t += COST.documents;
        return after === '' ? rows : [];
      },
    },
    resolve: async () => {
      t += COST.resolve;
      if (opts.resolvesPrivate === false) return null;
      return {
        appId: APP_ID,
        slug: SLUG,
        collection: 'pages',
        family: [{ urn: SCHEMA, body: { type: 'object' } }],
        currentMajor: 1,
      };
    },
    decide: async () => {
      t += COST.decide;
      return {
        ok: true,
        basis: 'own',
        source: {
          id: APP_ID,
          appId: 'app-tm',
          manifest: {},
          updatedAt: null,
          collections: new Map([['pages', { visibility: 'private' }]]),
        },
      } as unknown as CollectionReadDecision;
    },
    runGateReadable: async () => true,
    instanceRevoked: async () => false,
    store: {
      get: async (d) => {
        t += COST.get;
        return mem.get(d);
      },
      put: async (d, v, s) => {
        t += COST.put;
        if (opts.failPut) throw new Error('store write failed');
        return mem.put(d, v, s);
      },
      touch: async (d, s) => {
        t += COST.touch;
        return mem.touch(d, s);
      },
    },
    pollMs: 60_000,
    sleep: async () => {
      sleeps += 1;
      if (sleeps >= pollsBeforeAbort) abort.abort();
    },
    timing: { ...privateFeedTiming(histogram, (l) => lines.push(l), opts.slowMs), clock },
  });
  const publicDocs = createDocFeed({
    source: {
      head: async () => 0,
      changes: async () => ({ docs: [], tombs: [] }),
      documents: async () => [],
      witness: async () => ({ docSeq: null, tombSeq: null }),
    },
    resolve: async () => null,
    store: createMemorySnapshotStore(),
    pollMs: 60_000,
    // The public feed's poll ends the subscription as the private feed's does.
    sleep: async () => abort.abort(),
  });
  const entities: Adapter = {
    namespace: 'apps.civitai.com',
    serves: () => false,
    snapshot: async () => ({ cursor: '', entities: [] }),
    changes: async () => {
      throw new Error('the entity streams are not under test');
    },
  };
  const subscribe = createSubscriber(composeAdapter(entities, publicDocs, privateDocs));
  const principal: Principal = {
    subject: `user:${USER}/client:${CLIENT}`,
    clientId: CLIENT,
    actor: RELAY,
    token: {
      userId: USER,
      clientId: CLIENT,
      scope: TokenScope.AppsRead | TokenScope.AppDataRead,
      actor: RELAY,
    },
    audience: ANONYMOUS_AUDIENCE,
    expiresAt: null,
    recheck: null,
  };
  const events: StreamEvent[] = [];
  /** One subscription, from `cursor` when given; it ends at its `pollsBeforeAbort`th sleep. */
  const run = (meta?: Record<string, unknown>, cursor?: string) => {
    abort = new AbortController();
    sleeps = 0;
    let upserts = 0;
    const sink = {
      signal: abort.signal,
      async send(event: StreamEvent) {
        events.push(event);
        if (event.type === 'upsert') {
          t += COST.upsertSend;
          if (++upserts === opts.abortAtUpsert) abort.abort();
        }
        if (event.type === 'live') t += COST.liveSend;
        if (event.type === 'progress') t += COST.progressSend;
      },
    };
    return subscribe(
      { schema: SCHEMA, urns: [], ...(meta ? { meta } : {}), ...(cursor ? { cursor } : {}) },
      sink,
      principal
    );
  };
  /** The cursor the last `live` carried. */
  const liveCursor = () => {
    const live = events.filter((e) => e.type === 'live').pop();
    if (!live || !('cursor' in live)) throw new Error('no live event');
    return live.cursor;
  };
  /** A document written since: the next poll's read digest moves. */
  const addDoc = () => rows.push(...docs(rows.length + 1).slice(rows.length));
  /** Forget what was observed so far, as a fresh process would. */
  const reset = () => {
    registry.resetMetrics();
    lines.length = 0;
    events.length = 0;
  };

  /** Per step: [observations, summed ms], from the registry's own exposition. */
  const observed = async () => {
    const metric = await registry
      .getSingleMetric('registry_adapter_private_feed_step_seconds')!
      .get();
    const out = new Map<string, [number, number]>();
    for (const v of metric.values) {
      const step = String(v.labels.step);
      const [n, sum] = out.get(step) ?? [0, 0];
      if (nameOf(v).endsWith('_count')) out.set(step, [v.value, sum]);
      if (nameOf(v).endsWith('_sum')) out.set(step, [n, Math.round(v.value * 1000)]);
    }
    return out;
  };
  /** The time-to-live histogram for `outcome`: [observations, summed ms]. */
  const total = async (outcome = 'live') => {
    const metric = await registry
      .getSingleMetric('registry_adapter_private_feed_time_to_live_seconds')!
      .get();
    const of = metric.values.filter((v) => v.labels.outcome === outcome);
    const count = of.find((v) => nameOf(v).endsWith('_count'))?.value ?? 0;
    const sum = of.find((v) => nameOf(v).endsWith('_sum'))?.value ?? 0;
    return [count, Math.round(sum * 1000)];
  };
  /** Every outcome the time-to-live histogram has a series for. */
  const outcomes = async () => {
    const metric = await registry
      .getSingleMetric('registry_adapter_private_feed_time_to_live_seconds')!
      .get();
    return [...new Set(metric.values.map((v) => String(v.labels.outcome)))].sort();
  };
  return { run, lines, events, observed, total, outcomes, liveCursor, addDoc, reset };
}

// A snapshot of three documents, asking for the sync, so its first poll sends one `progress`.
// route 3 · resolve 3+3 · decide 11+11 · head 17+17 · versions 29+29 · documents 41 (the second
// advance's read digest is unchanged, so it reads no documents) · build 0 · store_save 53 ·
// store_load 67+71 · entities_send 3×5 · live_send 7 · first_poll 13 = 390.
const SNAPSHOT_TOTAL = 390;
const SNAPSHOT_STEPS: Array<[PrivateFeedStep, number, number]> = [
  ['route', 1, 3],
  ['resolve', 2, 6],
  ['decide', 2, 22],
  ['head', 2, 34],
  ['versions', 2, 58],
  ['documents', 1, 41],
  ['build', 1, 0],
  ['store_save', 1, 53],
  ['store_load', 2, 138],
  ['entities_send', 1, 15],
  ['live_send', 1, 7],
  ['first_poll', 1, 13],
];

describe('private stream time to live', () => {
  it('observes every step of a snapshot subscription, and its total once', async () => {
    const h = harness({ slowMs: 10_000, docCount: 3 });
    await h.run({ sync: 1 });
    // The harness reached the live stream: three upserts, live, the sync's progress.
    expect(h.events.map((e) => e.type)).toEqual(['upsert', 'upsert', 'upsert', 'live', 'progress']);
    const seen = await h.observed();
    expect([...seen.entries()].sort()).toEqual(
      SNAPSHOT_STEPS.map(([s, n, ms]) => [s, [n, ms]]).sort()
    );
    // The steps that never ran here (no block token, no refusal) have no series.
    expect(seen.has('revoked')).toBe(false);
    expect(seen.has('run_gate')).toBe(false);
    expect(PRIVATE_FEED_STEPS).toEqual(expect.arrayContaining(SNAPSHOT_STEPS.map(([s]) => s)));
    // The whole time to live is its own histogram, observed once.
    expect(await h.total()).toEqual([1, SNAPSHOT_TOTAL]);
  });

  it('logs one line of step durations when the time to live is above the threshold', async () => {
    const h = harness({ slowMs: SNAPSHOT_TOTAL - 1, docCount: 3 });
    await h.run({ sync: 1 });
    expect(h.lines).toEqual([
      'registry-adapter: slow private stream: mode=snapshot outcome=live elapsed_ms=390 entities=3 route=3 resolve=6 decide=22 head=34 versions=58 documents=41 build=0 store_save=53 store_load=138 entities_send=15 live_send=7 first_poll=13',
    ]);
  });

  it('logs nothing at or below the threshold', async () => {
    const h = harness({ slowMs: SNAPSHOT_TOTAL, docCount: 3 });
    await h.run({ sync: 1 });
    expect(h.lines).toEqual([]);
    // It was timed all the same.
    expect(await h.total()).toEqual([1, SNAPSHOT_TOTAL]);
  });

  it('times only until live: a later poll observes nothing', async () => {
    const h = harness({ slowMs: 10_000, docCount: 3, polls: 3 });
    await h.run({ sync: 1 });
    const seen = await h.observed();
    // Two more polls ran (each a resolve, decide, head and versions), none of them observed.
    expect(seen.get('resolve')).toEqual([2, 6]);
    expect(seen.get('versions')).toEqual([2, 58]);
    expect(await h.total()).toEqual([1, SNAPSHOT_TOTAL]);
  });

  it('times an empty stream too, with no entities sent', async () => {
    const h = harness({ slowMs: 0, docCount: 0 });
    await h.run();
    // route 3 · resolve 6 · decide 22 · head 34 · versions 58 · documents 41 · store_save 53 ·
    // store_load 138 · entities_send 0 · live_send 7 · first_poll 0 = 362.
    expect(h.lines).toEqual([
      'registry-adapter: slow private stream: mode=snapshot outcome=live elapsed_ms=362 entities=0 route=3 resolve=6 decide=22 head=34 versions=58 documents=41 build=0 store_save=53 store_load=138 entities_send=0 live_send=7 first_poll=0',
    ]);
  });

  it('times a resume from its changes, with no route and no snapshot send', async () => {
    const h = harness({ slowMs: 0, docCount: 3 });
    await h.run({ sync: 1 });
    const cursor = h.liveCursor();
    h.reset();
    h.addDoc();
    await h.run({ sync: 1 }, cursor);
    // The first poll's change, then its sync.
    expect(h.events.map((e) => e.type)).toEqual(['live', 'upsert', 'progress']);
    // store_load 67+71 · resolve 3 · decide 11 · head 17 · versions 29 · documents 41 (the read
    // digest moved) · build 0 · live_send 7 · first_poll: store_save 53 + one upsert 5 + the
    // progress 13 = 71 · total 317.
    expect(h.lines).toEqual([
      'registry-adapter: slow private stream: mode=resume outcome=live elapsed_ms=317 entities=4 resolve=3 decide=11 head=17 versions=29 documents=41 build=0 store_save=53 store_load=138 live_send=7 first_poll=71',
    ]);
    const seen = await h.observed();
    expect(seen.has('route')).toBe(false);
    expect(seen.has('entities_send')).toBe(false);
    expect(seen.get('store_save')).toEqual([1, 53]);
    expect(await h.total()).toEqual([1, 317]);
  });

  it('times nothing for a stream that does not resolve as private', async () => {
    const h = harness({ slowMs: 0, docCount: 3, resolvesPrivate: false });
    await h.run();
    // The public feed answered it: nothing of the private feed's timing moved.
    expect(h.events.map((e) => e.type)).toEqual(['live']);
    expect([...(await h.observed()).keys()]).toEqual([]);
    expect(await h.outcomes()).toEqual([]);
    expect(h.lines).toEqual([]);
  });

  // Aborted while the subscriber sends the second of three snapshot upserts: route 3 · resolve 3 ·
  // decide 11 · head 17 · versions 29 · documents 41 · build 0 · store_save 53 · entities_send
  // 2×5 (the send in progress, for the time it ran) = 167.
  const ABORTED_TOTAL = 167;

  it('finishes a subscription aborted before live, and logs it above the threshold', async () => {
    const h = harness({ slowMs: ABORTED_TOTAL - 1, docCount: 3, abortAtUpsert: 2 });
    await h.run({ sync: 1 });
    expect(h.events.map((e) => e.type)).toEqual(['upsert', 'upsert']);
    expect(h.lines).toEqual([
      'registry-adapter: slow private stream: mode=snapshot outcome=aborted elapsed_ms=167 entities=3 route=3 resolve=3 decide=11 head=17 versions=29 documents=41 build=0 store_save=53 entities_send=10',
    ]);
    const seen = await h.observed();
    expect(seen.get('entities_send')).toEqual([1, 10]);
    expect(seen.get('resolve')).toEqual([1, 3]);
    expect(seen.has('live_send')).toBe(false);
    expect(seen.has('first_poll')).toBe(false);
    expect(await h.outcomes()).toEqual(['aborted']);
    expect(await h.total('aborted')).toEqual([1, ABORTED_TOTAL]);
  });

  it('logs nothing for an aborted subscription at or below the threshold', async () => {
    const h = harness({ slowMs: ABORTED_TOTAL, docCount: 3, abortAtUpsert: 2 });
    await h.run({ sync: 1 });
    expect(h.lines).toEqual([]);
    // Its completed steps and its whole time are observed all the same.
    expect((await h.observed()).get('store_save')).toEqual([1, 53]);
    expect(await h.total('aborted')).toEqual([1, ABORTED_TOTAL]);
  });

  it('finishes a subscription whose step threw before live as an error', async () => {
    const h = harness({ slowMs: 0, docCount: 3, failPut: true });
    await expect(h.run()).rejects.toMatchObject({ code: 'unavailable' });
    // route 3 · resolve 3 · decide 11 · head 17 · versions 29 · documents 41 · build 0 · the
    // failed store_save 53 = 157.
    expect(h.lines).toEqual([
      'registry-adapter: slow private stream: mode=snapshot outcome=error elapsed_ms=157 entities=0 route=3 resolve=3 decide=11 head=17 versions=29 documents=41 build=0 store_save=53',
    ]);
    expect(await h.outcomes()).toEqual(['error']);
  });
});
