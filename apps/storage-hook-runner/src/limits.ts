/**
 * Every bound the runner enforces, in one place. The README's "Limits" table is written from
 * this file; change both together.
 */

/** QuickJS heap cap per call (`runtime.setMemoryLimit`). */
export const MEMORY_LIMIT_BYTES = 16 * 1024 * 1024;

/**
 * QuickJS stack cap per call (`runtime.setMaxStackSize`).
 *
 * Not 512 KiB: that lets the interpreter recurse deeper than the HOST (V8) stack allows, so
 * unbounded recursion surfaces as a host `RangeError` thrown out of `evalCode` instead of a
 * catchable in-VM one. 256 KiB keeps the in-VM limit firing first with a 2x margin, and still
 * allows far deeper recursion than a permission check needs. The sandbox also maps a host
 * `RangeError` to `stack_overflow`, so a smaller host stack degrades to a refusal, never to a
 * crash.
 */
export const MAX_STACK_BYTES = 256 * 1024;

/** Per-call time budget. The manifest's `timeoutMs` is clamped to [MIN, MAX] whatever is sent. */
export const TIMEOUT_DEFAULT_MS = 50;
export const TIMEOUT_MIN_MS = 1;
export const TIMEOUT_MAX_MS = 500;

/**
 * Allowance for the SECOND compile inside the armed evaluation (see `arm` in sandbox.ts): the
 * deadline is `timeoutMs` plus `COMPILE_ALLOWANCE_FACTOR` times the measured compile-only pass
 * plus `COMPILE_ALLOWANCE_FLOOR_MS`. The factor absorbs a second compile that runs slower than
 * the first in proportion to the source (a GC pause over a larger heap, a smaller CPU share); the
 * floor absorbs fixed-size jitter that does not scale with the source. Kept small because the
 * pool's backstop (`timeoutMs` + BACKSTOP_MS, from dispatch) does not include it: a looping hook
 * is interrupted about (1 + factor) x compile + floor + `timeoutMs` after dispatch.
 */
export const COMPILE_ALLOWANCE_FACTOR = 1.5;
export const COMPILE_ALLOWANCE_FLOOR_MS = 5;

/**
 * The worker backstop. The interrupt handler only runs when QuickJS polls it, and a single
 * native operation does not poll, so an allocation loop that grows towards the memory cap can run
 * far past its deadline between two polls. A call still running at
 * `timeoutMs + BACKSTOP_MS` gets its worker terminated and answers 500 (a runner fault, not the
 * author's `timeout`: see BackstopError in pool.ts); a remix call answers 423 and quarantines its
 * app (REMIX_QUARANTINE_MS).
 */
export const BACKSTOP_MS = 100;

/** A remix app's source size cap (UTF-8 bytes), matching the civitai row schema. */
export const MAX_REMIX_SOURCE_BYTES = 32 * 1024;

/** Each remix replay's time budget; not settable by the caller. */
export const REMIX_REPLAY_TIMEOUT_MS = 50;

/** Logs one remix call replays: the base log, then at most this many branches of it. */
export const MAX_REMIX_BRANCHES = 12;

/** An ask's answer, as a string, at most this many characters (the log's and an auto-answer's). */
export const MAX_REMIX_ANSWER_CHARS = 1000;

/** Effects one run may hold (asks included), matching the civitai host's limit. */
export const MAX_REMIX_EFFECTS = 16;

/** One replay's result, serialised inside the VM, at most this many characters. */
export const MAX_REMIX_RESULT_CHARS = 32 * 1024;

/** ...and nested at most this deep (an effect needs 5), so it crosses to the host as plain data. */
export const MAX_REMIX_RESULT_DEPTH = 16;

/**
 * Each replay's share of the backstop beyond its own budget: the compile-only pass, the compile
 * allowance and floor, and runtime setup and disposal. Without it a looping app's own timeouts
 * would add up past the backstop, turning the author's fault into a runner fault.
 */
export const REMIX_REPLAY_OVERHEAD_MS = 30;

/** A remix call's share for its fresh WebAssembly instance (measured in the README). */
export const REMIX_INSTANCE_ALLOWANCE_MS = 50;

/**
 * How long a remix app (or a read hook) is refused (423 `quarantined`) after the backstop
 * terminated a worker running one of its calls. In-process: each pod keeps its own list.
 */
export const REMIX_QUARANTINE_MS = 10 * 60 * 1000;

