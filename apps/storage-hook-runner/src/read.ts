import type { QuickJSHandle, QuickJSWASMModule } from 'quickjs-emscripten-core';
import { MAX_READ_OUTPUT_BYTES, READ_OUTPUT_MS_PER_KIB } from './limits.ts';
import { fault } from './result.ts';
import type { HookFaultCause, HookResult } from './result.ts';
import {
  SandboxDisposeError,
  classifyVmError,
  evaluateOn,
  isPromiseState,
  loadModule,
} from './sandbox.ts';
import type { CallScope, LoadedModule } from './sandbox.ts';

/**
 * Read hooks (`POST /v1/read`). A read hook's default export is called once per stored document
 * of a page (a get is a page of one, a list page up to MAX_READ_DOCS) and returns either
 * `{ body }`, the document as this viewer sees it (any plain object: a full transform, which the
 * civitai site validates against the collection's schema afterwards), or `{ hide: true }`.
 *
 * ONE fresh runtime per PAGE: the module is compiled once, ONE deadline is armed for the whole
 * page (`timeoutMs`), and every document is called in the same context, so state a hook keeps
 * in its module carries from one document to the next within a page, but never to another page.
 *
 * THE DEADLINE COUNTS THE AUTHOR'S TIME. Building, copying in and parsing each document's input
 * (which the author does not choose) is measured and pushes the deadline back. The author's call
 * stays on the deadline. So does the output side (serialising the call's output, copying,
 * validating, disposing), except a fixed credit per KiB of output actually produced
 * (READ_OUTPUT_MS_PER_KIB, never more than that side measured), so an output that is slow to
 * serialise but small earns nothing. Both credits together stop at `hostAllowanceMs` for
 * the page. Between documents the page checks the deadline itself, so a hook whose work is native
 * (no interrupt poll) still ends as `timeout`, at most one document late. See the clocks in
 * limits.ts.
 *
 * FAIL CLOSED, at two levels. A document whose call throws, or whose output is not one of the two
 * shapes, is hidden (`{key, hide: true, cause}`), and the rest of the page is still served. A
 * fault that leaves the page's runtime unusable or its time spent (timeout, out of memory, stack
 * overflow) or a module that does not load is a PAGE fault, `{kind: 'fault'}`: the caller hides
 * every document of the page.
 *
 * Per document, nothing is kept: its input is parsed inside the VM, its output serialised inside
 * the VM, and every handle it made is disposed before the next document, so a page of 100 large
 * documents never holds more than one of them in the 16 MiB heap at a time.
 */

/** One document of a page as the worker receives it (validated by `ReadDoc` in contract.ts). */
export type ReadDocInput = {
  key: string;
  body: Record<string, unknown>;
  version: number;
  createdAt: string;
  updatedAt: string;
  author: { kind: 'user'; isViewer: boolean } | { kind: 'app' };
  parent?: string | null;
};

export type ReadPage = {
  collection: string;
  app: { blockId: string };
  from: string | null;
  viewer: { userId: number | null };
  docs: ReadDocInput[];
};

export type ReadArgs = {
  source: string;
  timeoutMs: number;
  page: ReadPage;
  /** The most the runner's credits (input measured, output per KiB) may push the deadline back (`readHostAllowanceMs`). */
  hostAllowanceMs: number;
};

/** Why a single document was hidden by a fault of its own; absent when the hook hid it. */
export type ReadDocCause = 'error' | 'invalid_result';

export type ReadDocResult =
  | { key: string; body: Record<string, unknown> }
  | { key: string; hide: true; cause?: ReadDocCause };

export type ReadResult =
  | { kind: 'docs'; docs: ReadDocResult[] }
  | { kind: 'fault'; cause: HookFaultCause; detail: string };

export type ReadOutput = { result: ReadResult; elapsedMs: number };

/** Faults that end the whole page: its time or its runtime is spent. */
const PAGE_FAULTS: ReadonlySet<HookFaultCause> = new Set(['timeout', 'oom', 'stack_overflow']);

/**
 * `{"body":` + the body + `}`: what a valid `{body}` output serialises to, so the serialised
 * output's length minus this is exactly the body's (in UTF-16 units and in UTF-8 bytes alike: the
 * envelope is ASCII).
 */
