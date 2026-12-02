// App Storage READ HOOKS on the read path: what a viewer is served from a collection with a
// `readHook`, and the client of the storage-hook-runner's read mode (`POST /v1/read`,
// apps/storage-hook-runner/README.md "Read hooks", wire contract `ReadRequest` in its
// `src/contract.ts`).
//
// WHERE IT RUNS (`doc-store-api.ts`, `run()`): between the store read and `presentDocs`, for the
// three viewer reads only: `get` (and `@me`, which is a get at the derived key), `getMany` and
// `list`. ONE runner call per page: a get is a page of one, a batch get or a list page up to 100.
// The store read before it has already applied serve-time migration, content levels, moderation
// hiding and private-media redaction, so the hook only ever sees what this viewer could have been
// served without it.
//
// WHAT IT DOES NOT RUN ON (the hook shapes VIEWER reads, nothing else): a write's echo, the write
// path's `before` read (`readBefore` in `doc-store-hook.ts`: a permission hook decides on the
// STORED body), moderator views, the report API, the rater, maintenance, migrations, backfills,
// purges, `exportMyAppRecords`, `shared-item-key`, and the app-data shadow (skipped for a
// read-hooked collection: it would compare the transformed page against untransformed streams).
// Nor on the readers that serve documents WITHOUT the site: the registry adapter's private,
// import, level and per-viewer streams, the registry export, and app-data-go behind them. Those
// are refused by `manifestDeclaresReadHook` (`block-storage.constants.ts`, the raw approved
// manifest): a stream of a read-hooked collection ends `read_hooked` and carries none of its
// documents (`private-feed.ts`, `level-feed.ts`, `viewer-feed.ts`), the export resolves no such
// collection (`doc-streams.ts`), and the block-token mint stops pointing the SDK at app-data-go
// for an app with any `readHook` (`resolveAppDataInit`, `app-data-writes-routing.ts`).
// `__tests__/doc-store-read-hook.ledger.test.ts` pins every call site of a document-store read,
// each with which of these it is.
//
// WHAT IT GUARANTEES:
//   - FAIL CLOSED. A runner that is unconfigured, unreachable, slower than the client timeout,
//     answers non-2xx (423 quarantined, 5xx, 4xx), or answers anything whose signature, request
//     digest, timestamp or positional key echo does not verify; a hook source that cannot be loaded
//     by its sha256; and the per-app runner-offline flag (no call made) all refuse the read as
//     `hook_unavailable` (503, retry after 5 s). There is NO setting that skips a declared hook.
//   - A PAGE FAULT (timeout, out of memory, stack overflow, a module that does not load) hides
//     EVERY document of the page. A per-document fault (the hook threw on it, or its output was not
//     one of the two shapes) hides THAT document.
//   - A transformed body is served only if it is at most `DOC_STORE_BOUNDS.docBytes` of UTF-8 JSON
//     and matches the collection's CURRENT declared schema; otherwise the document is hidden. A body
//     equal to the one the hook was given (`jsonEqual`) is served as it is, unchecked.
//   - Private-media redaction runs again over a transformed body of a shared document the viewer
//     did not author (`readerGetsRedactedData`): a hook keeps module state across the documents of
//     a page, so it can copy a value from the viewer's own (unredacted) document into another's.
//     The output is NOT moderation-scanned: the hook's source was reviewed at approve.
//   - `version`, `createdAt`, `updatedAt`, `author` and `level` / `ratingStatus` stay the
//     platform's: only `data` comes from the hook.
//   - On a `?from=` import the access is the SOURCE app's, so the hook is the source's, told the
//     importing app as `from`.
//
// WHAT IT DOES NOT HIDE (accepted by the design):
//   - EXISTENCE WHILE THE RUNNER IS DOWN. A hidden get answers exactly like a get of an absent key
//     (404) only while the hook can be evaluated. While it cannot (any fail-closed case above), a
//     get of a PRESENT key answers 503 `hook_unavailable` while a get of an ABSENT key still
//     answers 404 with no call (nothing to shape), so a caller can tell the two apart for as long
//     as the outage lasts. The same holds for a `getMany` (503 when any key of the batch is
//     present) and a list page (503 vs an empty page).
//   - EXISTENCE BY TIMING. A get of a present key costs a runner round trip that a get of an
//     absent key does not make, hidden or served, so latency also separates present from absent.
//   - EXISTENCE THROUGH OTHER PATHS. A write (a `create` of a hidden key fails its "no document"
//     precondition, a `put` or `delete` finds it), a report and `shared-item-key` (`findSharedByKey`) all act on the STORED
//     document, so they still reveal that a key the hook hides exists. A read hook shapes what a
//     read serves; it is not an access-control boundary.
//
// TURN-ON PRECONDITION: the `readHooks` storage switch must not be switched on before the read
// runner is configured (`STORAGE_HOOK_READ_RUNNER_URL` + `STORAGE_HOOK_READ_RUNNER_SECRET`) on
// every pod that serves the storage route: until then every read of a read-hooked collection there
// answers 503. Each process publishes `civitai_app_block_storage_read_hook_runner_configured` (1/0,
// evaluated on every scrape by /api/metrics, `refreshReadHookRunnerConfigured` below); the switch
// waits for that gauge to read 1 on every pod that serves the storage route (civitai-dp-prod's
// -api pool, its Flagger -primary, and -trpc). The SSR, -jobs and -resource-intent pools read 0
// by design: they do not serve the route. One exception reaches a 0 pool anyway: a request routed
// to the canary can land on the SSR canary, where a read of a read-hooked collection fails closed
// (503).
import type { Registry } from 'prom-client';
import { logToAxiom } from '~/server/logging/client';
import {
  recordStorageReadHookCall,
  recordStorageReadHookDocs,
  setStorageReadHookRunnerConfigured,
  type StorageReadHookCallOutcome,
} from '~/server/metrics/app-block-runtime.metrics';
import { privateMediaRedactor } from '~/server/services/apps/shared-private-media-urls';
import {
  docJsonBytes,
  readerGetsRedactedData,
  redactSharedData,
} from '~/server/services/apps/doc-store';
import type { StorageAccess } from '~/server/services/apps/doc-store-access';
import {
  HOOK_RUNNER_BACKSTOP_MS,
  HOOK_RUNNER_NETWORK_ALLOWANCE_MS,
  HOOK_RUNNER_QUEUE_ALLOWANCE_MS,
  HOOK_UNAVAILABLE_RETRY_AFTER_SECONDS,
  isHookRunnerOffline,
  loadHookSource,
  normalizeHookRunnerSecret,
  postToHookRunner,
  type HookRunnerConfig,
} from '~/server/services/apps/doc-store-hook';
import {
  jsonEqual,
  validateDocAgainstCollectionSchema,
} from '~/server/services/apps/doc-store-schema';
import type { DocCollection, DocRecord } from '~/server/services/apps/doc-store.types';
import { DOC_STORE_BOUNDS, DocStoreError } from '~/server/services/apps/doc-store.types';
import { env } from '~/env/server';
import {
  APP_STORAGE_READ_HOOK_TIMEOUT_DEFAULT_MS,
  APP_STORAGE_READ_HOOK_TIMEOUT_MAX_MS,
  APP_STORAGE_READ_HOOK_TIMEOUT_MIN_MS,
  type DeclaredStorageReadHook,
} from '~/shared/constants/block-storage.constants';

