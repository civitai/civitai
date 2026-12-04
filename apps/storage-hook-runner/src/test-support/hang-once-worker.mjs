// A self-test worker that never answers its first run and answers every later one: a runner that
// wrongly reuses it after a missed deadline gets an answer, one that starts a new worker does not.
// Used by app.test.ts.
import { parentPort } from 'node:worker_threads';

let first = true;
parentPort.on('message', ({ id }) => {
  if (first) {
    first = false;
    return;
  }
  parentPort.postMessage({ id, report: { ok: true, checks: { reused: true } } });
});
