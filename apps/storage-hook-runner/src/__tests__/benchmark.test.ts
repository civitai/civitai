import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.ts';
import { SIG_HEADER } from '../limits.ts';
import { createMetrics } from '../metrics.ts';
import { HookPool } from '../pool.ts';
import { readBudgetMs } from '../limits.ts';
import { evaluateReadOn } from '../read.ts';
import type { ReadPage } from '../read.ts';
import { QuickJSInstance, compileQuickJS, evaluateHookOn, instantiate } from '../sandbox.ts';
import {
  PICK_OF_FOUR,
  SECRET,
  checkBody,
  hmac,
  hookInputJson,
  readBody,
  readDoc,
  sha256,
} from '../test-support/fixtures.ts';

/**
 * Per-call cost, printed as `BENCH ...` lines for the PR record. It asserts only that every
 * call answered correctly: timing on a shared CI runner is a measurement, not a gate.
 *
 * OPT-IN: skipped unless RUNNER_BENCH=1, so it costs the CI suite nothing. Run it with
 *   RUNNER_BENCH=1 pnpm --filter @civitai/storage-hook-runner-app exec vitest run src/__tests__/benchmark.test.ts
 *
 * Measured:
 *   - in-process, fresh runtime per call in a shared instance (what the runner does) vs a fresh
 *     WASM instance per call (the stronger isolation it does not use), at 1 KiB and 64 KiB hooks;
 *   - end to end through Fastify (HMAC verify + sha256 + pool + worker + response signing);
 *   - read pages of 1, 25 and 100 documents with 1 KiB and 64 KiB read hooks (in-process and over
 *     HTTP), and one page of 100 documents of ~63 KiB each, against the page's budget.
 */

const N = 200;

function hookOfSize(bytes: number): string {
  const head =
    'export default function check(i) { return i.before && i.before.locked ? { allow: false, reason: "locked" } : { allow: TABLE.length > 0 }; }\n';
  const rows: string[] = [];
  let size = head.length + 'const TABLE = [];\n'.length;
  for (let n = 0; size < bytes - 40; n++) {
    const row = `"rule-${n}-${'r'.repeat(20)}",`;
    rows.push(row);
    size += row.length;
  }
  const src = `const TABLE = [${rows.join('')}];\n${head}`;
  return src;
}

const HOOKS = { '1KiB': hookOfSize(1024), '64KiB': hookOfSize(64 * 1024 - 256) };

/** A read hook of about `bytes`: a transform that reads the table, so the source is not dead. */
function readHookOfSize(bytes: number): string {
  return hookOfSize(bytes).replace(
    /export default function check[^\n]*\n$/,
    'export default function read(d) { return d.body.hidden ? { hide: true } : { body: { ...d.body, rules: TABLE.length } }; }\n'
  );
}
const READ_HOOKS = { '1KiB': readHookOfSize(1024), '64KiB': readHookOfSize(64 * 1024 - 256) };
const PAGE_SIZES = [1, 25, 100];

function readPage(n: number, body?: (i: number) => Record<string, unknown>): ReadPage {
  return {
    collection: 'notes',
    app: { blockId: 'app-read-demo' },
    from: null,
    viewer: { userId: 5151 },
    docs: Array.from({ length: n }, (_, i) => readDoc(i, body ? { body: body(i) } : {})),
  };
}

function pct(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.floor(s.length * p))];
  return { p50: at(0.5).toFixed(3), p99: at(0.99).toFixed(3), max: s[s.length - 1].toFixed(3) };
}

function report(label: string, samples: number[]) {
  // eslint-disable-next-line no-console
  console.log(`BENCH ${label} n=${samples.length} ${JSON.stringify(pct(samples))} ms`);
}

