import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.ts';
import {
  BACKSTOP_MS,
  MAX_READ_BODY_BYTES,
  MAX_READ_DOCS,
  MAX_READ_OUTPUT_BYTES,
  MAX_READ_RESPONSE_BYTES,
  REMIX_QUARANTINE_MS,
  SIG_HEADER,
  SIG_SKEW_SECONDS,
  TIMEOUT_MAX_MS,
  readBudgetMs,
  readHostAllowanceMs,
} from '../limits.ts';
import { createMetrics } from '../metrics.ts';
import type { Metrics } from '../metrics.ts';
import { HookPool } from '../pool.ts';
import type { ReadDoc } from '../contract.ts';
import {
  SECRET,
  checkBody,
  hmac,
  manyKeyBody,
  readBody,
  readDoc,
  sha256,
} from '../test-support/fixtures.ts';

/** `POST /v1/read` through the real Fastify app and the real worker pool. */

const PASS = 'export default function read(d) { return { body: d.body }; }';
// A native intrinsic that never polls the interrupt: only the backstop stops it.
const OUTRUNS =
  'export default function read() { const a = []; a.length = 2 ** 32 - 1; a.includes(1); return { hide: true }; }';

let pool: HookPool;
let metrics: Metrics;
let app: FastifyInstance;

beforeAll(async () => {
  metrics = createMetrics();
  pool = await HookPool.start({ size: 2 });
  metrics.attachPool(pool);
  app = buildApp({ secret: SECRET, mode: 'read', pool, metrics });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.close();
});

function postTo(
  a: FastifyInstance,
  url: string,
  body: string,
  sig: string | null = hmac(SECRET, body)
) {
  return a.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json', ...(sig === null ? {} : { [SIG_HEADER]: sig }) },
    payload: body,
  });
}
const post = (body: string, sig?: string | null) => postTo(app, '/v1/read', body, sig);
const read = async (source: string, opts: Parameters<typeof readBody>[1] = {}) => {
  const res = await post(JSON.stringify(readBody(source, opts)));
  expect(res.statusCode).toBe(200);
  return res.json() as { result: Record<string, unknown>; elapsedMs: number; req: string };
};

async function metricValue(
  m: Metrics,
  name: string,
  labels: Record<string, string> = {}
): Promise<number> {
  const found = (await m.registry.getMetricsAsJSON()).find((x) => x.name === name);
  return (found?.values ?? [])
    .filter((x) =>
      Object.entries(labels).every(([k, val]) => (x.labels as Record<string, unknown>)[k] === val)
    )
    .reduce((n, x) => n + Number(x.value), 0);
}