/** A remix call's budget, before the backstop's margin. */
export function remixBudgetMs(replays: number): number {
  return (
    replays * (REMIX_REPLAY_TIMEOUT_MS + REMIX_REPLAY_OVERHEAD_MS) + REMIX_INSTANCE_ALLOWANCE_MS
  );
}

/** Documents one read page carries: a get is a page of 1, a list page up to this many. */
export const MAX_READ_DOCS = 100;

/**
 * A read hook's output body, serialised inside the VM, at most this many UTF-8 BYTES (the stored
 * document cap, so a hook that returns a stored body unchanged always fits). Checked twice: as
 * UTF-16 units inside the VM before the text is copied out (UTF-8 never takes fewer bytes than
 * UTF-16 takes units, so more units than this is certainly too many bytes, and the copy is
 * bounded), then as UTF-8 bytes on the copy.
 */
export const MAX_READ_OUTPUT_BYTES = 64 * 1024;

/**
 * The most a `200` read answer can serialise to, in bytes. NOT checked at runtime: it follows from
 * the bounds above (MAX_READ_DOCS results, each a key of at most 200 characters, JSON-escaped, and
 * a body of at most MAX_READ_OUTPUT_BYTES, plus the envelope), and a test pins the arithmetic. The
 * caller can cap its read of the answer at this.
 */
export const MAX_READ_RESPONSE_BYTES = 8 * 1024 * 1024;

/*
 * A read page's clocks. Three, nested:
 *
 * 1. THE AUTHOR'S CLOCK, `timeoutMs` (plus the compile allowance, as for a hook): the VM deadline
 *    armed for the whole page. It counts the module's evaluation and, per document, everything
 *    from the call of the default export to the end of the document: the call, serialising its
 *    output (whether or not that runs author code: an output can be slow to serialise with no
 *    author code and no poll, e.g. 200,000 `undefined` keys that serialise to `{}`), copying the
 *    output out, parsing and validating it, disposing the document's handles.
 *
 * 2. THE RUNNER'S CREDITS, which push the deadline back, together up to `readHostAllowanceMs` for
 *    the page (the sum, not per document):
 *    - INPUT, MEASURED: building each document's input, copying it in and parsing it inside the
 *      VM (the author does not choose the stored document), credited as measured.
 *    - OUTPUT, A FIXED RATE: READ_OUTPUT_MS_PER_KIB per KiB of output text the document actually
 *      produced, never more than its output side (serialising to disposing) measured. The
 *      measured serialisation time only caps it, it never earns it, so a small output earns ~0
 *      however long it took. The author's call itself is never credited.
 *    Past the allowance the runner's work spends the author's time, so a page on a host much
 *    slower than the allowance assumes ends as a clean `timeout`, never at the backstop.
 *
 * 3. THE BACKSTOP, from dispatch: `readBudgetMs` + BACKSTOP_MS. It covers the most the deadline can
 *    reach (`timeoutMs` + the allowance), the copy of the page into and out of the worker
 *    (structured clone, outside the VM: READ_TRANSFER_MS_PER_KIB) and the runtime setup, the
 *    compile-only pass and the compile allowance (READ_SETUP_MS). A page whose hook keeps polling
 *    the interrupt, or that ends between documents, always answers before it.
 *
 * Between documents the page also checks the deadline itself (not only whether the interrupt
 * fired): a hook whose work per document is native (no interrupt poll) ends as `timeout` at most
 * one document past its deadline rather than running on to the backstop.
 */

/** The runner's per-document allowance: a fixed share per document... */
export const READ_HOST_MS_PER_DOC = 0.25;
/**
 * ...plus this per KiB of the request. Measured at about 0.04 ms per KiB on a dev box for 62.7 KiB
 * documents of ~1,350 small keys (the costliest shape: one long string costs far less); 0.1 is
 * that with 2.5x headroom for a slower or busier CPU.
 */
export const READ_HOST_MS_PER_KIB = 0.1;

/**
 * The output side's credit: this much per KiB of output text a document actually produced (its
 * UTF-8 bytes as copied out of the VM, at most MAX_READ_OUTPUT_BYTES), never more than the time
 * from serialising the output to the end of the document measured (the measurement only caps
 * the credit, it never earns it). NOT the measured serialisation time: an output can be slow to
 * serialise without author code and without producing anything (200,000 `undefined` keys
 * serialise to `{}`), so only its size earns credit. The author's call itself is never credited.
 * Measured on a dev box for the realistic shape (62.7 KiB of ~1,350 small keys: serialising,
 * copying out, parsing, validating, disposing) at 0.019-0.022 ms per KiB (identity, key-loop
 * redact, deep clone; the worst single document 4.4 ms); 0.1 is ~5x that for a slower or busier
 * CPU. The cost of that headroom:
 * a hook whose output is cheap to serialise (one long string) earns up to 6.4 ms per document it
 * did not spend, bounded with the input credit by `readHostAllowanceMs` for the page.
 */
