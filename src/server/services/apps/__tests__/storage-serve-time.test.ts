import { describe, expect, it } from 'vitest';
import type { ServedChain } from '~/server/services/apps/doc-store-schema-major';
import {
  createServeAtCurrentMajor,
  SERVE_LOG_INTERVAL_MS,
  servedBody,
  type ServeLogEvent,
} from '~/server/services/apps/storage-serve-time';
import { applyMajorChain } from '~/server/services/apps/storage-schema-majors';

/**
 * The serve-time reader's one rule (`servedBody`): a stored body carried from its stamp to the
 * collection's current major, or served as stored, never a throw. Expected bodies are literals.
 * The chain: @v1 {name, legacy, stars} → @v2 rename name → title, remove legacy → @v3 default
 * status 'draft'. Current major 3.
 */

const obj = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...extra,
});

const CHAIN: ServedChain = {
  current: 3,
  majors: [
    obj({ name: {}, legacy: {}, stars: {} }, { additionalProperties: false }),
    obj({ title: {}, stars: {} }, { additionalProperties: false }),
    obj(
      { title: {}, stars: {}, status: {} },
      { additionalProperties: false, required: ['status'] }
    ),
  ],
  migrations: [
    null,
    [
      { op: 'rename', from: '/name', to: '/title' },
      { op: 'remove', path: '/legacy' },
    ],
    [{ op: 'default', path: '/status', value: 'draft' }],
  ],
};
const V1 = { name: 'Fern', legacy: 'x-91', stars: 4 };

describe('servedBody', () => {
  it('🔴 a body stamped with an older major is carried to the current one', () => {
    expect(servedBody(CHAIN, V1, 1)).toEqual({
      data: { title: 'Fern', stars: 4, status: 'draft' },
      outcome: 'migrated',
    });
    expect(servedBody(CHAIN, { title: 'Moss', stars: 2 }, 2)).toEqual({
      data: { title: 'Moss', stars: 2, status: 'draft' },
      outcome: 'migrated',
    });
  });

  it('a body at the current major, and an unstamped one, are served as stored', () => {
    const v3 = { title: 'Ivy', stars: 5, status: 'live' };
    expect(servedBody(CHAIN, v3, 3)).toEqual({ data: v3, outcome: 'current' });
    // Unstamped: as stored, the shape every read served before this flag (the backfill stamps it).
    expect(servedBody(CHAIN, V1, null)).toEqual({
      data: V1,
      outcome: 'unstamped',
    });
  });

  it('🔴 a stamp ABOVE the current major (a late hold restored the prior manifest) is served as stored, never thrown', () => {
    // Positive control: this is exactly the input `applyMajorChain` refuses.
    expect(() => applyMajorChain(CHAIN, V1, 4, 3)).toThrow(RangeError);
    const v4 = { title: 'Oak', stars: 1, status: 'live', extra: 'w-7' };
    expect(servedBody(CHAIN, v4, 4)).toEqual({
      data: v4,
      outcome: 'stamp_ahead',
    });
  });

  it.each([0, -2, 2.5, Number.NaN])(
    'a stamp that is no major (%s) is served as stored',
    (stamp) => {
      expect(servedBody(CHAIN, V1, stamp)).toEqual({
        data: V1,
        outcome: 'stamp_invalid',
      });
    }
  );

  it('a chain that throws is served as stored', () => {
    // A current major past the derived majors: `applyMajorChain` refuses `to > count`.
    const broken: ServedChain = { ...CHAIN, current: 6 };
    expect(servedBody(broken, V1, 1)).toEqual({
      data: V1,
      outcome: 'chain_failed',
    });
  });

  it('🔴 a document the erase purge rewrote (stamp kept, field gone) is served as the unpurged one is', () => {
    const purged = { name: 'Fern', stars: 4 };
    expect(servedBody(CHAIN, purged, 1).data).toEqual({ title: 'Fern', stars: 4, status: 'draft' });
    expect(servedBody(CHAIN, purged, 1).data).toEqual(servedBody(CHAIN, V1, 1).data);
  });

  it('never changes the stored body', () => {
    const stored = { ...V1 };
    servedBody(CHAIN, stored, 1);
    expect(stored).toEqual({ name: 'Fern', legacy: 'x-91', stars: 4 });
  });
});

const AT = { appBlockId: 'ab_SERVE_7301', collection: 'cards' };

describe('createServeAtCurrentMajor', () => {
  it('serves the body and logs only the anomalies, at most once a minute per (app, collection, event)', () => {
    const lines: ServeLogEvent[] = [];
    let t = 1_700_000_000_000;
    const serve = createServeAtCurrentMajor({ log: (e) => lines.push(e), now: () => t })(CHAIN, AT);

    expect(serve.body(V1, 1)).toEqual({ title: 'Fern', stars: 4, status: 'draft' });
    expect(serve.body(V1, null)).toEqual(V1);
    expect(lines).toEqual([]);

    const v5 = { title: 'Elm', stars: 3, status: 'live' };
    expect(serve.body(v5, 5)).toEqual(v5);
    expect(serve.body(v5, 5)).toEqual(v5);
    expect(serve.body(v5, 5)).toEqual(v5);
    t += SERVE_LOG_INTERVAL_MS;
    expect(serve.body(v5, 5)).toEqual(v5);
    expect(lines).toEqual([
      { ...AT, event: 'stamp_ahead', stamp: 5, current: 3, count: 1 },
      // The two suppressed in the minute, then this one.
      { ...AT, event: 'stamp_ahead', stamp: 5, current: 3, count: 3 },
    ]);
  });

  it('🔴 a carried body past the stored cap is served and logged; it is sized only when its line would be written', () => {
    const lines: ServeLogEvent[] = [];
    let t = 1_800_000_000_000;
    let measured = 0;
    const big: ServedChain = {
      current: 2,
      majors: [obj({ blob: {} }), obj({ blob: {}, pad: {} })],
      migrations: [null, [{ op: 'default', path: '/pad', value: 'p'.repeat(1000) }]],
    };
    const serve = createServeAtCurrentMajor({
      log: (e) => lines.push(e),
      now: () => t,
      measure: (data) => {
        measured += 1;
        return JSON.stringify(data).length;
      },
    })(big, AT);
    // 65,000 bytes stored, + a 1,000-byte default: over DOC_STORE_BOUNDS.docBytes only once served.
    const stored = { blob: 'b'.repeat(65_000) };
    expect(Object.keys(serve.body(stored, 1))).toEqual(['blob', 'pad']);
    expect(Object.keys(serve.body(stored, 1))).toEqual(['blob', 'pad']);
    expect(measured).toBe(1);
    t += SERVE_LOG_INTERVAL_MS;
    serve.body(stored, 1);
    expect(measured).toBe(2);
    expect(lines).toEqual([
      { ...AT, event: 'oversized', stamp: 1, current: 2, count: 1 },
      { ...AT, event: 'oversized', stamp: 1, current: 2, count: 1 },
    ]);
    // Control: a small carried body is measured and not logged.
    t += SERVE_LOG_INTERVAL_MS;
    serve.body({ blob: 'b' }, 1);
    expect(measured).toBe(3);
    expect(lines).toHaveLength(2);
  });
});