describe('POST /v1/read: results', () => {
  it('serves a full transform per document, in order with each key echoed, signed and bound to the request', async () => {
    const source = `export default function read(d) {
      return { body: { key: d.key, n: d.body.n, version: d.version, author: d.author, viewer: d.viewer.userId,
        op: d.op, collection: d.collection, app: d.app.blockId, from: d.from, createdAt: d.createdAt,
        updatedAt: d.updatedAt, hasParent: "parent" in d } };
    }`;
    const docs = [readDoc(4), readDoc(9), readDoc(2)];
    const body = JSON.stringify(readBody(source, { docs }));
    const res = await post(body);
    expect(res.statusCode).toBe(200);
    expect(res.headers[SIG_HEADER]).toBe(hmac(SECRET, res.body));
    expect(res.headers[SIG_HEADER]).not.toBe(hmac(`${SECRET}x`, res.body));
    const json = res.json();
    expect(json.req).toBe(sha256(body));
    expect(Math.abs(json.ts - Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(2);
    expect(json.result).toEqual({
      kind: 'docs',
      docs: docs.map((d) => ({
        key: d.key,
        body: {
          key: d.key,
          n: (d.body as { n: number }).n,
          version: d.version,
          author: d.author,
          viewer: 5151,
          op: 'read',
          collection: 'notes',
          app: 'app-read-demo',
          from: null,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
          hasParent: false,
        },
      })),
    });
  });

  it('passes parent through when sent (a string or null), and a null viewer', async () => {
    const source =
      'export default function read(d) { return { body: { parent: d.parent, viewer: d.viewer.userId } }; }';
    const docs = [readDoc(1, { parent: 'p-77' }), readDoc(2, { parent: null })];
    const { result } = await read(source, { docs, input: { viewer: { userId: null } } });
    expect(result).toEqual({
      kind: 'docs',
      docs: [
        { key: docs[0].key, body: { parent: 'p-77', viewer: null } },
        { key: docs[1].key, body: { parent: null, viewer: null } },
      ],
    });
  });

  it('hides a document the hook hides, with no cause, and serves the rest', async () => {
    const source =
      'export default function read(d) { return d.body.n % 2 ? { hide: true } : { body: { n: d.body.n } }; }';
    const docs = [readDoc(1), readDoc(2), readDoc(3), readDoc(4)];
    const { result } = await read(source, { docs });
    expect(result).toEqual({
      kind: 'docs',
      docs: [
        { key: docs[0].key, hide: true },
        { key: docs[1].key, body: { n: 2 } },
        { key: docs[2].key, hide: true },
        { key: docs[3].key, body: { n: 4 } },
      ],
    });
  });

  it('a throw on one document hides that document only (cause error)', async () => {
    const source =
      'export default function read(d) { if (d.body.n === 2) throw new Error("no"); return { body: { n: d.body.n } }; }';
    const docs = [readDoc(1), readDoc(2), readDoc(3)];
    const { result } = await read(source, { docs });
    expect(result).toEqual({
      kind: 'docs',
      docs: [
        { key: docs[0].key, body: { n: 1 } },
        { key: docs[1].key, hide: true, cause: 'error' },
        { key: docs[2].key, body: { n: 3 } },
      ],
    });
  });

  it('module state carries between documents of ONE page', async () => {
    const source =
      'let last = null; export default function read(d) { const seen = last; last = d.key; return { body: { seen } }; }';
    const docs = [readDoc(1), readDoc(2)];
    const { result } = await read(source, { docs });
    expect(result).toEqual({
      kind: 'docs',
      docs: [
        { key: docs[0].key, body: { seen: null } },
        { key: docs[1].key, body: { seen: docs[0].key } },
      ],
    });
  });
});

describe('POST /v1/read: page faults', () => {
  it('an infinite loop on document 3 faults the whole page with cause timeout, and serves nothing', async () => {
    const docs = [1, 2, 3, 4, 5].map((i) => readDoc(i));
    const source = `export default function read(d) { if (d.key === ${JSON.stringify(
      docs[2].key
    )}) for (;;) {} return { body: d.body }; }`;
    const { result, elapsedMs } = await read(source, { docs, timeoutMs: 10 });
    expect(result).toEqual({
      kind: 'fault',
      cause: 'timeout',
      detail: 'interrupted at the deadline',
    });
    // The author's 10 ms, plus the runner's measured work on documents 1-3 (a fraction of a ms).
    expect(elapsedMs).toBeGreaterThanOrEqual(10);
    expect(elapsedMs).toBeLessThan(10 + BACKSTOP_MS / 2);
  });

  it('defaults the page timeout to 50 ms', async () => {
    const { result, elapsedMs } = await read('export default function read() { for (;;) {} }');
    expect(result).toMatchObject({ kind: 'fault', cause: 'timeout' });
    expect(elapsedMs).toBeGreaterThanOrEqual(50);
    expect(elapsedMs).toBeLessThan(50 + BACKSTOP_MS / 2);
  });

  // Each document's work is one native call that never polls the interrupt (~5-10 ms here), so
  // the interrupt never fires: only the deadline check BETWEEN documents ends the page. Without
  // it the page runs all 100 documents (~0.5-1 s), past the backstop, and answers 423.
  it('a hook whose per-document work is native ends the page as timeout between documents, not at the backstop', async () => {
    const source =
      'export default function read(d) { return { body: { at: "x".repeat(2e6).indexOf("y") } }; }';
    const docs = Array.from({ length: 100 }, (_, i) => readDoc(i));
    const terminated = pool.stats().terminated;
    const res = await post(JSON.stringify(readBody(source, { docs })));
    expect(res.statusCode).toBe(200);
    expect(res.json().result).toEqual({
      kind: 'fault',
      cause: 'timeout',
      detail: 'interrupted at the deadline',
    });
    expect(res.json().elapsedMs).toBeGreaterThanOrEqual(50);
    expect(res.json().elapsedMs).toBeLessThan(50 + BACKSTOP_MS);
    expect(pool.stats().terminated).toBe(terminated);
    // POSITIVE CONTROL: the same hook over three documents is served when the page has the time.
    // At the largest timeoutMs: under the default, three documents' native work can outlast the
    // page on a slow CPU.
    const few = await read(source, { docs: docs.slice(0, 3), timeoutMs: TIMEOUT_MAX_MS });
    expect(few.result).toMatchObject({ kind: 'docs' });
    expect((few.result as { docs: unknown[] }).docs).toEqual(
      docs.slice(0, 3).map((d) => ({ key: d.key, body: { at: -1 } }))
    );
  });

  // Each call takes 20 ms; under a deadline per document every one would fit its 100 ms.
  it('arms ONE deadline for the page, not one per document', async () => {
    const source =
      'export default function read(d) { const t = Date.now(); while (Date.now() - t < 20) {} return { body: {} }; }';
    const docs = Array.from({ length: 10 }, (_, i) => readDoc(i));
    const { result } = await read(source, { docs, timeoutMs: 100 });
    expect(result).toMatchObject({ kind: 'fault', cause: 'timeout' });
    // POSITIVE CONTROL: two of the same documents (40 ms) fit the page's deadline.
    const two = await read(source, { docs: docs.slice(0, 2), timeoutMs: 100 });
    expect(two.result).toMatchObject({ kind: 'docs' });
  });

  // Serialising an output is the author's time; only the output's size earns credit back (a fixed
  // rate per KiB produced, see READ_OUTPUT_MS_PER_KIB). Every page below carries 20+ large
  // (one-string, cheap to parse) documents, so the page's runner allowance is far larger than the
  // time at stake: only the credit model decides.
  const bigCheapDocs = (n: number) =>
    Array.from({ length: n }, (_, i) => readDoc(i, { body: { fill: 'z'.repeat(63 * 1024) } }));

  it('a toJSON that spends the time while the output is serialised is charged to the author', async () => {
    // 4 ms of author code per document, all of it inside serialisation: 80 ms of the author's.
    const source =
      'export default function read() { return { body: { toJSON() { const t = Date.now(); while (Date.now() - t < 4) {} return {}; } } }; }';
    const docs = bigCheapDocs(20);
    const { result } = await read(source, { docs });
    expect(result).toMatchObject({ kind: 'fault', cause: 'timeout' });
    // POSITIVE CONTROL: two of the same documents (8 ms) are served.
    const two = await read(source, { docs: docs.slice(0, 2) });
    expect(two.result).toMatchObject({ kind: 'docs' });
  });

  it('serialising an oversized output is charged to the author', async () => {
    // Built once at module level; each call returns it. Serialising 400 K characters is native (no
    // poll) and far inside the page's runner allowance.
    const source =
      'const S = "x".repeat(4e5); export default function read() { return { body: { s: S } }; }';
    const docs = bigCheapDocs(100);
    const { result } = await read(source, { docs });
    expect(result).toMatchObject({ kind: 'fault', cause: 'timeout' });
    // POSITIVE CONTROL: two of the same documents fit, each hidden as too large.
    const two = await read(source, { docs: docs.slice(0, 2) });
    expect(two.result).toEqual({
      kind: 'docs',
      docs: docs.slice(0, 2).map((d) => ({ key: d.key, hide: true, cause: 'invalid_result' })),
    });
  });

  // Outputs whose serialisation is slow but runs no author code and polls no interrupt. Credit is
  // a fixed rate per KiB of output produced, so each page ends as `timeout` near its deadline
  // rather than being credited for slow serialisation. The 100 large cheap documents give the
  // page a runner allowance far above the bound: only the credit model decides.
  it.each([
    [
      '200,000 keys that are all undefined (serialises to {})',
      'const O = {}; for (let i = 0; i < 2e5; i++) O["k" + i] = undefined; export default function read() { return { body: O }; }',
    ],
    [
      'an object nested 3,000 deep',
      'let N = {}; for (let i = 0; i < 3000; i++) N = { a: N }; export default function read() { return { body: N }; }',
    ],
    [
      'a toJSON whose one heavy call is native (no interrupt poll)',
      'export default function read() { return { body: { toJSON() { return { at: "x".repeat(3e6).indexOf("y") }; } } }; }',
    ],
  ])('an output slow to serialise, %s, is not credited to the page', async (_what, source) => {
    // 150 ms, not the default 50: building 200,000 keys at module level takes tens of ms of the
    // author's clock, and a page that times out while loading would pass vacuously.
    const timeoutMs = 150;
    const docs = bigCheapDocs(100);
    const { result, elapsedMs } = await read(source, { docs, timeoutMs });
    expect(result).toMatchObject({ kind: 'fault', cause: 'timeout' });
    // timeoutMs, plus the cheap documents' measured input work, the per-KiB credit for what the
    // output produced (~15 KiB a document for the nested one, ~0 for the others) and at most one
    // document's overrun. Loose for a loaded runner, yet well under timeoutMs plus the page's
    // allowance, which a measured serialisation credit reaches.
    const bytes = Buffer.byteLength(JSON.stringify(readBody(source, { docs, timeoutMs })));
    const allowance = readHostAllowanceMs(docs.length, bytes);
    expect(elapsedMs).toBeGreaterThanOrEqual(timeoutMs);
    expect(elapsedMs).toBeLessThan(timeoutMs + allowance / 2);
  });

  it.each([
    ['oom', 'new ArrayBuffer(32 * 1024 * 1024);', { cause: 'oom', detail: 'out of memory' }],
    ['stack_overflow', 'const g = (n) => g(n + 1) + 1; g(0);', { cause: 'stack_overflow' }],
  ])('%s on document 2 faults the whole page', async (_what, code, fault) => {
    const docs = [readDoc(1), readDoc(2), readDoc(3)];
    const source = `export default function read(d) { if (d.key === ${JSON.stringify(
      docs[1].key
    )}) { ${code} } return { body: d.body }; }`;
    const { result } = await read(source, { docs });
    expect(result).toMatchObject({ kind: 'fault', ...fault });
    expect(result).not.toHaveProperty('docs');
  });

  it.each([
    ['a syntax error', 'export default function read( {'],
    ['no default export', 'export const read = () => ({ hide: true });'],
    ['a default export that is not a function', 'export default 42;'],
    ['top-level await', 'await null; export default function read() { return { hide: true }; }'],
    ['a throw at module level', 'throw new Error("load"); export default function read() {}'],
    ['an import', 'import x from "y"; export default function read() { return { hide: true }; }'],
  ])('%s faults the page with cause error', async (_what, source) => {
    const { result } = await read(source);
    expect(result).toMatchObject({ kind: 'fault', cause: 'error' });
  });
});

describe('POST /v1/read: invalid output hides that document', () => {
  it('an output body over the size cap is invalid_result; one exactly at the cap is served', async () => {
    // `{"s":"` + n x + `"}` serialises to n + 8 characters.
    const source =
      'export default function read(d) { return { body: { s: "x".repeat(d.body.n) } }; }';
    const at = readDoc(1, { body: { n: MAX_READ_OUTPUT_BYTES - 8 } });
    const over = readDoc(2, { body: { n: MAX_READ_OUTPUT_BYTES - 7 } });
    const { result } = await read(source, { docs: [at, over] });
    const docs = (result as { docs: Record<string, unknown>[] }).docs;
    expect(docs[0].key).toBe(at.key);
    expect(JSON.stringify(docs[0].body)).toHaveLength(MAX_READ_OUTPUT_BYTES);
    expect(docs[1]).toEqual({ key: over.key, hide: true, cause: 'invalid_result' });
  });

  // "é" is one UTF-16 unit and two UTF-8 bytes: a body within the cap in units but over it in
  // bytes is hidden, and one exactly at the cap in bytes is served.
  it('the output cap is in UTF-8 bytes, not UTF-16 units', async () => {
    const source =
      'export default function read(d) { return { body: { s: "é".repeat(d.body.e) + "x".repeat(d.body.x) } }; }';
    // `{"s":"` + e x é + x x x + `"}`: 8 + 2e + x bytes, 8 + e + x units.
    const e = 20_000;
    const at = readDoc(1, { body: { e, x: MAX_READ_OUTPUT_BYTES - 8 - 2 * e } });
    const over = readDoc(2, { body: { e, x: MAX_READ_OUTPUT_BYTES - 7 - 2 * e } });
    const { result } = await read(source, { docs: [at, over] });
    const docs = (result as { docs: Record<string, unknown>[] }).docs;
    expect(docs[0].key).toBe(at.key);
    expect(Buffer.byteLength(JSON.stringify(docs[0].body))).toBe(MAX_READ_OUTPUT_BYTES);
    // Far under the cap in units: only a byte count hides it.
    expect(JSON.stringify(docs[0].body).length).toBe(MAX_READ_OUTPUT_BYTES - e);
    expect(docs[1]).toEqual({ key: over.key, hide: true, cause: 'invalid_result' });
  });

  it(`the largest answer the bounds allow fits MAX_READ_RESPONSE_BYTES (${MAX_READ_RESPONSE_BYTES})`, async () => {
    // Arithmetic: every result a key of 200 characters that each JSON-escape to 6 bytes
    // (\u0001), and a body at the cap.
    const worstDoc = '{"key":"","body":},'.length + 200 * 6 + MAX_READ_OUTPUT_BYTES;
    const envelope =
      '{"ts":0000000000,"req":"","result":{"kind":"docs","docs":[]},"elapsedMs":0000000000.000}'
        .length + 64;
    expect(MAX_READ_DOCS * worstDoc + envelope).toBeLessThanOrEqual(MAX_READ_RESPONSE_BYTES);
    // Measured: 100 documents, every key 200 characters, every body exactly at the cap.
    const source =
      'export default function read(d) { return { body: { s: "x".repeat(d.body.n) } }; }';
    const docs = Array.from({ length: MAX_READ_DOCS }, (_, i) =>
      readDoc(i, {
        key: `${String(i).padStart(3, '0')}${'k'.repeat(197)}`,
        body: { n: MAX_READ_OUTPUT_BYTES - 8 },
      })
    );
    const res = await post(JSON.stringify(readBody(source, { docs, timeoutMs: 500 })));
    expect(res.statusCode).toBe(200);
    expect(res.json().result.docs.every((d: { body?: unknown }) => d.body)).toBe(true);
    expect(Buffer.byteLength(res.body)).toBeGreaterThan(MAX_READ_DOCS * MAX_READ_OUTPUT_BYTES);
    expect(Buffer.byteLength(res.body)).toBeLessThanOrEqual(MAX_READ_RESPONSE_BYTES);
  });

  it.each([
    ['nothing', 'undefined'],
    ['null', 'null'],
    ['an array', '[]'],
    ['a string', '"x"'],
    ['an empty object', '({})'],
    ['a null body', '({ body: null })'],
    ['an array body', '({ body: [] })'],
    ['a string body', '({ body: "s" })'],
    ['a number body', '({ body: 1 })'],
    ['a Date body (serialises to a string)', '({ body: new Date(0) })'],
    ['hide false', '({ hide: false })'],
    ['hide 1', '({ hide: 1 })'],
    ['hide with a body', '({ hide: true, body: {} })'],
    ['a body with another key', '({ body: {}, extra: 1 })'],
    ['hide with a cause', '({ hide: true, cause: "error" })'],
    ['a permission-check answer', '({ allow: true })'],
    ['a Promise', 'Promise.resolve({ body: {} })'],
    ['an object whose toJSON throws', '({ toJSON() { throw new Error("x"); } })'],
  ])('%s', async (_what, expr) => {
    const docs = [readDoc(1), readDoc(2)];
    const source = `export default function read(d) { if (d.key === ${JSON.stringify(
      docs[0].key
    )}) return (${expr}); return { body: { ok: d.key } }; }`;
    const { result } = await read(source, { docs });
    expect(result).toEqual({
      kind: 'docs',
      docs: [
        { key: docs[0].key, hide: true, cause: 'invalid_result' },
        // POSITIVE CONTROL: the same hook's valid output on the next document is served.
        { key: docs[1].key, body: { ok: docs[1].key } },
      ],
    });
  });
});

describe('POST /v1/read: realistic large documents', () => {
  // Near the output cap, of many small keys each (manyKeyBody), the shape a real app stores.
  const bigDocs = (n: number) =>
    Array.from({ length: n }, (_, i) => readDoc(i, { body: manyKeyBody(i) }));

  // At the largest timeoutMs and below the largest page: how large a page fits a budget depends
  // on the CPU (a busy runner starves the worker into the backstop), so the benchmark measures it
  // (RUNNER_BENCH=1) and this asserts only that every document is served.
  it.each([
    ['identity', 50, 'export default function read(d) { return { body: d.body } }'],
    [
      'deep clone',
      10,
      'export default function read(d) { return { body: JSON.parse(JSON.stringify(d.body)) }; }',
    ],
    [
      'key-loop redact',
      50,
      'export default function read(d) { const o = {}; for (const k of Object.keys(d.body)) o[k] = k.endsWith("_7") ? null : d.body[k]; return { body: o }; }',
    ],
  ])('a %s hook over %i of them is served', async (_what, n, source) => {
    const docs = bigDocs(n);
    const res = await post(JSON.stringify(readBody(source, { docs, timeoutMs: TIMEOUT_MAX_MS })));
    expect(res.statusCode).toBe(200);
    const { result } = res.json();
    expect(result.kind).toBe('docs');
    expect(result.docs).toHaveLength(n);
    expect(result.docs.every((d: { body?: unknown }) => d.body !== undefined)).toBe(true);
  });
});

describe('POST /v1/read: isolation between pages', () => {
  it('a global set on page 1 is not visible on page 2, on the same worker', async () => {
    const p = await HookPool.start({ size: 1 });
    const a = buildApp({ secret: SECRET, mode: 'read', pool: p, metrics: createMetrics() });
    try {
      const source =
        'export default function read(d) { const seen = globalThis.mark ?? null; globalThis.mark = d.key; Object.prototype.polluted = d.key; return { body: { seen, polluted: ({}).polluted ?? null } }; }';
      const page = async (docs: ReadDoc[]) => {
        const res = await postTo(a, '/v1/read', JSON.stringify(readBody(source, { docs })));
        expect(res.statusCode).toBe(200);
        return res.json().result;
      };
      const d1 = readDoc(1);
      const d2 = readDoc(2);
      expect(await page([d1])).toEqual({
        kind: 'docs',
        docs: [{ key: d1.key, body: { seen: null, polluted: d1.key } }],
      });
      expect(p.stats().size).toBe(1);
      expect(await page([d2])).toEqual({
        kind: 'docs',
        docs: [{ key: d2.key, body: { seen: null, polluted: d2.key } }],
      });
    } finally {
      await a.close();
      await p.close();
    }
  });
});

describe('POST /v1/read: request shape', () => {
  type Body = ReturnType<typeof readBody> & Record<string, unknown>;
  const base = () => readBody(PASS) as Body;
  const docOf = (b: Body) => b.input.docs[0] as unknown as Record<string, unknown>;

  it.each<[string, (b: Body) => void]>([
    ['an unknown top-level field', (b) => void (b.extra = 1)],
    ['an unknown input field', (b) => void ((b.input as Record<string, unknown>).extra = 1)],
    ['an unknown document field', (b) => void (docOf(b).extra = 1)],
    ['an op other than read', (b) => void ((b.input as Record<string, unknown>).op = 'get')],
    ['no documents', (b) => void (b.input.docs = [])],
    [
      `${MAX_READ_DOCS + 1} documents`,
      (b) => void (b.input.docs = Array.from({ length: MAX_READ_DOCS + 1 }, (_, i) => readDoc(i))),
    ],
    ['a viewer without userId', (b) => void (b.input.viewer = {} as never)],
    ['a string userId', (b) => void (b.input.viewer = { userId: '5151' as never })],
    ['a fractional userId', (b) => void (b.input.viewer = { userId: 1.5 })],
    ['a viewer with another field', (b) => void (b.input.viewer = { userId: 1, x: 1 } as never)],
    ['a missing from', (b) => void delete (b.input as Record<string, unknown>).from],
    ['an author of another kind', (b) => void (docOf(b).author = { kind: 'bot' })],
    ['a user author without isViewer', (b) => void (docOf(b).author = { kind: 'user' })],
    [
      'an app author with isViewer',
      (b) => void (docOf(b).author = { kind: 'app', isViewer: true }),
    ],
    ['an array body', (b) => void (docOf(b).body = [])],
    ['a null body', (b) => void (docOf(b).body = null)],
    ['a createdAt that is not ISO 8601', (b) => void (docOf(b).createdAt = 'yesterday')],
    ['a negative version', (b) => void (docOf(b).version = -1)],
    ['an empty key', (b) => void (docOf(b).key = '')],
    ['an empty parent', (b) => void (docOf(b).parent = '')],
    ['input.collection differing from collection', (b) => void (b.collection = 'other')],
    ['input.app.blockId differing from appId', (b) => void (b.appId = 'other-app')],
  ])('refuses 400 bad_request for %s', async (_what, mutate) => {
    const b = base();
    mutate(b);
    const res = await post(JSON.stringify(b));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('bad_request');
    expect(res.headers[SIG_HEADER]).toBe(hmac(SECRET, res.body));
  });

  it(`answers a page of exactly ${MAX_READ_DOCS} documents`, async () => {
    const docs = Array.from({ length: MAX_READ_DOCS }, (_, i) => readDoc(i));
    const { result } = await read(PASS, { docs, timeoutMs: 500 });
    expect((result as { docs: { key: string }[] }).docs.map((d) => d.key)).toEqual(
      docs.map((d) => d.key)
    );
  });

  it('refuses 400 sha_mismatch and source_too_large', async () => {
    const mismatch = await post(JSON.stringify(readBody(PASS, { sha256: sha256(`${PASS} `) })));
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json().error.code).toBe('sha_mismatch');
    const big = `${PASS}\n//${'x'.repeat(64 * 1024)}`;
    const tooLarge = await post(JSON.stringify(readBody(big)));
    expect(tooLarge.statusCode).toBe(400);
    expect(tooLarge.json().error.code).toBe('source_too_large');
  });

  it('does not echo document values in a 400 message', async () => {
    const b = base();
    docOf(b).createdAt = 'secret-value-xyz';
    const res = await post(JSON.stringify(b));
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain('secret-value-xyz');
  });

  it(`accepts a body far over the check-mode cap (100 documents of ~63 KiB) and refuses 413 past ${MAX_READ_BODY_BYTES} bytes`, async () => {
    const fill = 'y'.repeat(63 * 1024);
    const docs = Array.from({ length: MAX_READ_DOCS }, (_, i) => readDoc(i, { body: { fill, i } }));
    const source =
      'export default function read(d) { return { body: { i: d.body.i, len: d.body.fill.length } }; }';
    const body = JSON.stringify(readBody(source, { docs, timeoutMs: 500 }));
    expect(body.length).toBeGreaterThan(6 * 1024 * 1024);
    const res = await post(body);
    expect(res.statusCode).toBe(200);
    const served = res.json().result.docs as { body: { i: number; len: number } }[];
    expect(served).toHaveLength(MAX_READ_DOCS);
    expect(served.every((d, i) => d.body.i === i && d.body.len === fill.length)).toBe(true);

    const over = JSON.stringify({ pad: 'x'.repeat(MAX_READ_BODY_BYTES) });
    const refused = await post(over);
    expect(refused.statusCode).toBe(413);
    expect(refused.json().error).toMatchObject({
      code: 'body_too_large',
      message: `body exceeds ${MAX_READ_BODY_BYTES} bytes`,
    });
  });
});

describe('POST /v1/read: signature and replay window', () => {
  it('refuses 401 bad_signature with no header, another secret, or a changed body', async () => {
    const body = JSON.stringify(readBody(PASS));
    for (const res of [
      await post(body, null),
      await post(body, hmac('another-secret-0123456789abcdef0123', body)),
      await post(body.replace('"notes"', '"notez"'), hmac(SECRET, body)),
    ]) {
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('bad_signature');
      expect(res.headers[SIG_HEADER]).toBe(hmac(SECRET, res.body));
    }
    // POSITIVE CONTROL: the same body, correctly signed.
    expect((await post(body)).statusCode).toBe(200);
  });

  it.each([
    ['too old', -(SIG_SKEW_SECONDS + 1)],
    ['too far ahead', SIG_SKEW_SECONDS + 1],
  ])('refuses 401 stale_timestamp when ts is %s', async (_label, offset) => {
    const ts = Math.floor(Date.now() / 1000) + offset;
    const res = await post(JSON.stringify(readBody(PASS, { ts })));
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('stale_timestamp');
  });
});

describe('route mode', () => {
  it('a read-mode process does not serve /v1/check, even to a signed valid check request', async () => {
    const check = await postTo(
      app,
      '/v1/check',
      JSON.stringify(checkBody('export default function check() { return { allow: true }; }'))
    );
    expect(check.statusCode).toBe(404);
    // POSITIVE CONTROL: the same process serves its own route.
    expect((await post(JSON.stringify(readBody(PASS)))).statusCode).toBe(200);
  });

  it('a check-mode process does not serve /v1/read, even to a signed valid read request', async () => {
    const m = createMetrics();
    const checkApp = buildApp({ secret: SECRET, mode: 'check', pool, metrics: m });
    try {
      const res = await postTo(checkApp, '/v1/read', JSON.stringify(readBody(PASS)));
      expect(res.statusCode).toBe(404);
      const remixApp = buildApp({ secret: SECRET, mode: 'remix', pool, metrics: m });
      try {
        expect(
          (await postTo(remixApp, '/v1/read', JSON.stringify(readBody(PASS)))).statusCode
        ).toBe(404);
      } finally {
        await remixApp.close();
      }
    } finally {
      await checkApp.close();
    }
  });

  it('/readyz runs the read self-test', async () => {
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, checks: { transform: true, interrupt: true } });
  });
});

