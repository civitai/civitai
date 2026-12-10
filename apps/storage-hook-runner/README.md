# storage-hook-runner

Evaluates App Storage **permission hooks**: a small, author-written JavaScript module that an app
declares per collection and that decides whether a write may proceed. The civitai write path calls
this service once per hooked write; the hook never runs inside the civitai web process.

It also evaluates **read hooks** (`RUNNER_MODE=read`, `POST /v1/read`): a module that transforms
or hides each stored document of a page before a viewer sees it.

The runner is a pure function service. It holds no data, opens no connections and needs no
network egress: civitai sends the hook source with every call and the runner checks it against
the sha256 the approved manifest pinned.

## Contract

### Request: `POST /v1/check`

Header `x-storage-hook-sig: hex(HMAC-SHA256(secret, rawBody))`. Body (JSON, strict: unknown or
missing fields are a 400):

| field        | type                          | notes                                                                                                                     |
| ------------ | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `ts`         | integer                       | unix seconds, inside the signed body; must be within ±60 s of the runner's clock                                          |
| `appId`      | string                        | the app's blockId                                                                                                         |
| `collection` | string                        |                                                                                                                           |
| `op`         | `create` \| `put` \| `delete` |                                                                                                                           |
| `sha256`     | 64 lowercase hex              | must equal sha256 of the UTF-8 bytes of `source`                                                                          |
| `source`     | string                        | the hook module, at most 64 KiB (UTF-8)                                                                                   |
| `timeoutMs`  | number, optional              | clamped to [1, 500]; default 50                                                                                           |
| `input`      | object                        | the hook's argument, below; `input.op`, `input.collection` and `input.app.blockId` must match `op`, `collection`, `appId` |

`input` (every key present but `parent`, which only a viewer-keyed collection sends; `null` where
there is nothing). The tally ops (`increment`, `mark`, `unmark`) were removed from App Storage, so
`tally` is always `null`; anything else there is a 400 `bad_request`:

```ts
{
  op, collection,
  key: string,                       // pre-generated for create
  before: Json | null,               // stored data before the write
  after: Json | null,                // data after the write (null for delete)
  doc: Record<string, unknown> | null, // stored doc metadata (version, author kind; counters and marks always {})
  tally: null,                       // always null: the tally ops were removed
  viewer: { userId: number },
  app: { blockId: string },
  from: string | null,               // importing app's blockId on an imported write
  parent?: string | null,            // viewer-keyed collections only: the @me write's parent key
}
```

### Response

Every response, success or refusal, is signed the same way in `x-storage-hook-sig` and carries
`ts` and `req` = sha256 of the raw request body, so a response cannot be forged by a spoofed
responder or replayed onto another request. The caller must verify both.

`200`:

```json
{ "ts": 1800000000, "req": "<sha256 of request body>", "elapsedMs": 0.7, "result": <result> }
```

