import { RemixReplayRequest } from './contract.ts';
import { readHostAllowanceMs } from './limits.ts';
import type { ReadArgs, ReadOutput, ReadPage } from './read.ts';
import type { RemixArgs, RemixOutput } from './remix.ts';
import type { EvaluateArgs, EvaluateOutput } from './sandbox.ts';
import type { HookResult } from './result.ts';

/**
 * Built-in hooks `/readyz` evaluates. Ready means the sandbox loads AND the three behaviours a
 * write path depends on hold right now: an allow, a deny with its reason intact, and an infinite
 * loop stopped by the INTERRUPT HANDLER. They run on a self-test worker of their own
 * (selftest-worker.ts), not through the worker pool, so a saturated pool cannot fail them.
 */
const INPUT = JSON.stringify({
  op: 'create',
  collection: 'selftest',
  key: 'k',
  before: null,
  after: { n: 1 },
  doc: null,
  tally: null,
  viewer: { userId: 0 },
  app: { blockId: 'selftest' },
  from: null,
});

type SelfTest = { name: string; source: string; timeoutMs: number; ok: (r: HookResult) => boolean };

export const SELF_TESTS: SelfTest[] = [
  {
    name: 'allow',
    source:
      'export default function check(i) { return i.after.n === 1 ? { allow: true } : { allow: false, reason: "x" }; }',
    timeoutMs: 50,
    ok: (r) => r.allow,
  },
  {
    name: 'deny',
    source:
      'export default function check(i) { return { allow: false, reason: "self-test " + i.op }; }',
    timeoutMs: 50,
    ok: (r) => !r.allow && r.cause === 'denied' && r.reason === 'self-test create',
  },
  {
    name: 'interrupt',
    source: 'export default function check() { for (;;) {} }',
    timeoutMs: 5,
    ok: (r) => !r.allow && r.cause === 'timeout' && r.detail === 'interrupted at the deadline',
  },
];

export type SelfTestReport = { ok: boolean; checks: Record<string, boolean> };

export async function runSelfTest(
  evaluate: (args: EvaluateArgs) => Promise<EvaluateOutput>
): Promise<SelfTestReport> {
  const checks: Record<string, boolean> = {};
  for (const t of SELF_TESTS) {
    try {
      const { result } = await evaluate({
        source: t.source,
        inputJson: INPUT,
        timeoutMs: t.timeoutMs,
      });
      checks[t.name] = t.ok(result);
    } catch {
      checks[t.name] = false;
    }
  }
  return { ok: Object.values(checks).every(Boolean), checks };
}

const REMIX_IMAGE = { imageId: 1, url: 'https://selftest.invalid/source.png', width: 1, height: 1 };

type RemixSelfTest = {
  name: string;
  source: string;
  logs: RemixArgs['logs'];
  /** Read through the route's own contract first, so a runner that refuses them fails. */
  references?: RemixArgs['references'];
  ok: (r: RemixOutput['results']) => boolean;
};

/**
 * The remix-mode self-test: an app that finishes over its log, an image answer handed over as its
 * handle, and a loop the interrupt stops.
 */
export const REMIX_SELF_TESTS: RemixSelfTest[] = [
  {
    name: 'finish',
    source:
      'export default defineRemixApp({ async run(ctx) { const a = await ctx.ask({ kind: "text", prompt: "p", maxLength: 9 }); return [a]; } });',
    logs: [[{ type: 'ask', answer: 'self-test' }]],
    ok: ([r]) =>
      r !== undefined &&
      'done' in r &&
      r.effects.length === 1 &&
      JSON.stringify(r.done?.outputs) === '["self-test"]',
  },
  {
    name: 'image-answer',
    source:
      'export default defineRemixApp({ async run(ctx) { const a = await ctx.ask({ kind: "image", prompt: "p" }); return [a.url]; } });',
    logs: [[{ type: 'ask', answer: 7 }]],
    references: [{ imageId: 7, url: 'remix-image:1', width: 1, height: 1 }],
    ok: ([r]) =>
      r !== undefined &&
      'done' in r &&
      r.effects.length === 1 &&
      JSON.stringify(r.done?.outputs) === '["remix-image:1"]',
  },
  {
    name: 'interrupt',
    source: 'export default defineRemixApp({ async run() { for (;;) {} } });',
    logs: [[]],
    ok: ([r]) =>
      r !== undefined &&
      'cause' in r &&
      r.cause === 'timeout' &&
      r.detail === 'interrupted at the deadline',
  },
];

export async function runRemixSelfTest(
  evaluate: (args: RemixArgs) => Promise<RemixOutput>
): Promise<SelfTestReport> {
  const checks: Record<string, boolean> = {};
  for (const t of REMIX_SELF_TESTS) {
    try {
      const references =
        t.references &&
        RemixReplayRequest.shape.input.parse({
          source: REMIX_IMAGE,
          base: t.logs[0],
          references: t.references,
        }).references;
      const { results } = await evaluate({
        source: t.source,
        image: REMIX_IMAGE,
        logs: t.logs,
        references,
      });
      checks[t.name] = t.ok(results);
    } catch {
      checks[t.name] = false;
    }
  }
  return { ok: Object.values(checks).every(Boolean), checks };
}

const READ_PAGE: ReadPage = {
  collection: 'selftest',
  app: { blockId: 'selftest' },
  from: null,
  viewer: { userId: null },
  docs: ['a', 'b'].map((key, i) => ({
    key,
    body: { n: i },
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    author: { kind: 'app' as const },
  })),
};

/** As the route sizes it, from the page's JSON in place of the request's bytes. */
const READ_HOST_ALLOWANCE_MS = readHostAllowanceMs(
  READ_PAGE.docs.length,
  JSON.stringify(READ_PAGE).length
);

type ReadSelfTest = {
  name: string;
  source: string;
  timeoutMs: number;
  ok: (r: ReadOutput) => boolean;
};

/** The read-mode self-test: a transform and a hide on one page, and a loop that faults the page. */
export const READ_SELF_TESTS: ReadSelfTest[] = [
  {
    name: 'transform',
    source:
      'export default function read(d) { return d.body.n === 0 ? { body: { seen: d.key } } : { hide: true }; }',
    timeoutMs: 50,
    ok: ({ result }) =>
      JSON.stringify(result) ===
      '{"kind":"docs","docs":[{"key":"a","body":{"seen":"a"}},{"key":"b","hide":true}]}',
  },
  {
    name: 'interrupt',
    source: 'export default function read() { for (;;) {} }',
    timeoutMs: 5,
    ok: ({ result }) =>
      result.kind === 'fault' &&
      result.cause === 'timeout' &&
      result.detail === 'interrupted at the deadline',
  },
];

export async function runReadSelfTest(
  evaluate: (args: ReadArgs) => Promise<ReadOutput>
): Promise<SelfTestReport> {
  const checks: Record<string, boolean> = {};
  for (const t of READ_SELF_TESTS) {
    try {
      checks[t.name] = t.ok(
        await evaluate({
          source: t.source,
          timeoutMs: t.timeoutMs,
          page: READ_PAGE,
          hostAllowanceMs: READ_HOST_ALLOWANCE_MS,
        })
      );
    } catch {
      checks[t.name] = false;
    }
  }
  return { ok: Object.values(checks).every(Boolean), checks };
}