describe('metrics', () => {
  it('counts a page once by outcome, its documents by outcome, and its duration with op="read"', async () => {
    const m = createMetrics();
    const a = buildApp({ secret: SECRET, mode: 'read', pool, metrics: m });
    try {
      const docs = [1, 2, 3, 4, 5].map((i) => readDoc(i));
      const source = `export default function read(d) {
        if (d.body.n === 2) return { hide: true };
        if (d.body.n === 3) throw new Error("x");
        if (d.body.n === 4) return { body: [] };
        return { body: {} };
      }`;
      const ok = await postTo(a, '/v1/read', JSON.stringify(readBody(source, { docs })));
      expect(ok.statusCode).toBe(200);
      const labels = { app: 'app-read-demo', collection: 'notes' };
      const calls = (outcome: string) =>
        metricValue(m, 'storage_hook_runner_calls_total', { ...labels, op: 'read', outcome });
      const docsBy = (outcome: string) =>
        metricValue(m, 'storage_hook_runner_read_docs_total', { ...labels, outcome });
      expect(await calls('docs')).toBe(1);
      expect(await docsBy('served')).toBe(2);
      expect(await docsBy('hidden')).toBe(1);
      expect(await docsBy('error')).toBe(1);
      expect(await docsBy('invalid_result')).toBe(1);
      expect(
        await metricValue(m, 'storage_hook_runner_call_duration_seconds', {
          op: 'read',
          outcome: 'docs',
        })
      ).toBeGreaterThan(0);

      // A page fault counts the page by its cause and no documents.
      const loop = 'export default function read() { for (;;) {} }';
      await postTo(a, '/v1/read', JSON.stringify(readBody(loop, { docs, timeoutMs: 5 })));
      expect(await calls('timeout')).toBe(1);
      expect(await metricValue(m, 'storage_hook_runner_read_docs_total')).toBe(5);
    } finally {
      await a.close();
    }
  });
});