// ---------------------------------------------------------------------------
// The client timeout, from the runner's read-mode limits (its `src/limits.ts`)
// ---------------------------------------------------------------------------

/**
 * The runner's fixed share of a read page's budget outside the armed deadline: runtime setup, the
 * compile-only pass and allowance, disposal. Mirrors `READ_SETUP_MS` (the seam test pins it).
 */
export const READ_RUNNER_SETUP_MS = 30;
/**
 * Per document of the page. The runner credits 0.25 ms (`READ_HOST_MS_PER_DOC`); 1 ms leaves room
 * for the request thread's per-document validation, outside any worker.
 */
export const READ_CLIENT_MS_PER_DOC = 1;
/**
 * Per KiB of the request: the runner's input credit (`READ_HOST_MS_PER_KIB`, 0.1) plus its copy
 * into and out of the worker (`READ_TRANSFER_MS_PER_KIB`, 0.1) plus the request thread parsing,
 * validating and hashing the body and signing the answer, outside any worker (measured ~0.06 ms per
 * KiB: 609 ms over HTTP against 241 ms in the worker for a 6.4 MB page; README "Large documents"),
 * rounded up to 0.1.
 */
export const READ_CLIENT_MS_PER_KIB = 0.3;

export function clampReadHookTimeoutMs(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) return APP_STORAGE_READ_HOOK_TIMEOUT_DEFAULT_MS;
  return Math.min(
    APP_STORAGE_READ_HOOK_TIMEOUT_MAX_MS,
    Math.max(APP_STORAGE_READ_HOOK_TIMEOUT_MIN_MS, Math.round(ms))
  );
}