describe.skipIf(process.env.RUNNER_BENCH !== '1')('benchmark (opt-in: RUNNER_BENCH=1)', () => {
  const input = hookInputJson();

  it('sizes the fixtures as named', () => {
    expect(Buffer.byteLength(HOOKS['1KiB'])).toBeGreaterThan(900);
    expect(Buffer.byteLength(HOOKS['1KiB'])).toBeLessThanOrEqual(1024);
    expect(Buffer.byteLength(HOOKS['64KiB'])).toBeGreaterThan(60 * 1024);
    expect(Buffer.byteLength(HOOKS['64KiB'])).toBeLessThanOrEqual(64 * 1024);
  });

  for (const [name, source] of Object.entries(HOOKS)) {
    it(`in-process, ${name}: runtime-per-call vs instance-per-call`, async () => {
      const compiled = compileQuickJS();
      const shared = QuickJSInstance.fromCompiled(compiled);
      const perRuntime: number[] = [];
      for (let i = 0; i < N; i++) {
        const t = performance.now();
        const out = await shared.evaluate({ source, inputJson: input, timeoutMs: 500 });
        perRuntime.push(performance.now() - t);
        expect(out.result).toEqual({ allow: true });
      }
      const perInstance: number[] = [];
      for (let i = 0; i < N; i++) {
        const t = performance.now();
        const out = evaluateHookOn(await instantiate(compiled), {
          source,
          inputJson: input,
          timeoutMs: 500,
        });
        perInstance.push(performance.now() - t);
        expect(out.result).toEqual({ allow: true });
      }
      report(`in-process runtime-per-call ${name}`, perRuntime);
      report(`in-process instance-per-call ${name}`, perInstance);
    });
  }

  it('sizes the read fixtures as named', () => {
    expect(READ_HOOKS['1KiB']).toContain('export default function read(d)');
    expect(Buffer.byteLength(READ_HOOKS['1KiB'])).toBeGreaterThan(900);
    expect(Buffer.byteLength(READ_HOOKS['1KiB'])).toBeLessThanOrEqual(1100);
    expect(Buffer.byteLength(READ_HOOKS['64KiB'])).toBeGreaterThan(60 * 1024);
    expect(Buffer.byteLength(READ_HOOKS['64KiB'])).toBeLessThanOrEqual(64 * 1024);
  });

  for (const [name, source] of Object.entries(READ_HOOKS)) {
    it(`in-process read pages, ${name} hook: 1 / 25 / 100 documents`, async () => {
      const shared = QuickJSInstance.fromCompiled(compileQuickJS());
      for (const n of PAGE_SIZES) {
        const page = readPage(n);
        const samples: number[] = [];
        for (let i = 0; i < N; i++) {
          const t = performance.now();
          const out = await shared.use((qjs) =>
            evaluateReadOn(qjs, { source, timeoutMs: 500, page })
          );
          samples.push(performance.now() - t);
          expect(out.result.kind).toBe('docs');
        }
        report(
          `in-process read ${name} hook, ${n} docs (budget ${readBudgetMs(50, n)} ms)`,
          samples
        );
      }
    });
  }

  describe('end to end over HTTP (app.inject, pool of 1)', () => {
    let pool: HookPool;
    let app: FastifyInstance;
    let remixApp: FastifyInstance;
    let readApp: FastifyInstance;
    beforeAll(async () => {
      pool = await HookPool.start({ size: 1 });
      app = buildApp({ secret: SECRET, mode: 'check', pool, metrics: createMetrics() });
      remixApp = buildApp({ secret: SECRET, mode: 'remix', pool, metrics: createMetrics() });
      readApp = buildApp({ secret: SECRET, mode: 'read', pool, metrics: createMetrics() });
      await Promise.all([app.ready(), remixApp.ready(), readApp.ready()]);
    });
    afterAll(async () => {
      await Promise.all([app.close(), remixApp.close(), readApp.close()]);
      await pool.close();
    });

    for (const [name, source] of Object.entries(HOOKS)) {
      it(`POST /v1/check, ${name}`, async () => {
        const samples: number[] = [];
        for (let i = 0; i < N; i++) {
          const body = JSON.stringify(checkBody(source, { timeoutMs: 500 }));
          const t = performance.now();
          const res = await app.inject({
            method: 'POST',
            url: '/v1/check',
            headers: { 'content-type': 'application/json', [SIG_HEADER]: hmac(SECRET, body) },
            payload: body,
          });
          samples.push(performance.now() - t);
          expect(res.json().result).toEqual({ allow: true });
        }
        report(`http end-to-end ${name}`, samples);
      });
    }

    it('POST /v1/remix/replay, Pick of four, 13 replays per call', async () => {
      const take = (n: number) => ({ url: `https://blobs.example/take-${n}.png` });
      const base = [
        { type: 'workflow', result: { workflowId: 'wf', images: [0, 1, 2, 3].map(take) } },
        { type: 'ask', answer: 1 },
      ];
      const branches = Array.from({ length: 12 }, (_, i) => [
        { type: 'ask', answer: i % 2 ? 'keep' : 'upscale' },
      ]);
      const samples: number[] = [];
      for (let i = 0; i < N; i++) {
        const body = JSON.stringify({
          ts: Math.floor(Date.now() / 1000),
          appId: 'remix-u5-pick',
          sha256: sha256(PICK_OF_FOUR),
          source: PICK_OF_FOUR,
          input: {
            source: { imageId: 7, url: 'https://image.example/s.png', width: 1200, height: 800 },
            base,
            branches,
          },
        });
        const t = performance.now();
        const res = await remixApp.inject({
          method: 'POST',
          url: '/v1/remix/replay',
          headers: { 'content-type': 'application/json', [SIG_HEADER]: hmac(SECRET, body) },
          payload: body,
        });
        samples.push(performance.now() - t);
        expect(res.json().results).toHaveLength(13);
      }
      report('http remix replay pick-of-four x13', samples);
    });

    const postRead = (body: string) =>
      readApp.inject({
        method: 'POST',
        url: '/v1/read',
        headers: { 'content-type': 'application/json', [SIG_HEADER]: hmac(SECRET, body) },
        payload: body,
      });

    for (const [name, source] of Object.entries(READ_HOOKS)) {
      it(`POST /v1/read, ${name} hook: 1 / 25 / 100 documents`, async () => {
        for (const n of PAGE_SIZES) {
          const docs = readPage(n).docs;
          const samples: number[] = [];
          const worker: number[] = [];
          for (let i = 0; i < N; i++) {
            const body = JSON.stringify(readBody(source, { docs }));
            const t = performance.now();
            const res = await postRead(body);
            samples.push(performance.now() - t);
            expect(res.json().result.kind).toBe('docs');
            worker.push(res.json().elapsedMs);
          }
          report(`http read ${name} hook, ${n} docs`, samples);
          report(`http read ${name} hook, ${n} docs (worker elapsedMs)`, worker);
        }
      });
    }

    // The heaviest page the contract allows, at the default timeout: it must fit its deadline.
    it('POST /v1/read, 64 KiB hook, 100 documents of ~63 KiB, default timeoutMs', async () => {
      const fill = 'z'.repeat(63 * 1024);
      const docs = readPage(100, (i) => ({ fill, i })).docs;
      const samples: number[] = [];
      const worker: number[] = [];
      for (let i = 0; i < 50; i++) {
        const body = JSON.stringify(readBody(READ_HOOKS['64KiB'], { docs }));
        const t = performance.now();
        const res = await postRead(body);
        samples.push(performance.now() - t);
        expect(res.json().result.kind).toBe('docs');
        worker.push(res.json().elapsedMs);
      }
      report(
        `http read 64KiB hook, 100 docs x 63KiB (budget ${readBudgetMs(50, 100)} ms)`,
        samples
      );
      report('http read 64KiB hook, 100 docs x 63KiB (worker elapsedMs)', worker);
    });
  });
});
