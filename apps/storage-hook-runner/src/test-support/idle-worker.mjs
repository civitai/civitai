// A worker_threads entry that reports ready, then holds each call without using any CPU, standing
// in for a worker the host never schedules (a CPU-starved pod). Its calls only end at the backstop.
// A self-test runner pointed at it waits the same way. Used by remix.test.ts and app.test.ts.
import { parentPort } from 'node:worker_threads';

const idle = new Int32Array(new SharedArrayBuffer(4));
parentPort.on('message', () => {
  Atomics.wait(idle, 0, 0, 10_000);
});
parentPort.postMessage({ ready: true });
