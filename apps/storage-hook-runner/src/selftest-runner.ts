import { Worker } from 'node:worker_threads';
import type { RunnerMode } from './config.ts';
import { SELF_TEST_DEADLINE_MS } from './limits.ts';
import type { SelfTestReport } from './selftest.ts';
import type { SelfTestResponse } from './selftest-worker.ts';

// As pool.ts resolves worker.ts: TypeScript source under vitest, tsup output in the image.
const SELF_TEST_WORKER_URL = new URL(
  import.meta.url.endsWith('.ts') ? './selftest-worker.ts' : './selftest-worker.js',
  import.meta.url
);

const FAILED: SelfTestReport = { ok: false, checks: { selftest: false } };

/**
 * Runs the served mode's self-test on a worker of its own, started on first use. A run that
 * does not answer within SELF_TEST_DEADLINE_MS, or a worker that dies, reports not ready and
 * leaves the next run to a new worker.
 */
export function createSelfTestRunner(
  mode: RunnerMode,
  { deadlineMs = SELF_TEST_DEADLINE_MS, workerUrl = SELF_TEST_WORKER_URL } = {}
) {
  let worker: Worker | null = null;
  let nextId = 1;
  const drop = (w: Worker) => {
    if (worker === w) worker = null;
    void w.terminate();
  };
  const start = () => {
    const w = new Worker(workerUrl, { workerData: { mode } });
    // The self-test thread must not keep a closing process alive.
    w.unref();
    w.on('error', () => drop(w));
    w.on('exit', () => {
      if (worker === w) worker = null;
    });
    return w;
  };
  return {
    run(): Promise<SelfTestReport> {
      const w = (worker ??= start());
      const id = nextId++;
      return new Promise((resolve) => {
        const done = (report: SelfTestReport) => {
          clearTimeout(timer);
          w.off('message', onMessage);
          w.off('exit', onExit);
          resolve(report);
        };
        const onMessage = (msg: SelfTestResponse) => {
          if (msg.id === id) done(msg.report);
        };
        const onExit = () => done(FAILED);
        const timer = setTimeout(() => {
          drop(w);
          done(FAILED);
        }, deadlineMs);
        w.on('message', onMessage);
        w.on('exit', onExit);
        w.postMessage({ id });
      });
    },
    async close() {
      if (worker) await worker.terminate();
      worker = null;
    },
  };
}