describe('runner faults', () => {
  it('a page answered out of order is a runner fault (500), never served', async () => {
    const docs = [readDoc(1), readDoc(2)];
    const stub = {
      runRead: async () => ({
        result: {
          kind: 'docs',
          docs: [
            { key: docs[1].key, body: {} },
            { key: docs[0].key, body: {} },
          ],
        },
        elapsedMs: 1,
      }),
      liveness: () => ({ live: true, ready: 1 }),
      stats: () => ({ ready: 1 }),
    } as unknown as HookPool;
    const a = buildApp({ secret: SECRET, mode: 'read', pool: stub, metrics: createMetrics() });
    try {
      const res = await postTo(a, '/v1/read', JSON.stringify(readBody(PASS, { docs })));
      expect(res.statusCode).toBe(500);
      expect(res.json().error.code).toBe('worker_crashed');
    } finally {
      await a.close();
    }
  });

  it('readHostAllowanceMs is 0.25 ms per document + 0.1 ms per KiB; readBudgetMs adds timeoutMs, 0.1 ms per KiB of transfer and 30 ms', () => {
    expect(readHostAllowanceMs(1, 1024)).toBe(0.35);
    expect(readHostAllowanceMs(100, 0)).toBe(25);
    expect(readHostAllowanceMs(100, 6400 * 1024)).toBe(665);
    expect(readBudgetMs(50, 1, 1024)).toBeCloseTo(50 + 0.35 + 0.1 + 30, 9);
    expect(readBudgetMs(50, 100, 6400 * 1024)).toBeCloseTo(50 + 665 + 640 + 30, 9);
    expect(readBudgetMs(500, 100, MAX_READ_BODY_BYTES)).toBeCloseTo(500 + 844.2 + 819.2 + 30, 9);
  });
});