export const READ_OUTPUT_MS_PER_KIB = 0.1;

/** The most the runner's credits (input measured, output per KiB) may push a page's deadline back. */
export function readHostAllowanceMs(docs: number, requestBytes: number): number {
  return docs * READ_HOST_MS_PER_DOC + (requestBytes / 1024) * READ_HOST_MS_PER_KIB;
}

/**
 * The backstop's share for copying the page into the worker and the answer out of it, per KiB of
 * the request. Measured at 0.012-0.06 ms per KiB (warm vs a cold process) for the largest page.
 */
export const READ_TRANSFER_MS_PER_KIB = 0.1;

/**
 * A read page's share of the backstop for the fixed work outside its armed deadline: runtime
 * setup, the compile-only pass and the compile allowance, and disposal.
 */
export const READ_SETUP_MS = 30;

/** A read page's budget, before the backstop's margin (see the clocks above). */
export function readBudgetMs(timeoutMs: number, docs: number, requestBytes: number): number {
  return (
    timeoutMs +
    readHostAllowanceMs(docs, requestBytes) +
    (requestBytes / 1024) * READ_TRANSFER_MS_PER_KIB +
    READ_SETUP_MS
  );
}

/**
 * The per-app cap in read mode: half the pool, at least 1. A list page is one call that can hold a
 * worker up to its backstop (an 8 MiB page at the largest `timeoutMs`: about 2.3 s), so a fixed
 * cap larger than the pool would let one app's slow pages occupy every worker; half leaves the
 * other half to every other app. Not tied to MAX_QUEUE, unlike check mode.
 */
export function readDefaultMaxPerApp(poolSize: number): number {
  return Math.max(1, Math.floor(poolSize / 2));
}

/**
 * Request body cap in read mode: 64 KiB of source plus 100 documents of up to 64 KiB each with
 * their metadata, plus envelope. Read mode only; check and remix keep MAX_BODY_BYTES.
 */
export const MAX_READ_BODY_BYTES = 8 * 1024 * 1024;

/** Hook source size cap (UTF-8 bytes), matching the manifest-side cap. */
export const MAX_SOURCE_BYTES = 64 * 1024;

/**
 * Request body cap: 64 KiB of source plus two 64 KiB documents (before/after) plus envelope.
 */
export const MAX_BODY_BYTES = 256 * 1024;

/** The author's refusal reason is shown to users: at most this many characters (code points). */
export const REASON_MAX_CHARS = 200;

/** `detail` on an author-fault result is for the author's logs; capped the same way. */
export const DETAIL_MAX_CHARS = 200;

/** Allowed clock skew between signer and verifier, both directions, in seconds. */
export const SIG_SKEW_SECONDS = 60;

/** Header carrying `hex(HMAC-SHA256(secret, rawBody))`, on requests and on responses. */
export const SIG_HEADER = 'x-storage-hook-sig';

/** Bounded queue per pool; past it the runner answers 503 rather than queue without limit. */
export const DEFAULT_MAX_QUEUE = 64;

/** Default per-app cap (queued plus in flight): a quarter of the queue, rounded up, at least 1. */
export function defaultMaxPerApp(maxQueue: number): number {
  return Math.max(1, Math.ceil(maxQueue / 4));
}

/**
 * The per-app cap in remix mode: a remix call can hold a worker for up to
 * `remixBudgetMs(13) + BACKSTOP_MS`, so one app gets far fewer than a hook's quarter of the queue.
 */
export const REMIX_DEFAULT_MAX_PER_APP = 4;

/** Replacement-worker start retries: first delay, doubling up to the max. */
export const RESPAWN_BASE_MS = 100;
export const RESPAWN_MAX_MS = 30_000;

/** A /readyz self-test that has not answered in this long reports not ready. */
export const SELF_TEST_DEADLINE_MS = 5_000;

/** /healthz fails once the pool has had no ready worker for this long. */
export const DEAD_AFTER_MS = 30_000;
