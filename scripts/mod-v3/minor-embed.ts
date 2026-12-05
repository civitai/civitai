/**
 * Embeds the sets.csv images with wemm-2b through orchestrator workflows (multimodalEmbedding, the vector-sync
 * step shape) and keeps only image id + vector. Media urls are built in memory per batch and go only into the
 * submit body: never written, printed or logged here (errors are printed with urls replaced). Workflows are
 * ephemeral, so the orchestrator keeps neither the body nor the vectors.
 *
 *   DATABASE_URL=<replica> ORCHESTRATOR_ENDPOINT=<url> NEXT_PUBLIC_IMAGE_LOCATION=<edge base> \
 *   pnpm exec tsx scripts/mod-v3/minor-embed.ts --sets <dir>/sets.csv --out <dir>/vectors \
 *     (--token-env <NAME> | --client-env <ID_NAME>,<SECRET_NAME> --token-url <url> --resource <uri>) \
 *     --max-steps N [--steps 32] [--sleep-ms 1000] [--wait-s 60] [--dry-run] [--only-sets eval,train --expect-ids N] [--only-ids a,b]
 *     [--resend-pending]
 *
 * --client-env mints client_credentials tokens itself and re-mints before expiry; the secret is read from the env.
 * A failed mint before a batch stops the run (exit 1) with nothing marked; a failed re-mint while polling, or any
 * 401, stops it with that batch's ids left `pending`.
 *
 * --only-sets embeds only the rows of those sets; --expect-ids refuses to start unless the list holds exactly N ids.
 * --only-ids a,b sends only those ids (each must be on the list), for a probe on chosen images.
 *
 * --max-steps is the cost cap over every run (sent.json): reaching it, re-sends included, stops with exit 5. A later
 * run resumes from ids.i32 and skips every id with a failed.csv row. A batch lost between polls is re-sent once in
 * the run; a second loss stops with exit 7, its ids left pending.
 * --resend-pending re-sends every id whose rows are all `pending`, whatever lost it: a batch lost to a crash, a 401
 * or a re-mint failure may already have been paid for, and is then paid for twice.
 * Only ids whose Image row is `Scanned` are sent. The rest are recorded in failed.csv with no step spent, as
 * skipped-missing (no row), skipped-blocked, skipped-not-scanned, not_sent (not an image, or an external url),
 * bad_url, skipped-no-media (HEAD 404) or skipped-head-<status> (any other HEAD answer), and a resume skips them.
 * A 301 to REDIRECT_HOST is followed one hop to check the media (the original url is still the one sent); a
 * non-200 there is skipped-redirect-<status>. Every 301 is written to redirects.csv (imageId, host, target status
 * or `refused`), host only. More than 20 skipped-head or skipped-redirect ids in a run stops it (exit 8). A sent step that fails is recorded as
 * step-failed:<status> and the run goes on, unless more than 3 fail in one batch or 20 in the run (exit 6).
 * The first workflow's currencies, transactions and callbacks are printed; any non-empty one stops (exit 4).
 * Any non-2xx stops (exit 1). Writes ids.i32 + vectors.f32 (float32, 256 per id, same order), failed.csv
 * (imageId, status; every id is written `pending` before its submit, so one pending and absent from ids.i32 was
 * sent and lost) and manifest.json.
 */
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import pg from 'pg';

const DIMENSIONS = 256;
const MODEL = 'wemm-2b';
/** The image variant vector-sync embeds (apps/event-engine/src/vector-sync/embedder.ts), so vectors match the index's. */
const IMAGE_PARAMS = 'anim=false,width=800,optimized=true';
/**
 * Desk, 2026-12-05: the remainder build sends only the Scanned ids not yet embedded (7,922 Scanned in the list, less
 * 186 embedded), with no headroom: a re-send that would pass it stops with exit 5.
 */
export const MAX_TOTAL_STEPS = 7736;
/**
 * Steps this build has sent, counted across every run whatever its --out, so a fresh --out cannot reset the
 * limit. The path is fixed: a box without its folder refuses to send rather than creating one.
 */