/**
 * The client's HTTP timeout for one read page. The runner's backstop for a page is
 * `readBudgetMs` (`timeoutMs` + 0.25 ms per document + 0.2 ms per KiB + 30 ms) + 100 ms from
 * dispatch; before dispatch the call can queue, and the request thread parses the body; then the
 * network. So: `timeoutMs` + 1 ms per document + 0.3 ms per KiB + 30 + 100 (backstop) + 250 (queue)
 * + 100 (network). For the largest page (100 documents, ~6.4 MB, `timeoutMs` 500) that is ~2.9 s;
 * for a get of a small document at the default 50 ms, ~531 ms. Shorter turns a slow but healthy
 * page into `hook_unavailable`; a page queued behind another app's slowest page can still meet it,
 * and is refused (fail closed), never served unhooked.
 */
export function readHookClientTimeoutMs(
  timeoutMs: number | undefined,
  docs: number,
  requestBytes: number
): number {
  return Math.ceil(
    clampReadHookTimeoutMs(timeoutMs) +
      docs * READ_CLIENT_MS_PER_DOC +
      (requestBytes / 1024) * READ_CLIENT_MS_PER_KIB +
      READ_RUNNER_SETUP_MS +
      HOOK_RUNNER_BACKSTOP_MS +
      HOOK_RUNNER_QUEUE_ALLOWANCE_MS +
      HOOK_RUNNER_NETWORK_ALLOWANCE_MS
  );
}

/** The read runner's URL and secret from the environment, or null when either is unset or blank. */
export function readHookRunnerConfig(): HookRunnerConfig | null {
  const url = (env.STORAGE_HOOK_READ_RUNNER_URL ?? '').trim();
  const secret = normalizeHookRunnerSecret(env.STORAGE_HOOK_READ_RUNNER_SECRET);
  if (!url || secret.length < 32) return null;
  return { url: url.replace(/\/+$/, ''), secret };
}

/**
 * Sets `civitai_app_block_storage_read_hook_runner_configured` from `readHookRunnerConfig` (the
 * one predicate the read path uses): 1 when it answers a config, 0 when null. Called by
 * /api/metrics on every scrape. Never throws.
 */
export function refreshReadHookRunnerConfigured(reg?: Registry): void {
  let configured = false;
  try {
    configured = readHookRunnerConfig() !== null;
  } catch {
    configured = false;
  }
  setStorageReadHookRunnerConfigured(configured, reg);
}

// ---------------------------------------------------------------------------
// The wire contract (`ReadRequest` / the `200` answer's `result`)
// ---------------------------------------------------------------------------

/** One stored document of a page, as the runner's `ReadDoc` takes it. */
export type ReadHookDoc = {
  key: string;
  body: Record<string, unknown>;
  version: number;
  createdAt: string;
  updatedAt: string;
  author: { kind: 'user'; isViewer: boolean } | { kind: 'app' };
  parent?: string | null;
};

export type ReadHookInput = {
  op: 'read';
  collection: string;
  app: { blockId: string };
  from: string | null;
  viewer: { userId: number | null };
  docs: ReadHookDoc[];
};

/** Page faults, by the runner's `cause`, as the metric names them. */
const PAGE_FAULTS: Readonly<Record<string, StorageReadHookCallOutcome>> = {
  timeout: 'timeout',
  oom: 'oom',
  stack_overflow: 'stack_overflow',
  // The module did not load (syntax error, a throw at module level, no default export).
  error: 'load',
  // The runner's own "unexpected hook result" at page level: hidden like a module that failed.
  invalid_result: 'load',
};

/** One document's answer. */
type DocAnswer = { kind: 'body'; body: Record<string, unknown> } | { kind: 'hide'; fault: boolean };

type PageAnswer =
  | { kind: 'docs'; docs: DocAnswer[] }
  | { kind: 'fault'; outcome: StorageReadHookCallOutcome }
  | { kind: 'unavailable'; why: string };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const DOC_CAUSES: ReadonlySet<unknown> = new Set(['error', 'invalid_result']);