describe('quarantine after the backstop', () => {
  it('refuses 423 quarantined, signed, for the page that hit the backstop and every later page of that source, until it expires', async () => {
    let now = 0;
    const p = await HookPool.start({ size: 1 });
    const a = buildApp({
      secret: SECRET,
      mode: 'read',
      pool: p,
      metrics: createMetrics(),
      nowMs: () => now,
    });
    const call = (source: string, appId = 'app-read-demo') => {
      const b = readBody(source, { input: { app: { blockId: appId } } });
      return postTo(a, '/v1/read', JSON.stringify(b));
    };
    try {
      const hit = await call(OUTRUNS);
      expect(hit.statusCode).toBe(423);
      expect(hit.json().error).toMatchObject({ code: 'quarantined', tripped: true });
      expect(hit.headers[SIG_HEADER]).toBe(hmac(SECRET, hit.body));
      expect(p.stats().terminated).toBe(1);

      // The same source again is refused without reaching a worker.
      const later = await call(OUTRUNS);
      expect(later.statusCode).toBe(423);
      expect(later.json().error.tripped).toBe(false);
      expect(p.stats().terminated).toBe(1);

      // A new source of the same app starts clean, and another app is answered.
      expect((await call(PASS)).statusCode).toBe(200);
      expect((await call(PASS, 'app-other')).statusCode).toBe(200);

      now += REMIX_QUARANTINE_MS - 1;
      expect((await call(OUTRUNS)).statusCode).toBe(423);
      expect(p.stats().terminated).toBe(1);
      // Expired: the source runs again, and outruns the interrupt again.
      now += 1;
      const again = await call(OUTRUNS);
      expect(again.statusCode).toBe(423);
      expect(again.json().error.tripped).toBe(true);
      expect(p.stats().terminated).toBe(2);
    } finally {
      await a.close();
      await p.close();
    }
  });
});
