import { parentPort, workerData } from 'node:worker_threads';
import type { RunnerMode } from './config.ts';
import { evaluateReadOn } from './read.ts';
import { evaluateRemix } from './remix.ts';
import { QuickJSInstance, compileQuickJS } from './sandbox.ts';
import { runReadSelfTest, runRemixSelfTest, runSelfTest } from './selftest.ts';
import type { SelfTestReport } from './selftest.ts';

/**
 * worker_threads entry for the /readyz self-test: its own thread and QuickJS instance, apart from
 * the hook pool (a saturated pool is still a ready pod) and from the request thread (a self-test
 * never holds up a request). Each message runs the served mode's self-test once.
 *
 * Loaded by Node directly, like worker.ts: erasable TypeScript only, `.ts` import specifiers.
 */
export type SelfTestRequest = { id: number };
export type SelfTestResponse = { id: number; report: SelfTestReport };

if (!parentPort) throw new Error('selftest-worker.ts must run in a worker thread');
const port = parentPort;
const mode = (workerData as { mode: RunnerMode }).mode;
const compiled = compileQuickJS();
const instance = QuickJSInstance.fromCompiled(compiled);

port.on('message', ({ id }: SelfTestRequest) => {
  const run =
    mode === 'remix'
      ? runRemixSelfTest((args) => evaluateRemix(compiled, args))
      : mode === 'read'
      ? runReadSelfTest((args) => instance.use((qjs) => evaluateReadOn(qjs, args)))
      : runSelfTest((args) => instance.evaluate(args));
  void run.then((report) => port.postMessage({ id, report } satisfies SelfTestResponse));
});