/**
 * A verified `200` body's `result`, read strictly against the documents sent: one entry per
 * document, in order, each echoing its key. Anything else is not an answer (fail closed).
 */
export function readPageResult(result: unknown, sent: readonly { key: string }[]): PageAnswer {
  if (!isObj(result)) return { kind: 'unavailable', why: 'result is not an object' };
  if (result.kind === 'fault') {
    const outcome = typeof result.cause === 'string' ? PAGE_FAULTS[result.cause] : undefined;
    return outcome
      ? { kind: 'fault', outcome }
      : { kind: 'unavailable', why: 'unknown fault cause' };
  }
  if (result.kind !== 'docs' || !Array.isArray(result.docs)) {
    return { kind: 'unavailable', why: 'result is not a page' };
  }
  if (result.docs.length !== sent.length)
    return { kind: 'unavailable', why: 'page length mismatch' };
  const docs: DocAnswer[] = [];
  for (let i = 0; i < sent.length; i++) {
    const d: unknown = result.docs[i];
    if (!isObj(d) || d.key !== sent[i].key)
      return { kind: 'unavailable', why: 'page key mismatch' };
    const keys = Object.keys(d).sort().join(',');
    if (keys === 'body,key' && isObj(d.body)) {
      docs.push({ kind: 'body', body: d.body });
    } else if (
      d.hide === true &&
      (keys === 'hide,key' || (keys === 'cause,hide,key' && DOC_CAUSES.has(d.cause)))
    ) {
      docs.push({ kind: 'hide', fault: d.cause !== undefined });
    } else {
      return { kind: 'unavailable', why: 'malformed document result' };
    }
  }
  return { kind: 'docs', docs };
}

// ---------------------------------------------------------------------------
// The read path
// ---------------------------------------------------------------------------

export type ReadHookArgs = {
  access: StorageAccess;
  /** The collection read, as declared now: its `readHook` and its CURRENT schema. */
  coll: DocCollection;
  /**
   * What the store read answered, in the order the caller will present it (null: absent, as a
   * batch get answers a missing key). Nulls are passed through and never sent.
   */
  docs: readonly (DocRecord | null)[];
  /** A viewer-keyed `@me` read: its parent (null under `keyedBy: "viewer"`). Absent otherwise. */
  parent?: string | null;
  /** Test seam: the HTTP client. */
  fetchImpl?: typeof fetch;
};

function unavailable(collection: string): DocStoreError {
  return new DocStoreError('hook_unavailable', 'this collection is temporarily unavailable', {
    collection,
    retryAfter: HOOK_UNAVAILABLE_RETRY_AFTER_SECONDS,
  });
}

function logUnavailable(access: StorageAccess, collection: string, why: string): void {
  logToAxiom(
    {
      name: 'app-blocks-storage-read-hook-unavailable',
      type: 'warning',
      appBlockId: access.ctx.appId,
      collection,
      why,
    },
    'app-blocks'
  );
}

function toWireDoc(doc: DocRecord, parent: string | null | undefined): ReadHookDoc {
  return {
    key: doc.key,
    body: doc.data,
    version: doc.version,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
    // Never another user's id: the author's kind and whether it is the viewer.
    author:
      doc.author.kind === 'user'
        ? { kind: 'user', isViewer: doc.author.isViewer }
        : { kind: doc.author.kind },
    ...(parent !== undefined ? { parent } : {}),
  };
}

/**
 * The page as the viewer is served it: each document the hook served (its `data` replaced by the
 * hook's body), null where the hook, a fault or the output check hid it, and null where the store
 * answered null. Same length and order as `docs`. A collection with no `readHook` answers `docs`
 * untouched (the caller does not call this for one).
 *
 * Throws `hook_unavailable` (503) when the hook cannot be evaluated.
 */