| `result`                                          | meaning                                                                                                                                              | caller maps to                            |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `{allow: true}`                                   | the write may proceed                                                                                                                                | write                                     |
| `{allow: false, cause: "denied", reason}`         | the hook refused                                                                                                                                     | `hook_rejected` with `reason`             |
| `{allow: false, cause: "error", detail}`          | the hook threw, failed to load (syntax error, `import`, a `ReferenceError` such as `fetch`), has no default export function, or used top-level await | `hook_rejected`, generic reason, refunded |
| `{allow: false, cause: "timeout", detail}`        | stopped by the interrupt handler at its deadline (including an interrupt the engine swallowed, for example inside `Error.prepareStackTrace`)         | same                                      |
| `{allow: false, cause: "oom", detail}`            | exceeded the 16 MiB heap (the engine's own out-of-memory error, identified by prototype; a look-alike thrown by the hook is `error`)                 | same                                      |
| `{allow: false, cause: "stack_overflow", detail}` | exceeded the stack cap                                                                                                                               | same                                      |
| `{allow: false, cause: "invalid_result", detail}` | returned anything but the two valid shapes, including a Promise                                                                                      | same                                      |

`detail` is for the author's logs, never for end users. `reason` is author text shown to users.
It is clipped to its first 400 UTF-16 units (bounding the work; a high surrogate left at the cut
is dropped), then control characters, bidi marks and controls, U+2028/U+2029 and U+FEFF are
stripped, then it is truncated to 200 code points. If nothing but whitespace is left, the result
is `invalid_result` with detail `deny reason is empty`.

**Author fault versus runner fault.** Every 200 `result` above is the AUTHOR's: the hook's own
code produced it, and a refusal is `hook_rejected`. A non-2xx answer is a RUNNER fault: the
runner could not produce a trustworthy answer, and the caller says `hook_unavailable`. In
particular, these are runner faults, never `timeout`:

- the worker **backstop** firing (`worker_terminated`, 500): the interrupt handler is what bounds
  a hook's time, so a call that outran it by 100 ms means native work that never polled it or a
  worker starved of CPU, and the author is not blamed for either;
- a failure creating or disposing the call's QuickJS runtime or context, or of the trusted setup
  that runs before the author's code (the engine checks, the remix prelude) (`worker_crashed`, 500):
  the call's computed answer is discarded, never returned, so it can never leak an allow;
- a full queue or an app over its share of it (`overloaded`, 503).

The time budget covers the hook's EVALUATION only. The source is compiled once with the deadline
disarmed, and the evaluation compiles it again (quickjs-emscripten cannot run an already compiled
module), which can run slower than the first. So the effective deadline, counted from the end of
that first compile, is

`timeoutMs + COMPILE_ALLOWANCE_FACTOR × compileMs + COMPILE_ALLOWANCE_FLOOR_MS`

where `compileMs` is the measured first compile (constants in `src/limits.ts`).

**Caller timeout.** A client-side timeout must allow for the compile allowance plus the backstop,
not just `timeoutMs`. The backstop answers 500 at `timeoutMs + BACKSTOP_MS` after the call reaches
a worker, which also caps the compile allowance, so size the client timeout as at least
`timeoutMs + BACKSTOP_MS`, plus time queued behind other calls and the network round trip.

Non-2xx answers mean the runner did not evaluate. The caller maps every one of them, and any
transport failure or unverifiable response, to `hook_unavailable` (fail closed):

| status | `error.code`                                      |
| ------ | ------------------------------------------------- |
| 400    | `bad_request`, `source_too_large`, `sha_mismatch` |
| 401    | `bad_signature`, `stale_timestamp`                |
| 413    | `body_too_large` (256 KiB; read mode 8 MiB)       |
| 423    | `quarantined` (remix and read only: below)        |
| 500    | `worker_crashed`, `worker_terminated`             |
| 503    | `overloaded`, `shutting_down`                     |

### Remix replay: `POST /v1/remix/replay`

Replays a civitai remix app: a module whose default export is
`defineRemixApp({ async run(ctx) { ... } })`. `run` asks for steps through `ctx.workflow(request)`
and `ctx.ask(spec)`; the caller keeps a log of each step's result and replays the app from the
start over that log every time the run moves on. The runner only replays: it records each call the
app makes and answers it from the log, stopping at the first call with no entry. It checks nothing
about the steps themselves. The caller checks every step and output it gets back, since an app can
change anything inside the VM.

Signed, timestamped and answered exactly as `/v1/check` is (same header, same `ts` and `req`, same
non-2xx codes), except that a call the backstop terminates answers 423 `quarantined`, not 500
`worker_terminated`, and so does every later call for that `appId` and `sha256` for 10 minutes (see
"A remix call's backstop" below). Its `error.tripped` is `true` on the one call that started the
quarantine and `false` on every other refusal of it (cached, a call still queued when the
quarantine started, which never reaches a worker, or a call admitted alongside that the backstop
also terminated); a caller counting faults counts only trips. A call the backstop terminates
after its worker used less CPU than the call's budget was starved by other work on the pod, not
stopped by its own code: it answers 500 `worker_terminated` and quarantines nothing. Body (strict):

| field    | type             | notes                                                                                                                      |
| -------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `ts`     | integer          | as `/v1/check`                                                                                                             |
| `appId`  | string           | the remix row's blockId                                                                                                    |
| `sha256` | 64 lowercase hex | of `source`                                                                                                                |
| `source` | string           | the app module, at most 32 KiB (UTF-8)                                                                                     |
| `input`  | object           | `{ source: { imageId, url, width, height }, base: Log, branches?: Log[], autoAnswer?: 'first', references?: Reference[] }` |

A `Log` is up to 16 entries, each `{ type: 'workflow', result: { workflowId, images: [{ url, width?, height? }] } }`
(`workflowId` at most 128 characters, at most 16 images, URLs at most 2048 characters, sizes positive
integers up to 100,000) or `{ type: 'ask', answer }` (a string of at most 1000 characters, or a non-negative integer). The runner replays `base`, then `base` followed by
each branch (at most 12, each with `base` at most 16 entries): how the caller prices a choice's
options in one call. With `autoAnswer: 'first'`, each ask past the log is answered with its first
answer (a choice's first option, a pick's first image, an image ask's `0`, the text `remix`) until
the first workflow.

An `image` ask's logged answer is handed to the app as: `''` → `null` (a skip); `0` → the source's
`{ url, width, height }`; an id listed in `references` → that reference's `{ url, width, height }`;
any other id → the replay stops at that ask, unanswered, so the caller can load it and call again.
A `Reference` is `{ imageId, url, width, height }`, at most 4, and its `url` must be a handle
`remix-image:<n>`, never an image's address. The host hands the source's `url` as the handle
`remix-image:0` too; the runner passes it through unchecked. Each ask's spec is copied once when the app makes the
call, and that copy is both what the app is answered by and what the result carries.
A choice's first option value is the app's own: unless it is a string of at most 1000 characters or
a non-negative safe integer, the replay is the app's `invalid_result`.

`200` answers `{ ts, req, elapsedMs, results }`, one result per replay in order:

| result                           | meaning                                                                                                                                                                                                                      |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ effects }`                    | the app's calls up to the one the log has no entry for (the last); an auto-answered ask carries its `answer`; at most 17, the 17th past the limit                                                                            |
| `{ effects, done: { outputs } }` | `run` returned `outputs` after using the whole log                                                                                                                                                                           |
| `{ cause, detail }`              | the app's fault, as for hooks: `error`, `timeout`, `oom`, `stack_overflow`, or `invalid_result` (a `run` that never settles, one that returns before using its log, or a result nested deeper than 16 or longer than 32 KiB) |

The loop is set up before the app's module runs and uses only intrinsics it captured then, so the
common ways around it (catching a stop and going on, `toJSON`, a setter or getter on
`Array.prototype`, replacing `Promise.prototype.then`) do not change what it answers; tests pin
each. It is still the app's own interpreter, though, and the answer is the app's claim, not a fact:
the caller checks every effect and output against its own log before acting on any of it. A call the
log disagrees with (a workflow where the log has an answer) is returned as the last effect, for the
caller to refuse.

### Read hooks: `POST /v1/read`

Runs an app's read hook over ONE page of stored documents: a get is a page of one, a list page up
to 100. The site applies a `readHook` stored in an approved manifest regardless of its `readHooks`
storage switch (that switch only gates declaring one at submit), and fails closed when no read
runner is configured: every read of a present document of that collection answers 503
`hook_unavailable`, never the unhooked document.

Signed, timestamped and answered exactly as `/v1/check` is (same header, same `ts` and `req`, same
non-2xx codes), except that a call the backstop terminates answers 423 `quarantined`
and quarantines its `appId` and `sha256` for 10 minutes, as a remix call does (below). Body
(strict: unknown or missing fields are a 400):

| field        | type             | notes                                                                              |
| ------------ | ---------------- | ---------------------------------------------------------------------------------- |
| `ts`         | integer          | as `/v1/check`                                                                     |
| `appId`      | string           | the app's blockId                                                                  |
| `collection` | string           |                                                                                    |
| `sha256`     | 64 lowercase hex | of `source`                                                                        |
| `source`     | string           | the read hook module, at most 64 KiB (UTF-8)                                       |
| `timeoutMs`  | number, optional | clamped to [1, 500]; default 50; for the whole PAGE (below)                        |
| `input`      | object           | below; `input.collection` and `input.app.blockId` must match `collection`, `appId` |

```ts
{
  op: 'read',
  collection,
  app: { blockId: string },
  from: string | null,              // importing app's blockId on an imported read
  viewer: { userId: number | null }, // null: signed out
  docs: [                            // 1..100, in the order the caller will show them
    {
      key: string,                   // 1..200 characters
      body: Record<string, unknown>, // the stored document's data
      version: number,               // non-negative integer
      createdAt: string,             // ISO 8601 (Date.prototype.toISOString)
      updatedAt: string,
      author: { kind: 'user', isViewer: boolean } | { kind: 'app' },
      parent?: string | null,        // viewer-keyed collections only, as on a write
    },
  ],
}
```

The hook's default export is called **once per document**, with
`{ op, collection, app, from, viewer, key, body, version, createdAt, updatedAt, author, parent? }`
(`parent` only when the document carried one), and returns exactly one of:

- `{ body }`: the document as this viewer sees it. Any plain object: a full transform. The runner
  checks only the shape; the civitai site validates the body against the collection's schema.
- `{ hide: true }`: the viewer does not see the document.

```js
export default function read({ body, author, viewer }) {
  if (body.private && !(author.kind === 'user' && author.isViewer)) return { hide: true };
  const { email, ...rest } = body;
  return { body: viewer.userId === null ? rest : body };
}
```

`200` answers `{ ts, req, elapsedMs, result }`:

| `result`                           | meaning                                                                                                                                                          |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ kind: 'docs', docs }`           | one entry per input document, in order, each echoing its `key`: `{ key, body }`, `{ key, hide: true }` (the hook hid it) or `{ key, hide: true, cause }` (below) |
| `{ kind: 'fault', cause, detail }` | the PAGE faulted: the caller hides every document of it. `cause` is `timeout`, `oom`, `stack_overflow`, or `error` (the module did not load: below)              |

A document's own fault hides that document and the page goes on: `cause: 'error'` when the call
threw on it, `cause: 'invalid_result'` when its output is not exactly `{ body: <a plain object> }`
or `{ hide: true }` (an array, `null` or a string body, `hide: false`, another key next to either,
a Promise, a `toJSON` that throws), or when its body serialises to more than 64 KiB of UTF-8
(`MAX_READ_OUTPUT_BYTES`: first as UTF-16 units inside the VM, which bounds the copy out, then as
UTF-8 bytes on the copy; a stored body returned unchanged always fits). A whole `200` answer is at
most 8 MiB (`MAX_READ_RESPONSE_BYTES`): not checked at runtime, it follows from 100 results of a
200-character key and a 64 KiB body each, and a test pins that arithmetic and measures the largest
answer. As in check mode, a body key named `__proto__` in the request is dropped by validation
(zod's record), so the hook never sees it. A fault that spends the
page (its deadline, its heap or its stack) or a module that does not load (a syntax error, a throw
at module level, an `import`, top-level await, no default export function) is a page fault, so no
document of a page that faulted is ever served. Fail closed: the caller hides the whole page on
any page fault, refuses the whole read (503 `hook_unavailable`, retryable) on any non-2xx answer
or an answer it cannot verify, and pairs results with its documents by position (the runner
answers 500 `worker_crashed` rather than return a page whose keys do not echo in order).

**One runtime per page, one deadline per page.** Each page gets a fresh QuickJS runtime and
context: the module is compiled once, and every document is called in that context, so module
state carries from one document to the next WITHIN a page and never to another page. Each
document's input is parsed and its output serialised inside the VM, and its handles are disposed
before the next document, so a page never holds more than one document in the 16 MiB heap at once.

**Three clocks** (all in `src/limits.ts`):

1. **The author's: `timeoutMs`** (plus the compile allowance, as for a hook), ONE deadline for the
   whole page. It counts the module's evaluation and, for every document, everything from the
   call of the default export to the end of that document: the call, serialising its output
   (whether or not that runs author code), copying the output out, parsing and validating it, and
   disposing the document's handles. Two credits push it back, together at most the page's
   allowance `readHostAllowanceMs` = 0.25 ms per document + 0.1 ms per KiB of the request:
2. **The runner's credits.**

   - **Input, measured.** Building a document's input, copying it into the VM and parsing it
     there (the author does not choose the stored document) is measured per document as it
     happens and credited in full (about 0.04 ms per KiB for the costliest shape, below).
   - **Output, a fixed rate per KiB produced.** Each document is credited 0.1 ms
     (`READ_OUTPUT_MS_PER_KIB`) per KiB of output text it actually produced (UTF-8 bytes copied
     out, at most 64 KiB). Its output side (serialising to disposing) is measured only to cap
     that: the credit is never more than the measurement, and never earned from it. An output
     that is slow to serialise but small earns nothing: 200,000 `undefined` keys (serialise to
     `{}`), an object nested 3,000 deep, or a `toJSON` doing one heavy native call each ran ~720
     ms at `timeoutMs` 50 when serialisation was credited by measurement, and now end as `timeout`
     near their deadline. An output over the cap in UTF-16 units is never copied and earns
     nothing. The author's own call is never credited. The rate is ~5x the measured realistic
     output side (0.019-0.022 ms per KiB for identity, key-loop redact and deep clone, 62.7 KiB
     many-key documents, dev box; the worst single document 4.4 ms). The price of that headroom:
     an output cheap to serialise (one long string) earns up to 6.4 ms per document it did not
     spend, inside the page's allowance.

   Past the allowance the runner's work spends the author's time, so a much slower host ends a
   large page as a clean `timeout`, never at the backstop.

3. **The backstop**, from dispatch: `readBudgetMs` = `timeoutMs` + the allowance + 0.1 ms per KiB
   for copying the page into the worker and the answer out (structured clone, outside the VM;
   measured 0.012-0.06 ms per KiB, warm vs cold) + 30 ms (runtime setup, the compile-only pass and
   allowance, disposal), plus 100 ms. It is above the latest the deadline can reach plus the work
   outside it, so a page whose hook polls the interrupt, or ends between documents, never reaches
   it.

**Between documents the page checks the deadline itself**, not only whether the interrupt fired:
a hook whose per-document work is one native call (which never polls the interrupt, e.g. a large
`indexOf`) ends as `timeout` at most one document past its deadline instead of running on to the
backstop and getting its source quarantined. Only a single native call that outruns the backstop
on its own (e.g. `a.length = 2 ** 32 - 1; a.includes(1)`) still answers 423.

**Large documents and `timeoutMs`.** `timeoutMs` bounds the author's CPU honestly, so what fits a
page depends on what the hook does per document. Measured (one dev-box run, over HTTP, pool of 1,
default 50 ms) on the costliest realistic shape, 62.7 KiB documents of ~1,350 small keys each:
the largest page served was 100 documents (the contract's largest) for an identity hook
(`{ body: d.body }`) and for a key-loop redact (copy every key, null some), and ~35 for a deep
clone (`JSON.parse(JSON.stringify(d.body))`, ~1.5 ms of the author's own call per document; 37 by
bisection, but served only 2/20 there). A caller reading pages of large documents through a hook
that does real per-key work should send a larger `timeoutMs` (up to 500). The benchmark
(`RUNNER_BENCH=1`) measures these sizes and times.

Measured (one dev-box run, `RUNNER_BENCH=1`, pool of 1, p50 / p99): small documents over HTTP, a
1 KiB hook 0.53 / 3.01 ms for 1 document, 0.96 / 1.53 ms for 25, 2.12 / 3.89 ms for 100; a 64 KiB
hook 2.78 / 5.75, 2.99 / 5.36 and 3.86 / 6.39 ms. 100 documents of one ~63 KiB string each, 64 KiB
hook, default `timeoutMs`: 64 / 84 ms in the worker, 98 / 121 ms over HTTP (n=50). The realistic
shape (100 documents of 62.7 KiB, ~1,350 keys each, 6.4 MB request), n=20, with the per-KiB
output credit: identity 241 / 296 ms in the worker and 609 / 694 ms over HTTP; key-loop redact
274 / 303 and 634 / 715 ms; both served 20/20 against a deadline that can reach 703 ms and a
backstop of 1,461 ms. Dispatch to answer (the backstop's span) for those pages measured, in an
earlier run, 343-807 ms (identity) and 395-444 ms (redact). The rest of the HTTP time is the
request thread parsing, validating and hashing the 6.4 MB body and signing the answer, outside
any worker.

### The hook

One self-contained ES module whose **default export** is a synchronous function:

```js
export default function check({ op, before, after }) {
  if (before && before.locked) return { allow: false, reason: `${op}: card is locked` };
  if (after && typeof after.title === 'string' && after.title.length > 80)
    return { allow: false, reason: 'title too long' };
  return { allow: true };
}
```

Available: ECMAScript built-ins only (the QuickJS-NG engine). Not available: `import`, `require`,
`fetch`, timers, `queueMicrotask`, `performance`, `InternalError`, `console`, `process`, or any
host function.
Every call gets a fresh QuickJS runtime and context, so nothing a hook can see (globals, module
state, prototype changes, heap objects) carries over from one call to the next.

## Isolation and limits

All bounds live in `src/limits.ts`.

| bound     | value                                                                                                                                                                                                                                                                                                         | enforced by                                                                                                                                                                                                                      |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| heap      | 16 MiB                                                                                                                                                                                                                                                                                                        | `runtime.setMemoryLimit`                                                                                                                                                                                                         |
| stack     | 256 KiB                                                                                                                                                                                                                                                                                                       | `runtime.setMaxStackSize` (see below)                                                                                                                                                                                            |
| time      | `timeoutMs`, [1, 500], default 50, evaluation only (a remix replay: 50, its awaits included; a read page: `timeoutMs` of the author's time for the whole page; each document's measured input work, and 0.1 ms per KiB of output produced, added back up to 0.25 ms per document + 0.1 ms per KiB of request) | interrupt handler (uncatchable; `catch`/`finally` cannot resume; a swallowed interrupt still ends as `timeout`)                                                                                                                  |
| backstop  | `timeoutMs` + 100 ms (a remix call: (50 + 30) ms per replay + 50 ms + 100 ms; a read page: `timeoutMs` + 0.25 ms per document + 0.2 ms per KiB of request + 30 ms + 100 ms, 423 and quarantined like remix)                                                                                                   | the pool terminates and replaces the worker; answered 500 (a remix call: 423 `quarantined`, and that app's source is refused for 10 minutes, unless the worker used less CPU than the call's budget: then 500 and no quarantine) |
| per app   | ⌈`MAX_QUEUE` / 4⌉ calls queued plus in flight (remix mode: 4; read mode: half of `POOL_SIZE`, at least 1)                                                                                                                                                                                                     | the pool; past it that app gets 503 while others proceed                                                                                                                                                                         |
| source    | 64 KiB (a remix app 32 KiB)                                                                                                                                                                                                                                                                                   | request validation                                                                                                                                                                                                               |
| body      | 256 KiB (read mode: 8 MiB)                                                                                                                                                                                                                                                                                    | Fastify `bodyLimit`                                                                                                                                                                                                              |
| read page | 1..100 documents; an output body at most 64 KiB of UTF-8; an answer at most 8 MiB (derived)                                                                                                                                                                                                                   | request validation; UTF-16 units inside the VM, then UTF-8 bytes on the copy                                                                                                                                                     |

- **A fresh QuickJS runtime per call, inside one shared WebAssembly instance per worker.** The
  QuickJS WASM is compiled once per worker and instantiated once; each call creates and disposes
  its own runtime and context, which own every JS-visible object. This was chosen for latency: a
  fresh instance per call measured p50 3.05 / p99 35.7 ms against 0.71 / 4.96 ms for a fresh
  runtime (1 KiB hook, one CI run). The accepted residual
  risk: calls on one worker share the instance's linear memory, so a QuickJS memory-safety bug
  could read freed memory from an earlier call.
- **A remix call's backstop** allows each replay 30 ms beyond its 50 (the compile-only pass,
  the compile allowance and floor, runtime setup and disposal) and the call 50 ms for its fresh
  instance, so a looping app's own timeouts do not add up to a runner fault: 13 looping replays
  measured 732-754 ms for the call against its 1,190 ms backstop (63-byte and 28 KiB apps, 10
  calls each, one dev-box run). Native work that never polls
  the interrupt still reaches the backstop: `const a = []; a.length = 2 ** 32 - 1; a.includes(1);`
  walks the holes inside QuickJS and runs on past any deadline. That call, and every remix call
  for the same `appId` and `sha256` for the next 10 minutes (`REMIX_QUARANTINE_MS`, kept per process), answer
  423 `quarantined`, so one app cannot keep killing workers; the caller says "unavailable right
  now" for that app. The backstop reads the worker thread's own CPU time on the call
  (`Worker.cpuUsage()`, which the OS answers even while the thread is stuck in native code): below
  the call's budget, the wall clock ran out on a busy pod, so the call answers 500
  `worker_terminated` and nothing is quarantined. The quarantine is checked again when a queued
  call reaches the front of the queue, so calls queued behind a trip never run.
- **Releasing a quarantine.** Nothing releases one early: no route, no flag. A quarantined
  source runs again when its 10 minutes expire, when the pod restarts (the list is in-process), or
  when the app ships a new source (a new `sha256` starts clean). An app quarantined by mistake is
  released the same ways.
- **A remix call gets more.** Every replay gets its own fresh runtime and deadline, and every
  remix call a fresh WebAssembly instance (measured above as the instance-per-call cost), since
  an author sees what their own unreviewed app returns. `Date` and `Math.random` are removed
  before the app's module runs, so it is a pure function of its input, which replay relies on.
  Pick of four, 13 replays in one call over HTTP: p50 12.4 / p99 33.2 ms (n=200, one local run)
  against its 1,190 ms backstop.
- **When the shared instance is replaced.** After a call that leaves the VM other than by a clean
  in-VM exception: a throw out of the WASM boundary (a WASM trap, a host stack overflow), a
  failure creating the runtime or context, a failure disposing them, or a failed instantiation.
  The instance's state is unknown after those, so the worker instantiates a new one. A trap during
  the hook's own run still answers with the author's refusal; the others are runner faults (500). A throw, out of memory, an in-VM
  stack overflow or the interrupt are clean exceptions and keep the instance; tests pin that the
  next call on the same worker behaves normally after each of them.
- **No bytecode cache.** quickjs-emscripten 0.32.0 has no public bytecode serialise API, and
  caching a runtime would break isolation, so the hook is compiled on every call (the benchmark measures that
  at 1 KiB and 64 KiB).
- **Why 256 KiB of stack, not 512.** Measured on Node 24.21: with 512 KiB QuickJS recurses deeper
  than the host V8 stack allows, so unbounded recursion overflows the host instead of raising
  in-VM. 256 KiB raises in-VM at ~1,486 frames. A host overflow is still caught, answered as
  `stack_overflow`, and the worker's instance is replaced.
- **Why a backstop.** The interrupt handler runs only when QuickJS polls it. A single native
  operation does not: an allocation loop near the heap cap was measured running 1.3 s with one
  poll against a 50 ms deadline. The backstop bounds that case, and answers it as a runner fault
  (500 `worker_terminated`); a remix call answers 423 `quarantined` (below).
- Worker pool: `POOL_SIZE` workers, one evaluation each, plus a FIFO queue of `MAX_QUEUE`
  (default 64); past it the answer is 503. The `POOL_SIZE` default is the container's CPU quota
  (cgroup v2 `/sys/fs/cgroup/cpu.max`, rounded up, capped at the cores Node sees), else
  `availableParallelism()`: that alone reports the node's cores, which would start one worker
  per node core in a 1-CPU pod. One app may hold at most `MAX_PER_APP` (default ⌈`MAX_QUEUE` /
  4⌉ in check mode, 4 in remix mode, half of `POOL_SIZE` (at least 1) in read mode: a large
  read page can hold a worker for over a second, so one app never holds every worker) calls
  queued plus in flight.
- **Known limit: a read body is parsed on the request thread, before dispatch.** Fastify's JSON
  parse, the HMAC check and the request's validation of a read body (up to 8 MiB) run on the main
  event loop, outside any worker and unbounded by the backstop: 54-96 ms for a 6.4 MB page of 100
  62.7 KiB many-key documents (dev box, 8 runs), so about 100 ms per maximum page, during which
  the process serves nothing else. Concurrent large pages queue on it. A later change may cap
  concurrent large-body parses or move the parse into the worker.
- Worker replacement: a worker that dies while serving, or is terminated by the backstop, is
  replaced at once. A replacement that fails to start is retried with exponential backoff (100 ms
  doubling to 30 s). A worker that fails during the initial start fails startup instead.

## Operations

A process serves ONE signed route, set by the required `RUNNER_MODE`: `check` serves only
`POST /v1/check`, `remix` only `POST /v1/remix/replay`, `read` only `POST /v1/read`; the others
answer 404. Without it, or with any other value, the runner refuses to start (`RUNNER_MODE must be
check, remix or read`). Remix code is unreviewed, so it runs in its own deployment, with its own
URL and secret, never on the pool that answers permission checks. Read hooks run on a pool of
their own too, so a read page never queues ahead of a permission check.

| route                   | port                  | meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/check`        | `PORT` (8080)         | evaluate (mode `check`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /v1/remix/replay` | `PORT`                | replay (mode `remix`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `POST /v1/read`         | `PORT`                | read page (mode `read`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GET /healthz`          | `PORT`                | liveness: 503 once the pool has had no ready worker for 30 s (replacements keep failing), so the pod is restarted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET /readyz`           | `PORT`                | at least one worker is ready, and the served route's built-in self-test answers correctly: in check mode the hooks allow, deny and an infinite loop stopped by the interrupt handler; in remix mode an app that finishes over its log, one handed an image answer through the request contract, and one whose loop the interrupt stops, through the same replay code; in read mode a page with one document transformed and one hidden, and a page whose loop the interrupt stops. The self-test runs on a worker thread of its own, not through the pool and not on the request thread, so a saturated pool is still ready and a self-test never holds up a request; a self-test that has not answered in 5 s (`SELF_TEST_DEADLINE_MS`) reports not ready and the next one starts a new worker; its result is reused for 5 s |
| `GET /metrics`          | `METRICS_PORT` (9091) | Prometheus                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Metrics:

- `storage_hook_runner_calls_total{app,collection,op,outcome}`: outcome is `allow`, `deny` or a
  fault cause. A remix replay counts once, as `collection="remix"`, `op="replay"`, with outcome
  `effect`, `done` or a fault cause. A read page counts once, as `op="read"`, with outcome `docs`
  or its page-fault cause.
- `storage_hook_runner_read_docs_total{app,collection,outcome}`: the documents of a read page that
  answered `docs`: `served`, `hidden` (the hook hid it), `error` or `invalid_result`. A page fault
  counts no documents.
- `storage_hook_runner_call_duration_seconds{op,outcome}`: evaluation time inside the worker (hooks
  and read pages; `op` is the write op, or `read`).
- `storage_hook_runner_sig_rejected_total{reason}`: `bad_signature`, `stale_timestamp`.
- `storage_hook_runner_requests_refused_total{reason,app}`: other non-2xx answers. `app` is empty
  until the request is authenticated and validated.
- `storage_hook_runner_worker_terminated_total{app}`: backstop terminations.
- `storage_hook_runner_pool_workers{state}`, `storage_hook_runner_queue_depth`.

Environment: see `.env.example`. `STORAGE_HOOK_RUNNER_SECRET` (at least 32 characters) and
`RUNNER_MODE` (`check`, `remix` or `read`) are required; the secret signs requests (caller side) and
responses (here).

The service needs no egress at all. Deployment manifests are kept outside this repository.

## Build and release

```sh
pnpm --filter @civitai/storage-hook-runner-app build      # tsup → dist/server.js + dist/worker.js
docker build -f apps/storage-hook-runner/Dockerfile -t civitai-storage-hook-runner .
```

The image is built from a `storage-hook-runner-vX.Y.Z` tag, as the other apps in this repo are,
once the in-cluster tag build knows this app's tag prefix. Until then a pushed tag builds nothing,
so cut the first tag only after that build entry is live. `pnpm run release:storage-hook-runner`
(`:minor`, `:major`) bumps this package's version and cuts that tag with `scripts/release-app.mjs`.
The first tag, `storage-hook-runner-v0.0.1`, matches the version already in `package.json`, so it
is cut directly (not through the script, which would bump it to 0.0.2 first).

CI: `.github/workflows/storage-hook-runner-image.yml` builds the image on PRs and `main` without
pushing it, then runs it with a read-only root filesystem as uid 1001, once per `RUNNER_MODE`, and requires
`/readyz` and `/healthz` to answer 200 and the other mode's route to answer 404. It also requires
a start without the secret, and one without `RUNNER_MODE`, to fail.

## Tests

`pnpm --filter @civitai/storage-hook-runner-app test` (vitest, project `app:storage-hook-runner`;
CI runs it in the "App suites" workflow). The suites use real worker threads and real WASM
instances.

The benchmark, `src/__tests__/benchmark.test.ts`, is skipped unless `RUNNER_BENCH=1` is set, so
CI does not run it. Run it with:

```sh
RUNNER_BENCH=1 pnpm --filter @civitai/storage-hook-runner-app exec vitest run src/__tests__/benchmark.test.ts
```

It prints `BENCH` lines with per-call p50/p99 (runtime-per-call as the runner does it, a fresh
instance per call for comparison, end to end over HTTP, and read pages of 1, 25 and 100 documents
with 1 KiB and 64 KiB hooks, and the largest page of realistic 62.7 KiB many-key documents each
of three hooks is served at) and asserts only correctness. Add `--reporter=verbose --silent=false`
if your reporter hides passing tests' output.