export const DIAG_MARKER = 'D:/mod-v3-minor/work/remainder-steps.json';
/** A fresh marker for a fresh build: the first build's steps were counted in its own marker. */
const DIAG_SEED = 0;
const TERMINAL = new Set(['succeeded', 'failed', 'expired', 'canceled']);
/** Sends of one batch: the first, plus one re-send if its result is lost. */
const MAX_SENDS = 2;
/** Desk, 2026-12-05: failed steps tolerated before the run stops (exit 6). Every one is still counted as spent. */
const MAX_FAILED_PER_BATCH = 3;
const MAX_FAILED_PER_RUN = 20;
/** Media checks that give neither 200 nor 404 before the run stops (exit 8). */
const MAX_HEAD_UNKNOWN = 20;

export const arg = (name: string, fallback?: string, argv = process.argv) => {
  const i = argv.indexOf(name);
  if (i === -1) return fallback;
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} needs a value`);
  return value;
};
const num = (name: string, fallback?: number) => {
  const v = Number(arg(name) ?? fallback);
  if (!Number.isInteger(v) || v < 0) throw new Error(`Bad ${name}`);
  return v;
};
export const redact = (value: unknown) =>
  (typeof value === 'string' ? value : JSON.stringify(value) ?? String(value))
    .replace(/https?:(?:\\?\/){2}[^\s"']+/g, '<url>')
    .replace(/\bBearer\s+[^\s"',]+/gi, 'Bearer <token>')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, '<jwt>')
    .slice(0, 2000);

/** The one redirect followed: the image cacher's 301 to a pre-rendered transcode of the same variant. */
export const REDIRECT_HOST = 'blobs-b2.civitai.com';
const REDIRECT_PATH = '/file/blobs-managed-public/';

/** The 301 target to HEAD, or undefined when the Location is anywhere but REDIRECT_HOST under REDIRECT_PATH. */
export function redirectTarget(from: string, location: string | null) {
  try {
    const to = new URL(location ?? '', from);
    const ok =
      to.protocol === 'https:' &&
      to.host === REDIRECT_HOST &&
      !to.username &&
      !to.password &&
      to.pathname.startsWith(REDIRECT_PATH);
    return ok ? to.href : undefined;
  } catch {
    return undefined;
  }
}

/** A Location's host, cut to hostname characters so it is safe in a csv; never the path or key. */
export function locationHost(from: string, location: string | null) {
  try {
    return (
      new URL(location ?? '', from).host
        .replace(/[^a-z0-9.:-]/gi, '')
        .replace(/^[-.:]+/, '')
        .slice(0, 255) || 'none'
    );
  } catch {
    return 'none';
  }
}

const head = async (url: string) => {
  try {
    return await fetch(url, {
      method: 'HEAD',
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return undefined;
  }
};

/**
 * `status` is the media url's HEAD answer (0 when the request fails). On a 301, `host` is the Location's host and
 * `target` the answer of one HEAD at it (0 on failure), sent only when redirectTarget allows it; a second redirect
 * is an answer like any other, never followed. Headers only, and no url is printed.
 */
export type Head = { status: number; host?: string; target?: number };

/** HEADs each media url, `concurrency` at a time. */
export async function headStatuses(urls: string[], concurrency = 8) {
  const out: Head[] = urls.map(() => ({ status: 0 }));
  let next = 0;
  const worker = async () => {
    while (next < urls.length) {
      const k = next++;
      const res = await head(urls[k]);
      if (!res) continue;
      out[k] = { status: res.status };
      if (res.status !== 301) continue;
      const location = res.headers.get('location');
      out[k].host = locationHost(urls[k], location);
      const to = redirectTarget(urls[k], location);
      if (to) out[k].target = (await head(to))?.status ?? 0;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
  return out;
}

export function imageUrl(base: string, key: string) {
  const name = key.replaceAll('%', '').replace(/\.[^./]*$/, '');
  return `${base}/${key}/${IMAGE_PARAMS}/${name}.jpeg`;
}

/**
 * The orchestrator fetches an image through its media cache only when the url is on image.civitai.com with
 * exactly 4 path segments; any other url goes to the worker raw, and the raw fetch fails. A base without its
 * path segment builds 3-segment urls, so every step fails.
 */
export function mediaCacheProblem(url: string) {
  const { hostname, pathname } = new URL(url);
  const segments = pathname.split('/').filter((s) => s.trim()).length;
  if (hostname === 'image.civitai.com' && segments === 4) return undefined;
  return `image url would skip the orchestrator media cache (${
    hostname === 'image.civitai.com' ? 'host ok' : 'host not image.civitai.com'
  }, ${segments} path segments, need 4)`;
}

export function assertMediaCacheUrl(url: string) {
  const problem = mediaCacheProblem(url);
  if (problem) throw new Error(`${problem}: set NEXT_PUBLIC_IMAGE_LOCATION to the prod image base`);
}

/** Drops the `pending` rows of ids whose outcome is now recorded; every other row is kept as written. */
export function clearPending(csv: string, resolved: Set<number>) {
  return csv
    .split('\n')
    .filter((line) => {
      const [id, status] = line.split(',');
      return !(status?.trim() === 'pending' && resolved.has(Number(id)));
    })
    .join('\n');
}

export function workflowBody(items: { imageId: number; url: string }[]) {
  return {
    steps: items.map((it) => ({
      $type: 'multimodalEmbedding',
      name: String(it.imageId),
      timeout: '00:30:00',
      input: { model: MODEL, dimensions: DIMENSIONS, precision: 'float32', imageUrl: it.url },
    })),
    currencies: [],
    allowMatureContent: true,
    // Desk, 2026-12-05: nothing stays on the orchestrator, so the deletion proof covers every copy. The cost is
    // that a failed step's reason is kept nowhere, which is why the run stops on the first one.
    ephemeral: true,
    tags: ['mod-v3-offline-embed'],
  };
}

type Step = {
  name?: string;
  status?: string;
  input?: unknown;
  output?: { embedding?: number[]; precision?: string };
};
export type Workflow = {
  id?: string;
  status?: string;
  steps?: Step[];
  currencies?: unknown[];
  transactions?: unknown;
  callbacks?: unknown[];
};

const nonEmpty = (v: unknown) =>
  Array.isArray(v)
    ? v.length > 0
    : !!v && Object.keys(v as object).length > 0 && JSON.stringify(v) !== '{"list":[]}';

/** A workflow's currencies, transactions and callbacks when any is non-empty (the run then stops, exit 4), else null. */
export function moneyOrCallbacks(wf: Workflow) {
  const stored = {
    currencies: wf.currencies ?? [],
    transactions: wf.transactions ?? [],
    callbacks: wf.callbacks ?? [],
  };
  return nonEmpty(stored.currencies) || nonEmpty(stored.transactions) || nonEmpty(stored.callbacks)
    ? stored
    : null;
}

/** The ids to embed: unique, sorted, from the rows of `only` sets (every row without it). */
export function embedIds(csv: string, { only, expect }: { only?: string[]; expect?: number } = {}) {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  const cols = header.split(',');
  const [idCol, setCol] = [cols.indexOf('imageId'), cols.indexOf('set')];
  if (idCol === -1 || (only && setCol === -1))
    throw new Error('sets.csv needs imageId and set columns');
  const rows = lines.map((l) => l.split(',')).filter((v) => !only || only.includes(v[setCol]));
  const ids = [...new Set(rows.map((v) => Number(v[idCol])))].sort((a, b) => a - b);
  if (expect !== undefined && ids.length !== expect)
    throw new Error(
      `embed list has ${ids.length} ids, expected exactly ${expect}: refusing to start`
    );
  return ids;
}

type TokenResponse = { access_token?: unknown; expires_in?: unknown };

/** A bearer source that mints with client_credentials and re-mints once less than `marginS` of the token is left. */
export function clientCredentials(
  opts: {
    tokenUrl: string;
    clientId: string;
    clientSecret: string;
    resource: string;
    marginS: number;
  },
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now
) {
  let token = '';
  let expiresAt = 0;
  return async () => {
    if (token && now() < expiresAt - opts.marginS * 1000) return token;
    token = '';
    const basic = Buffer.from(
      `${encodeURIComponent(opts.clientId)}:${encodeURIComponent(opts.clientSecret)}`
    ).toString('base64');
    const res = await fetchImpl(opts.tokenUrl, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ grant_type: 'client_credentials', resource: opts.resource }),
      cache: 'no-store',
    });
    // The body is not echoed: an error response could carry the request back.
    if (!res.ok) throw new Error(`token mint failed: HTTP ${res.status}`);
    const { access_token, expires_in } = (await res.json()) as TokenResponse;
    if (
      typeof access_token !== 'string' ||
      !access_token ||
      typeof expires_in !== 'number' ||
      !Number.isFinite(expires_in) ||
      expires_in <= 0
    )
      throw new Error('token mint returned no access_token or no finite positive expires_in');
    // A token that expires inside the margin would be re-minted on every request.
    if (expires_in <= opts.marginS)
      throw new Error(`token lives ${expires_in}s, under the ${opts.marginS}s re-mint margin`);
    token = access_token;
    expiresAt = now() + expires_in * 1000;
    return token;
  };
}

/** The ids this run sends: those not done, narrowed to `pick` when given. A picked id off the list refuses. */
export function pickTodo(ids: number[], done: Set<number>, pick?: string) {
  const picked = pick?.split(',').map(Number);
  if (picked?.some((id) => !Number.isInteger(id) || id <= 0 || !ids.includes(id)))
    throw new Error('--only-ids names an id that is not on the embed list: refusing to start');
  return ids.filter((id) => !done.has(id) && (!picked || picked.includes(id)));
}

/**
 * Only these fields of a failed step or workflow are printed, and only when they are strings; everything else
 * (input, name, output, jobs[], any nested object) is dropped unread.
 */
const DETAIL_KEYS = ['status', 'error', 'reason', 'message'] as const;

/** Masks anything in a printed string that could carry part of a media url, key, host or id. */
export const masked = (text: string) =>
  redact(text)
    .replace(/[^\s"',()]*%[0-9A-Fa-f]{2}[^\s"',()]*/g, '<enc>')
    .replace(/[^\s"',()]*[\\/][^\s"',()]*/g, '<path>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<ip>')
    .replace(/[\w-]+(?:\.[\w-]+)*\.[A-Za-z][\w-]*/g, '<name>')
    .replace(/[\w-]{16,}/g, '<id>')
    .replace(/\d{6,}/g, '<n>')
    .slice(0, 300);

function detail(value: object | undefined) {
  const kept: Record<string, string> = {};
  for (const key of DETAIL_KEYS) {
    const v = (value as Record<string, unknown> | undefined)?.[key];
    if (typeof v === 'string') kept[key] = masked(v);
  }
  return JSON.stringify(kept);
}

export const failedStepDetail = (step: Step | undefined) =>
  step ? detail(step) : 'no step in the workflow';
export const failedWorkflowDetail = (wf: Workflow) => detail(wf);

/**
 * The marker this run counts against. MINOR_EMBED_MARKER exists only so the e2e test can run on the desk without
 * touching DIAG_MARKER: it is honoured under NODE_ENV=test for a path inside the OS temp dir, and refused otherwise.
 * That check catches a mistake, not a determined caller (TEMP comes from the same env). Sending still needs the
 * desk's DIAG_MARKER folder, whichever marker counts.
 */
export function diagMarker(env: { NODE_ENV?: string; MINOR_EMBED_MARKER?: string } = process.env) {
  const override = env.MINOR_EMBED_MARKER;
  if (override === undefined) return DIAG_MARKER;
  const rel = relative(resolve(tmpdir()), resolve(override));
  if (env.NODE_ENV !== 'test' || !rel || rel.startsWith('..') || isAbsolute(rel))
    throw new Error(
      'MINOR_EMBED_MARKER is for tests only (NODE_ENV=test, a path in the temp dir): refusing to run'
    );
  return override;
}

/** Counts `n` more steps against MAX_TOTAL_STEPS in the marker, or throws without writing. */
export function reserveDiagSteps(n: number, marker = DIAG_MARKER) {
  if (!existsSync(dirname(marker)))
    throw new Error(`${dirname(marker)} is missing: this build sends only from the desk`);
  const steps: unknown = existsSync(marker)
    ? JSON.parse(readFileSync(marker, 'utf8')).steps
    : DIAG_SEED;
  if (typeof steps !== 'number' || !Number.isInteger(steps) || steps < 0)
    throw new Error(`${marker} is unreadable: refusing to send`);
  if (steps + n > MAX_TOTAL_STEPS)
    throw new Error(
      `${steps} steps already sent by this build; ${n} more would pass its ${MAX_TOTAL_STEPS}-step limit`
    );
  writeFileSync(marker, JSON.stringify({ steps: steps + n }));
}

async function main() {
  const marker = diagMarker();
  const setsPath = arg('--sets');
  const out = arg('--out') && resolve(arg('--out')!);
  const tokenEnv = arg('--token-env');
  const [clientIdEnv, clientSecretEnv] = arg('--client-env')?.split(',') ?? [];
  const steps = num('--steps', 32) || 1;
  const maxSteps = num('--max-steps');
  const sleepMs = num('--sleep-ms', 1000);
  const waitS = num('--wait-s', 60);
  const dryRun = process.argv.includes('--dry-run');
  const resendPending = process.argv.includes('--resend-pending');
  const endpoint = process.env.ORCHESTRATOR_ENDPOINT;
  const base = process.env.NEXT_PUBLIC_IMAGE_LOCATION?.replace(/\/$/, '');
  if (!setsPath || !out || !process.env.DATABASE_URL || !base?.startsWith('https://'))
    throw new Error('--sets, --out, DATABASE_URL and an https NEXT_PUBLIC_IMAGE_LOCATION required');
  // The cap is cumulative across resumes: a resumed run cannot spend past it without the file being edited.
  const sentPath = join(out, 'sent.json');
  let sent: unknown = existsSync(sentPath) ? JSON.parse(readFileSync(sentPath, 'utf8')).sent : 0;
  if (typeof sent !== 'number' || !Number.isFinite(sent) || sent < 0)
    throw new Error('sent.json is unreadable: refusing to run without a cap');
  // --max-steps counts the out dir's earlier runs too; only what this run may add is held to the build limit.
  if (maxSteps - sent > MAX_TOTAL_STEPS)
    throw new Error(
      `--max-steps ${maxSteps} less ${sent} already sent is over this build's ${MAX_TOTAL_STEPS}-step limit`
    );
  if (!dryRun && !endpoint) throw new Error('ORCHESTRATOR_ENDPOINT required');
  assertMediaCacheUrl(imageUrl(base, 'probe.jpeg'));
  const clientId = clientIdEnv && process.env[clientIdEnv];
  const clientSecret = clientSecretEnv && process.env[clientSecretEnv];
  const tokenUrl = arg('--token-url');
  const resource = arg('--resource');
  const useClient = !!(clientIdEnv || clientSecretEnv);
  if (!dryRun && (tokenEnv ? useClient || !process.env[tokenEnv] : !useClient))
    throw new Error('exactly one of --token-env (naming a set variable) or --client-env required');
  if (
    !dryRun &&
    useClient &&
    !(clientId && clientSecret && tokenUrl?.startsWith('https://') && resource)
  )
    throw new Error(
      '--client-env naming two set variables, an https --token-url and --resource required'
    );
  // Margin covers the longest single request (a ?wait= poll) plus slack, so no token expires mid-request.
  const bearer = useClient
    ? clientCredentials({
        tokenUrl: tokenUrl!,
        clientId: clientId as string,
        clientSecret: clientSecret as string,
        resource: resource!,
        marginS: waitS + 60,
      })
    : async () => process.env[tokenEnv!] ?? '';

  const ids = embedIds(readFileSync(setsPath, 'utf8'), {
    only: arg('--only-sets')?.split(','),
    expect: arg('--expect-ids') === undefined ? undefined : num('--expect-ids'),
  });

  mkdirSync(out, { recursive: true });
  const idPath = join(out, 'ids.i32');
  const vecPath = join(out, 'vectors.f32');
  const failPath = join(out, 'failed.csv');
  const redirectPath = join(out, 'redirects.csv');
  if (!existsSync(failPath)) writeFileSync(failPath, 'imageId,status\n');
  const readIds = () => {
    const buf = readFileSync(idPath);
    return new Int32Array(buf.buffer, buf.byteOffset, buf.length / 4);
  };
  const done = new Set<number>(existsSync(idPath) ? Array.from(readIds()) : []);
  // Only --resend-pending puts an id back, and only one whose every row is `pending`: a lost batch, never a
  // failed or skipped id.
  const rows = readFileSync(failPath, 'utf8').trim().split(/\r?\n/).slice(1);
  const settled = new Set(
    rows.filter((l) => l.split(',')[1] !== 'pending').map((l) => Number(l.split(',')[0]))
  );
  for (const l of rows) {
    const id = Number(l.split(',')[0]);
    if (!resendPending || settled.has(id)) done.add(id);
  }
  const todo = pickTodo(ids, done, arg('--only-ids'));
  console.error(
    `${ids.length} ids, ${done.size} done or failed, ${todo.length} to go, cap ${maxSteps} steps`
  );

  const db = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    application_name: 'mod-v3-minor-embed',
  });
  await db.connect();
  await db.query('SET statement_timeout = 30000; SET default_transaction_read_only = on');
  const request = async <T = Workflow>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    token: string,
    body?: unknown
  ): Promise<T> => {
    const res = await fetch(`${endpoint}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
    });
    const text = await res.text();
    if (!res.ok)
      throw Object.assign(new Error(`HTTP ${res.status} ${method} ${redact(text)}`), {
        status: res.status,
      });
    return (text ? JSON.parse(text) : undefined) as T;
  };

  let workflows = 0;
  let failedSteps = 0;
  let headUnknown = 0;
  const notSentTotals = new Map<string, number>();
  /** Stops on any money or callback on a workflow, read on the submit and again once terminal. */
  const carriesMoney = (wf: Workflow, when: string) => {
    const stored = moneyOrCallbacks(wf);
    if (!stored) return false;
    console.error(
      `workflow ${wf.id} ${when} carries money or callbacks: ${redact(stored)}. STOPPED`
    );
    process.exitCode = 4;
    return true;
  };
  try {
    for (let i = 0; i < todo.length; i += steps) {
      const slice = todo.slice(i, i + steps);
      const { rows } = await db.query(
        `SELECT id, url, type, ingestion::text AS ingestion FROM "Image" WHERE id = ANY($1::int[])`,
        [slice]
      );
      const byId = new Map(rows.map((r) => [Number(r.id), r]));
      // Each id not sent gets its reason; none of these spends a step.
      const notSent = new Map<number, string>();
      const built: { imageId: number; url: string }[] = [];
      for (const id of slice) {
        const r = byId.get(id);
        if (!r) notSent.set(id, 'skipped-missing');
        // Desk, 2026-12-05: a blocked image's media is not served to the orchestrator, so its step fails.
        else if (r.ingestion === 'Blocked') notSent.set(id, 'skipped-blocked');
        else if (r.ingestion !== 'Scanned') notSent.set(id, 'skipped-not-scanned');
        // External urls are skipped, as vector-sync skips them.
        else if (r.type !== 'image' || /^[a-z]+:/i.test(r.url)) notSent.set(id, 'not_sent');
        else built.push({ imageId: id, url: imageUrl(base, r.url) });
      }
      // Before the marker or the sent count moves: an id whose url would go raw is never sent.
      const cached = built.filter((it) => !mediaCacheProblem(it.url));
      for (const it of built) if (!cached.includes(it)) notSent.set(it.imageId, 'bad_url');
      // Desk, 2026-12-05: some Scanned ids have no media at the edge (HEAD 404) and their step fails, so each url
      // is checked first. Anything but a 200 is not sent.
      // Desk, 2026-12-05: the cacher answers some urls with a 301 to REDIRECT_HOST; one such hop is followed to
      // check the media, but the orchestrator is still sent the original url.
      const heads: Head[] = dryRun
        ? cached.map(() => ({ status: 200 }))
        : await headStatuses(cached.map((it) => it.url));
      const sendable = (h: Head) => h.status === 200 || (h.status === 301 && h.target === 200);
      const items = cached.filter((_, k) => sendable(heads[k]));
      const redirects: string[] = [];
      cached.forEach((it, k) => {
        const h = heads[k];
        if (h.status === 301) redirects.push(`${it.imageId},${h.host},${h.target ?? 'refused'}\n`);
        if (sendable(h)) return;
        if (h.status === 404) notSent.set(it.imageId, 'skipped-no-media');
        else {
          notSent.set(
            it.imageId,
            h.target === undefined
              ? `skipped-head-${h.status || 'error'}`
              : `skipped-redirect-${h.target || 'error'}`
          );
          headUnknown++;
        }
      });
      if (!dryRun && redirects.length) {
        if (!existsSync(redirectPath)) writeFileSync(redirectPath, 'imageId,host,status\n');
        appendFileSync(redirectPath, redirects.join(''));
      }
      const reasons = [...notSent.values()];
      for (const r of reasons) notSentTotals.set(r, (notSentTotals.get(r) ?? 0) + 1);
      if (reasons.length)
        console.error(
          `${reasons.length} ids not sent: ${[...new Set(reasons)]
            .map((r) => `${r} ${reasons.filter((x) => x === r).length}`)
            .join(', ')}`
        );
      if (!dryRun && notSent.size)
        appendFileSync(failPath, [...notSent].map(([id, reason]) => `${id},${reason}\n`).join(''));
      if (headUnknown > MAX_HEAD_UNKNOWN) {
        console.error(`STOPPED: ${headUnknown} media checks gave neither 200 nor 404 in this run`);
        process.exitCode = 8;
        return;
      }
      if (!items.length) continue;
      // Counted on what would be sent, so ids skipped above never use up the cap.
      if (sent + items.length > maxSteps) {
        console.error(
          `cap reached: ${sent} steps sent over all runs, next batch would pass ${maxSteps}. STOPPED.`
        );
        process.exitCode = 5;
        return;
      }
      const body = workflowBody(items);
      if (dryRun) {
        const shown = JSON.parse(JSON.stringify(body));
        for (const s of shown.steps) s.input.imageUrl = '<redacted>';
        console.log(JSON.stringify(shown, null, 2));
        return;
      }
      let wf: Workflow | undefined;
      // A lost batch (see below) is re-sent at most once, as vector-sync does. Each send is counted as paid.
      for (let send = 1; !wf; send++) {
        if (send > 1 && sent + items.length > maxSteps) {
          console.error(
            `cap reached: re-send would pass ${maxSteps}. STOPPED: ${items.length} ids left pending`
          );
          process.exitCode = 5;
          return;
        }
        if (!existsSync(dirname(DIAG_MARKER)))
          throw new Error(
            `${dirname(DIAG_MARKER)} is missing: this build sends only from the desk`
          );
        // Minted before the batch is counted, so a mint failure leaves no id pending.
        const token = await bearer();
        reserveDiagSteps(items.length, marker);
        // Counted and marked before the POST: a submit that is accepted but whose answer is lost is still paid for.
        sent += items.length;
        writeFileSync(sentPath, JSON.stringify({ sent }));
        if (send === 1)
          appendFileSync(failPath, items.map((it) => `${it.imageId},pending\n`).join(''));
        let sub = await request('POST', `/v2/consumer/workflows?wait=${waitS}`, token, body);
        workflows++;
        console.error(`workflow ${sub.id} submitted (${items.length} steps, ${sent} total)`);
        if (workflows === 1)
          console.error(
            `first workflow stored: ${redact({
              currencies: sub.currencies,
              transactions: sub.transactions,
              callbacks: sub.callbacks,
            })}`
          );
        if (carriesMoney(sub, 'at submit')) return;
        try {
          while (!TERMINAL.has(String(sub.status)))
            sub = await request(
              'GET',
              `/v2/consumer/workflows/${encodeURIComponent(
                sub.id!
              )}?wait=${waitS}&until=completion`,
              await bearer()
            );
          wf = sub;
        } catch (error) {
          // An ephemeral workflow that finished between polls is gone with its result.
          if ((error as { status?: number }).status !== 404) throw error;
          console.error(
            `batch lost: ephemeral workflow gone before its result was read (send ${send} of ${MAX_SENDS})`
          );
          if (send >= MAX_SENDS) {
            console.error(
              `STOPPED: ${items.length} ids left pending (re-send later with --resend-pending)`
            );
            process.exitCode = 7;
            return;
          }
        }
      }
      if (carriesMoney(wf, 'when terminal')) return;
      const byName = new Map((wf.steps ?? []).map((s) => [s.name, s]));
      const okIds: number[] = [];
      const vecs: number[] = [];
      let failed = '';
      let detailed = 0;
      for (const { imageId: id } of items) {
        const step = byName.get(String(id));
        const emb = step?.output?.embedding;
        if (
          step?.status === 'succeeded' &&
          emb?.length === DIMENSIONS &&
          emb.every(Number.isFinite)
        ) {
          okIds.push(id);
          vecs.push(...emb);
        } else {
          failed += `${id},step-failed:${
            step?.status === 'succeeded' ? 'malformed' : step?.status ?? 'missing'
          }\n`;
          if (detailed++ < 10) console.error(`step ${id} not ok: ${failedStepDetail(step)}`);
        }
      }
      if (detailed) console.error(`workflow ${wf.id} detail: ${failedWorkflowDetail(wf)}`);
      appendFileSync(idPath, Buffer.from(Int32Array.from(okIds).buffer));
      appendFileSync(vecPath, Buffer.from(Float32Array.from(vecs).buffer));
      if (failed) appendFileSync(failPath, failed);
      // Each id now has its outcome on disk, so its `pending` row goes; a crash before this line leaves it
      // pending, which a resume skips unless --resend-pending (which would pay for it twice).
      const tmp = `${failPath}.tmp`;
      writeFileSync(
        tmp,
        clearPending(readFileSync(failPath, 'utf8'), new Set(items.map((it) => it.imageId)))
      );
      renameSync(tmp, failPath);
      // Desk, 2026-12-05: clean Scanned ids can fail with no reason given, so a few failures are recorded and the
      // run goes on; more than that stops it rather than burn steps on a systematic fault.
      failedSteps += detailed;
      if (detailed > MAX_FAILED_PER_BATCH || failedSteps > MAX_FAILED_PER_RUN) {
        console.error(
          `STOPPED on failed steps: ${detailed} of ${items.length} in this batch, ${failedSteps} in this run`
        );
        process.exitCode = 6;
        return;
      }
      console.error(`${Math.min(i + steps, todo.length)}/${todo.length}: ${okIds.length} ok`);
      if (sleepMs) await new Promise((r) => setTimeout(r, sleepMs));
    }
  } catch (error) {
    console.error(`STOPPED: ${redact(error instanceof Error ? error.message : error)}`);
    process.exitCode = 1;
  } finally {
    await db.end();
    if (!dryRun && existsSync(failPath)) {
      const left = readFileSync(failPath, 'utf8')
        .split('\n')
        .filter((l) => l.endsWith(',pending'))
        .map((l) => l.split(',')[0]);
      console.error(`pending ids: ${new Set(left).size}`);
      console.error(`step failures: ${failedSteps}`);
      console.error(
        `not sent this run: ${[...notSentTotals].map(([r, n]) => `${r} ${n}`).join(', ') || 'none'}`
      );
    }
    if (!dryRun && existsSync(idPath)) {
      const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
      const n = readIds().length;
      writeFileSync(
        join(out, 'manifest.json'),
        JSON.stringify(
          [
            { path: idPath, sha256: sha(idPath), rows: n },
            { path: vecPath, sha256: sha(vecPath), rows: n },
            { path: failPath, sha256: sha(failPath), rows: null },
            { path: out, sha256: null, rows: null },
          ],
          null,
          2
        )
      );
    }
  }
}

if (process.argv[1]?.endsWith('minor-embed.ts')) {
  main().catch((error) => {
    console.error(redact(error instanceof Error ? error.stack ?? error.message : error));
    process.exit(1);
  });
}