export async function applyReadHook(args: ReadHookArgs): Promise<(DocRecord | null)[]> {
  const { access, coll, docs } = args;
  const hook: DeclaredStorageReadHook | undefined = coll.config.readHook;
  if (!hook) return [...docs];
  const present = docs.filter((d): d is DocRecord => d !== null);
  // Nothing to shape: an empty page or a miss is answered without a call.
  if (present.length === 0) return [...docs];

  const { ctx } = access;
  const refuse = (outcome: StorageReadHookCallOutcome, why: string, seconds?: number) => {
    recordStorageReadHookCall(outcome, seconds);
    logUnavailable(access, coll.name, why);
    return unavailable(coll.name);
  };
  if (await isHookRunnerOffline(access.operatorFlagAppId ?? ctx.appId)) {
    throw refuse('offline', 'runner offline flag');
  }
  const source = await loadHookSource(hook.sha256);
  if (source === null) throw refuse('unavailable', 'read hook source not found');

  const wire = present.map((d) => toWireDoc(d, args.parent));
  const input: ReadHookInput = {
    op: 'read',
    collection: coll.name,
    app: { blockId: access.blockId },
    from: access.importer ?? null,
    viewer: { userId: ctx.viewerUid },
    docs: wire,
  };
  const timeoutMs = clampReadHookTimeoutMs(hook.timeoutMs);
  const payload = {
    appId: access.blockId,
    collection: coll.name,
    sha256: hook.sha256,
    source,
    timeoutMs,
    input,
  };
  // The request's size sizes the timeout as it sizes the runner's budget: estimated from the
  // payload (the client adds only `ts`).
  const requestBytes = docJsonBytes(JSON.stringify(payload));
  const started = performance.now();
  const answer = await postToHookRunner(
    readHookRunnerConfig(),
    '/v1/read',
    payload,
    readHookClientTimeoutMs(timeoutMs, wire.length, requestBytes),
    { fetchImpl: args.fetchImpl }
  );
  const seconds = (performance.now() - started) / 1000;
  if (answer.kind === 'unavailable') throw refuse('unavailable', answer.why, seconds);
  const page = readPageResult(answer.body.result, wire);
  if (page.kind === 'unavailable') throw refuse('unavailable', page.why, seconds);
  if (page.kind === 'fault') {
    // A page fault hides every document of the page: none of it is ever served.
    recordStorageReadHookCall(page.outcome, seconds);
    recordStorageReadHookDocs('hidden_fault', present.length);
    return docs.map(() => null);
  }
  recordStorageReadHookCall('ok', seconds);

  const shared = coll.config.visibility === 'shared';
  const redact = privateMediaRedactor();
  const served = new Map<DocRecord, DocRecord | null>();
  present.forEach((doc, i) => {
    served.set(doc, shapeOne(access, coll, doc, page.docs[i], shared, redact));
  });
  return docs.map((d) => (d === null ? null : served.get(d) ?? null));
}

/** One document's answer → what is served (null: hidden), counted. */
function shapeOne(
  access: StorageAccess,
  coll: DocCollection,
  doc: DocRecord,
  answer: DocAnswer,
  shared: boolean,
  redact: ReturnType<typeof privateMediaRedactor>
): DocRecord | null {
  if (answer.kind === 'hide') {
    recordStorageReadHookDocs(answer.fault ? 'hidden_fault' : 'hidden_by_hook');
    return null;
  }
  // Returned unchanged: served as the store answered it (already redacted where it must be).
  if (jsonEqual(answer.body, doc.data)) {
    recordStorageReadHookDocs('served');
    return doc;
  }
  if (!validOutput(access, coll, answer.body)) {
    recordStorageReadHookDocs('hidden_invalid_output');
    return null;
  }
  const data = readerGetsRedactedData(access.ctx, shared, doc.author)
    ? redactSharedData(access.ctx.appId, answer.body, redact)
    : answer.body;
  recordStorageReadHookDocs('served');
  // Only `data` is the hook's: every other field stays the store's.
  return { ...doc, data };
}

/** A transformed body the site may serve: within the stored-document cap and the current schema. */
function validOutput(
  access: StorageAccess,
  coll: DocCollection,
  body: Record<string, unknown>
): boolean {
  let json: string;
  try {
    json = JSON.stringify(body);
  } catch {
    return false;
  }
  if (docJsonBytes(json) > DOC_STORE_BOUNDS.docBytes) return false;
  try {
    // The declaring app's context (the source's, through an import) and its CURRENT schema.
    validateDocAgainstCollectionSchema(access.ctx, coll, body);
  } catch (err) {
    if (err instanceof DocStoreError && err.code === 'schema_violation') return false;
    throw err;
  }
  return true;
}