const BODY_ENVELOPE = '{"body":}'.length;

/** One page on a fresh runtime and context inside `qjs`. */
export function evaluateReadOn(
  qjs: QuickJSWASMModule,
  args: ReadArgs
): ReadOutput & { poisoned: boolean } {
  const out = evaluateOn(qjs, args.timeoutMs, (scope) => readPage(scope, args));
  return { ...out, result: 'allow' in out.result ? toPageFault(out.result) : out.result };
}

function toPageFault(result: HookResult): ReadResult {
  if (result.allow || result.cause === 'denied')
    return { kind: 'fault', cause: 'invalid_result', detail: 'unexpected hook result' };
  return { kind: 'fault', cause: result.cause, detail: result.detail };
}

function readPage(scope: CallScope, args: ReadArgs): ReadResult | HookResult {
  const { ctx, keep, wasInterrupted, pastDeadline } = scope;
  const loaded = loadModule(scope, args.source);
  if ('allow' in loaded) return loaded;

  const fn = keep(ctx.getProp(loaded.ns, 'default'));
  if (ctx.typeof(fn) !== 'function') {
    return fault('error', 'the module has no default export function');
  }

  // The runner's measured work pushes the deadline back, never past the page's allowance.
  let allowanceLeft = args.hostAllowanceMs;
  const credit = (ms: number) => {
    const c = Math.min(ms, allowanceLeft);
    if (c <= 0) return;
    allowanceLeft -= c;
    scope.extend(c);
  };

  const { collection, app, from, viewer, docs } = args.page;
  const results: ReadDocResult[] = [];
  for (const doc of docs) {
    const clock = new DocClock(credit);
    const { key, body, version, createdAt, updatedAt, author, parent } = doc;
    const inputJson = JSON.stringify({
      op: 'read',
      collection,
      app,
      from,
      viewer,
      key,
      body,
      version,
      createdAt,
      updatedAt,
      author,
      ...(parent === undefined ? {} : { parent }),
    });
    const r = readOne(scope, loaded, fn, inputJson, clock);
    clock.settleOutput();
    if ('allow' in r) return r;
    // Between documents: a swallowed interrupt, or a deadline passed with no interrupt at all (the
    // document's work was native and never polled), ends the page here, not after the last one.
    if (wasInterrupted() || pastDeadline()) return fault('timeout', 'interrupted at the deadline');
    results.push({ key, ...r });
  }
  return { kind: 'docs', docs: results };
}

/**
 * One document's credits. The INPUT phase (building, copying in and parsing the input, up to the
 * author's call) is measured and credited in full. The author's call is never credited. The
 * OUTPUT phase (from serialising the call's output to the end of the document) is the author's,
 * less READ_OUTPUT_MS_PER_KIB per KiB of output text produced, and never more than the phase
 * measured: the measurement only caps the credit, it never earns it. So time an output spends
 * serialising beyond that rate (many `undefined` keys, deep nesting, a toJSON whose work is one
 * native call) is the author's whether or not it ran author code.
 */
class DocClock {
  private readonly start = performance.now();
  private outputStart: number | null = null;
  private outputBytes = 0;
  private readonly credit: (ms: number) => void;

  constructor(credit: (ms: number) => void) {
    this.credit = credit;
  }

  /** The input is parsed and the author's call is next: credits the input phase. */
  settleInput(): void {
    this.credit(performance.now() - this.start);
  }

  /** The author's call returned; serialising its output starts the output phase. */
  startOutput(): void {
    this.outputStart = performance.now();
  }

  /** The output text copied out of the VM was `bytes` UTF-8 bytes. */
  produced(bytes: number): void {
    this.outputBytes = bytes;
  }

  /** The document is done: credits the output phase at the per-KiB rate (zero if never reached). */
  settleOutput(): void {
    if (this.outputStart === null) return;
    const measured = performance.now() - this.outputStart;
    const bytes = Math.min(this.outputBytes, MAX_READ_OUTPUT_BYTES);
    this.credit(Math.min(measured, (bytes / 1024) * READ_OUTPUT_MS_PER_KIB));
  }
}

