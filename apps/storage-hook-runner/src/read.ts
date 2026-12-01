import type { QuickJSHandle, QuickJSWASMModule } from 'quickjs-emscripten-core';
import { MAX_READ_BODY_CHARS, readDeadlineMs } from './limits.ts';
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
 * page (`readDeadlineMs`), and every document is called in the same context, so state a hook keeps
 * in its module carries from one document to the next within a page, but never to another page.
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

export type ReadArgs = { source: string; timeoutMs: number; page: ReadPage };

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
 * output's length minus this is exactly the body's.
 */
const BODY_ENVELOPE_CHARS = '{"body":}'.length;

/** One page on a fresh runtime and context inside `qjs`. */
export function evaluateReadOn(
  qjs: QuickJSWASMModule,
  args: ReadArgs
): ReadOutput & { poisoned: boolean } {
  const out = evaluateOn(qjs, readDeadlineMs(args.timeoutMs, args.page.docs.length), (scope) =>
    readPage(scope, args)
  );
  return { ...out, result: 'allow' in out.result ? toPageFault(out.result) : out.result };
}

function toPageFault(result: HookResult): ReadResult {
  if (result.allow || result.cause === 'denied')
    return { kind: 'fault', cause: 'invalid_result', detail: 'unexpected hook result' };
  return { kind: 'fault', cause: result.cause, detail: result.detail };
}

function readPage(scope: CallScope, args: ReadArgs): ReadResult | HookResult {
  const { ctx, keep, wasInterrupted } = scope;
  const loaded = loadModule(scope, args.source);
  if ('allow' in loaded) return loaded;

  const fn = keep(ctx.getProp(loaded.ns, 'default'));
  if (ctx.typeof(fn) !== 'function') {
    return fault('error', 'the module has no default export function');
  }

  const { collection, app, from, viewer, docs } = args.page;
  const results: ReadDocResult[] = [];
  for (const doc of docs) {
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
    const r = readOne(scope, loaded, fn, inputJson);
    if ('allow' in r) return r;
    // A swallowed interrupt (see evaluateOn) ends the page here, not after the last document.
    if (wasInterrupted()) return fault('timeout', 'interrupted at the deadline');
    results.push({ key, ...r });
  }
  return { kind: 'docs', docs: results };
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
  inputJson: string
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
    const called = ctx.callFunction(fn, ctx.undefined, hold(parsed.value));
    if (called.error) return perDoc(vmError(called.error), 'error');
    const out = hold(called.value);

    const outState = ctx.getPromiseState(out);
    if (isPromiseState(outState)) {
      if (outState.type === 'fulfilled') hold(outState.value);
      if (outState.type === 'rejected') hold(outState.error);
      return { hide: true, cause: 'invalid_result' };
    }

    // Serialised inside the VM, so getters and toJSON run under the page's limits.
    const serialised = ctx.callFunction(stringify, json, out);
    if (serialised.error) return perDoc(vmError(serialised.error), 'invalid_result');
    const text = hold(serialised.value);
    if (ctx.typeof(text) !== 'string') return { hide: true, cause: 'invalid_result' };
    // Measured inside the VM, before the text is copied out of it.
    const length = hold(ctx.getProp(text, 'length'));
    if (ctx.getNumber(length) - BODY_ENVELOPE_CHARS > MAX_READ_BODY_CHARS) {
      return { hide: true, cause: 'invalid_result' };
    }
    return validateReadReturn(ctx.getString(text));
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