type DocOutcome =
  | { body: Record<string, unknown> }
  | { hide: true; cause?: ReadDocCause }
  | HookResult;

/** A VM error on one document: a page fault if it spent the page, else that document hidden. */
function perDoc(r: HookResult, as: ReadDocCause): DocOutcome {
  if (!r.allow && r.cause !== 'denied' && PAGE_FAULTS.has(r.cause)) return r;
  return { hide: true, cause: as };
}

function readOne(
  scope: CallScope,
  { engine, json, parse, stringify }: LoadedModule,
  fn: QuickJSHandle,
  inputJson: string,
  clock: DocClock
): DocOutcome {
  const { ctx, wasInterrupted } = scope;
  const held: QuickJSHandle[] = [];
  const hold = (h: QuickJSHandle) => {
    held.push(h);
    return h;
  };
  const vmError = (err: QuickJSHandle) => classifyVmError(ctx, hold(err), wasInterrupted(), engine);
  try {
    const parsed = ctx.callFunction(parse, json, hold(ctx.newString(inputJson)));
    if (parsed.error) return perDoc(vmError(parsed.error), 'error');
    // The input's build, copy and parse were the runner's: credited before the author's call.
    clock.settleInput();

    const called = ctx.callFunction(fn, ctx.undefined, hold(parsed.value));
    if (called.error) return perDoc(vmError(called.error), 'error');
    const out = hold(called.value);

    const outState = ctx.getPromiseState(out);
    if (isPromiseState(outState)) {
      if (outState.type === 'fulfilled') hold(outState.value);
      if (outState.type === 'rejected') hold(outState.error);
      return { hide: true, cause: 'invalid_result' };
    }

    // Serialised inside the VM, so getters and toJSON run under the page's limits, on the
    // author's clock: only the output's size earns credit back (`clock.produced`, below).
    clock.startOutput();
    const serialised = ctx.callFunction(stringify, json, out);
    if (serialised.error) return perDoc(vmError(serialised.error), 'invalid_result');
    const text = hold(serialised.value);
    if (ctx.typeof(text) !== 'string') return { hide: true, cause: 'invalid_result' };
    // UTF-16 units, measured inside the VM before the text is copied out of it: more units than
    // the byte cap is certainly too many bytes, and it bounds the copy.
    const units = hold(ctx.getProp(text, 'length'));
    // Too many earns nothing: it is never copied.
    if (ctx.getNumber(units) - BODY_ENVELOPE > MAX_READ_OUTPUT_BYTES) {
      return { hide: true, cause: 'invalid_result' };
    }
    const copied = ctx.getString(text);
    // Then UTF-8 bytes, the unit the stored-document cap is in.
    const bytes = Buffer.byteLength(copied, 'utf8');
    clock.produced(bytes);
    if (bytes - BODY_ENVELOPE > MAX_READ_OUTPUT_BYTES) {
      return { hide: true, cause: 'invalid_result' };
    }
    return validateReadReturn(copied);
  } finally {
    let failed = false;
    for (const h of held.reverse()) {
      try {
        if (h.alive) h.dispose();
      } catch {
        failed = true;
      }
    }
    // eslint-disable-next-line no-unsafe-finally
    if (failed) throw new SandboxDisposeError('disposing a document of the page failed');
  }
}

/**
 * The JSON text one call's output serialised to. Exactly two shapes are valid: `{"body": <a plain
 * object>}` and `{"hide": true}`, with no other key. Anything else hides the document as
 * `invalid_result`.
 */
export function validateReadReturn(
  text: string
): { body: Record<string, unknown> } | { hide: true; cause?: ReadDocCause } {
  const invalid = { hide: true, cause: 'invalid_result' } as const;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return invalid;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return invalid;
  const keys = Object.keys(v);
  if (keys.length !== 1) return invalid;
  const o = v as { body?: unknown; hide?: unknown };
  if (keys[0] === 'hide') return o.hide === true ? { hide: true } : invalid;
  if (keys[0] !== 'body') return invalid;
  const body = o.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return invalid;
  return { body: body as Record<string, unknown> };
}
