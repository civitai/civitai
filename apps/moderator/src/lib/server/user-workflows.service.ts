import { Air } from '@civitai/orchestration-client';
import { MODERATOR_WORKFLOW_FILTER_MAX } from '@civitai/shared/moderator-paths';
import { withheldByRating } from '@civitai/shared/orchestrator-rating-block';
import { generationRequestUrl } from './generation-request';
import { logToAxiom } from './axiom';
import { mapBounded } from './bounded';
import { orchestratorBase, orchestratorFetch } from './orchestrator';
import { parseWorkflowId } from './workflow-id';

/**
 * One account's generation history, read straight from the orchestrator.
 *
 * The main app's `orchestrator.queryUserGeneratedImages` reaches the same data by minting a token for
 * the TARGET user and calling the consumer API as them. That path is not available here — minting is a
 * main-app concern (api keys, sysRedis) and duplicating it would put a cross-user token mint in a
 * second codebase. The orchestrator's `/v1/manager/workflows` takes `UserId` directly, so it asks the
 * question without impersonating anyone. Who asks is the caller's `ManagerFetch`: the moderator, signed in
 * to the orchestrator as themselves (`asModerator`), or this app's own credential (`asService`).
 *
 * Shapes are read defensively: a step's output is `$type`-dependent (`images` for imageGen, `video` for
 * videoGen, `blobs` for customComfy, `blob` elsewhere) and the orchestrator adds step types without
 * asking us. An unrecognised one contributes no media rather than throwing.
 */

/**
 * Which submitter's workflows to read. The orchestrator holds everything an account touched under one
 * id, and only the tag separates the sources. `comfy` makes Comfy Cloud investigable: it submits under
 * the user's own id and never appears in the `gen` feed.
 *
 * `all` sends no tag at all. Work submitted straight to the orchestrator can carry no tags, so every
 * tagged view misses it — one account ran ~10k such jobs a day while the `gen` view showed two — and
 * the tag filter is also what made that account's query take a minute (84 ms unfiltered). Each row
 * says where it came from instead (see `workflowOrigin`).
 */
export const WORKFLOW_SOURCE_TAGS = {
  onsite: 'gen',
  comfy: 'civitai-comfy-nodes',
} as const;

export const WORKFLOW_SOURCES = ['all', 'onsite', 'comfy'] as const;
export type WorkflowSource = (typeof WORKFLOW_SOURCES)[number];

export const isWorkflowSource = (v: string | null | undefined): v is WorkflowSource =>
  (WORKFLOW_SOURCES as readonly string[]).includes(v ?? '');

export type WorkflowOrigin = 'appblock' | 'onsite' | 'comfy' | 'untagged' | 'other';

/** Where a row came from, read from its own tags. App blocks also tag `gen`, so they are checked first:
 *  their trainings and step workflows keep no generation params. */
export function workflowOrigin(tags: string[]): WorkflowOrigin {
  if (tags.includes('app-block')) return 'appblock';
  if (tags.includes(WORKFLOW_SOURCE_TAGS.onsite)) return 'onsite';
  if (tags.includes(WORKFLOW_SOURCE_TAGS.comfy)) return 'comfy';
  return tags.length === 0 ? 'untagged' : 'other';
}

// Tags every submitter adds; they name nothing about what the workflow was.
const GENERIC_TAGS = new Set(['civitai']);

/** For an `other` row, the tag that says what it was (`training`, `prompt-enhancement`, …). */
export const otherSourceTag = (tags: string[]): string | null =>
  tags.find((t) => !GENERIC_TAGS.has(t) && !t.includes(':')) ?? null;

export type GeneratedMedia = {
  id: string;
  url: string;
  type: 'image' | 'video';
  width: number | null;
  height: number | null;
  nsfwLevel: string | null;
};

/** Whether a served output carries its own blob id; without one the reader keys it by its url. */
export const hasBlobId = (m: GeneratedMedia) => m.id !== m.url;

/** A request's delivered outputs, served or withheld (not one still running or failed): what a
 *  released share divides by. */
export const requestOutputCount = (w: Pick<GeneratedWorkflow, 'media' | 'withheld'>) =>
  w.media.length + w.withheld.filter((o) => !o.unserved).length;

export type GeneratedWorkflow = {
  id: string;
  /** Whether the request allowed mature results (green-paid ones never do), and its rating cap. */
  allowMatureContent: boolean;
  nsfwCap: string | null;
  /** This workflow's request view. The reader always sets it; the endpoint clears it for a moderator
   *  who cannot open that page, so the card never links to a 403. */
  requestUrl: string | null;
  createdAt: string | null;
  status: string | null;
  prompt: string | null;
  negativePrompt: string | null;
  /** The generation form that produced it (`txt2img`, `img2vid:ref2vid`, …), and its model family. */
  workflow: string | null;
  ecosystem: string | null;
  origin: WorkflowOrigin;
  /** Set for `other` rows only. */
  sourceTag: string | null;
  /** A generation that recorded none of prompt, form or model family. Not said of Comfy Cloud, which
   *  never sends them, nor of `other` workflows, whose params live elsewhere. */
  paramsMissing: boolean;
  media: GeneratedMedia[];
  /** Outputs the orchestrator will not serve — expired, or withheld. Kept so an empty grid is not read
   *  as "they generated nothing". */
  withheld: WithheldOutput[];
  resources: WorkflowResource[];
  /** The other scalar generation params (size, steps, seed, …), in the order the metadata lists them. */
  settings: WorkflowSetting[];
  /** What the orchestrator charged, per Buzz account. Null when the read carried no transactions, which
   *  is not the same as a free generation. */
  charges: WorkflowCharge[] | null;
};

export type WorkflowSetting = { key: string; value: string };

/** Net of refunds already credited back by the orchestrator. */
export type WorkflowCharge = { accountType: string; debited: number; credited: number };

/** An output with no servable bytes. Deliberately carries no url: the panel must never link to one. */
export type WithheldOutput = {
  id: string | null;
  /** The orchestrator's `blockedReason`; null when it gave none (expiry, or no reason recorded). */
  reason: string | null;
  /** The rating the scanner gave it, when it rated it. */
  nsfwLevel: string | null;
  /** Why an output with no reason has no bytes, from its step's status; null once the step finished. */
  unserved: UnservedState | null;
};

export type UnservedState = 'generating' | 'failed' | 'canceled' | 'expired';

const UNSERVED_BY_STEP_STATUS: Record<string, UnservedState> = {
  unassigned: 'generating',
  preparing: 'generating',
  scheduled: 'generating',
  processing: 'generating',
  failed: 'failed',
  canceled: 'canceled',
  expired: 'expired',
};

/** A resource the workflow ran with, as its metadata recorded it. `model` is filled from the database
 *  after the read; it stays null for a version that no longer exists or a resource with no civitai
 *  version (a training epoch, a non-civitai AIR). */
export type WorkflowResource = {
  versionId: number | null;
  air: string | null;
  /** The name stored on the workflow itself, which only raw-AIR resources carry. */
  name: string | null;
  strength: number | null;
  model: { id: number; name: string | null; versionName: string | null; url: string } | null;
};

export type GeneratedWorkflowPage = {
  items: GeneratedWorkflow[];
  nextCursor: string | null;
  /** Rows the listing returned that belong to another account, dropped. Said, not hidden: a page that
   *  lost them all would otherwise read as an account with no generations. */
  otherOwners: number;
};

type Blobish = {
  id?: unknown;
  url?: unknown;
  available?: unknown;
  width?: unknown;
  height?: unknown;
  nsfwLevel?: unknown;
  blockedReason?: unknown;
};

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const VIDEO_EXTENSIONS = ['.mp4', '.webm', '.mov', '.m4v'];

/**
 * customComfy names its outputs only by filename — the step declares no media type, and a comfy graph
 * saves whatever its nodes were wired to save. The extension is the only signal there is; an
 * unrecognised one renders as an image, which shows a broken tile rather than dropping the evidence.
 */
function mediaTypeFromName(name: string): 'image' | 'video' {
  const path = name.split('?')[0].toLowerCase();
  return VIDEO_EXTENSIONS.some((ext) => path.endsWith(ext)) ? 'video' : 'image';
}

/** The blocked reason the main app's generator gives an output over its workflow's rating cap. */
export const NSFW_CAPPED_REASON = 'nsfwCapped';
/** The orchestrator's reason for a mature output of a request that doesn't allow mature content. */
export const MATURE_CONTENT_REASON = 'MatureContent';

/**
 * An output is media only when its url serves the output itself. Withheld (`available: false`, whose url
 * 404s), blocked (`blockedReason` set) and over the workflow's rating cap all come back with a url that
 * serves nothing or a placeholder or blur, so they are kept as withheld, without the url: drawn as the
 * output, a placeholder would read as what the user generated.
 */
function readBlob(
  raw: unknown,
  type: 'image' | 'video' | 'byName',
  nsfwCap: string | null,
  stepStatus: string | null,
  allowsMature: boolean
): GeneratedMedia | WithheldOutput | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Blobish;
  const url = str(b.url);
  const nsfwLevel = str(b.nsfwLevel);
  const reason = blockedReason(b);
  // The manager read leaves out the reason the owner sees, and serves these blurred. The rating rule
  // is the generator's own (`ratingBlock`); this reader does not know about private generations.
  const byRating = withheldByRating({ nsfwLevel, nsfwCap, allowMatureContent: allowsMature });
  if (!url || b.available === false || reason || byRating) {
    const withheldReason =
      reason ??
      (byRating === 'nsfwCapped' ? NSFW_CAPPED_REASON : null) ??
      (byRating ? MATURE_CONTENT_REASON : null);
    return {
      id: str(b.id),
      reason: withheldReason,
      nsfwLevel,
      unserved: withheldReason
        ? null
        : UNSERVED_BY_STEP_STATUS[(stepStatus ?? '').toLowerCase()] ?? null,
    };
  }
  const id = str(b.id) ?? url;
  return {
    id,
    url,
    type: type === 'byName' ? mediaTypeFromName(id) : type,
    width: int(b.width),
    height: int(b.height),
    nsfwLevel,
  };
}

function blockedReason(b: Blobish): string | null {
  const reason = str(b.blockedReason);
  // `none` is the orchestrator's own "not blocked".
  return reason === 'none' ? null : reason;
}

function readStepMedia(
  step: unknown,
  nsfwCap: string | null,
  allowsMature: boolean
): { media: GeneratedMedia[]; withheld: WithheldOutput[] } {
  const media: GeneratedMedia[] = [];
  const withheld: WithheldOutput[] = [];
  const output = (step as { output?: unknown } | null)?.output;
  if (!output || typeof output !== 'object') return { media, withheld };
  const stepStatus = str((step as { status?: unknown }).status);

  const o = output as { images?: unknown; video?: unknown; blob?: unknown; blobs?: unknown };
  const candidates: [unknown, 'image' | 'video' | 'byName'][] = [
    ...(Array.isArray(o.images) ? o.images.map((i): [unknown, 'image'] => [i, 'image']) : []),
    [o.video, 'video'],
    [o.blob, 'image'],
    // customComfy. `tempBlobs` sits beside this one and is deliberately skipped: it holds the graph's
    // intermediate artifacts, not what the user set out to make.
    ...(Array.isArray(o.blobs) ? o.blobs.map((b): [unknown, 'byName'] => [b, 'byName']) : []),
  ];

  for (const [raw, type] of candidates) {
    const read = readBlob(raw, type, nsfwCap, stepStatus, allowsMature);
    if (!read) continue;
    if ('url' in read) media.push(read);
    else withheld.push(read);
  }
  return { media, withheld };
}

const positiveInt = (v: unknown): number | null => {
  const n = int(v);
  return n !== null && Number.isSafeInteger(n) && n > 0 ? n : null;
};

/** Only a civitai AIR names a model version; another source's version segment is not one of ours. */
function versionFromAir(air: string): number | null {
  const parsed = Air.parseSafe(air);
  return parsed?.source === 'civitai' ? positiveInt(Number(parsed.version)) : null;
}

/**
 * The resources a metadata block lists. Generator workflows store `resources: [{ id, strength }]`
 * keyed by version id, enhancement steps key it `modelVersionId`, and video workflows put
 * `{ air, strength }` under `params.resources`. Training epochs carry a negative id with an `air`.
 */
function readResources(metadata: unknown): WorkflowResource[] {
  if (!metadata || typeof metadata !== 'object') return [];
  const m = metadata as { resources?: unknown; params?: { resources?: unknown } };
  const lists = [m.resources, m.params?.resources].filter(Array.isArray) as unknown[][];
  const out: WorkflowResource[] = [];
  for (const raw of lists.flat()) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as {
      id?: unknown;
      modelVersionId?: unknown;
      air?: unknown;
      name?: unknown;
      strength?: unknown;
    };
    const air = str(r.air);
    const versionId =
      positiveInt(r.id) ?? positiveInt(r.modelVersionId) ?? (air ? versionFromAir(air) : null);
    if (versionId === null && air === null) continue;
    out.push({ versionId, air, name: str(r.name), strength: int(r.strength), model: null });
  }
  return out;
}

// A workflow lists a handful; this bounds what one malformed row can make the page name and render.
export const MAX_RESOURCES_PER_WORKFLOW = 50;

/** One entry per resource across the workflow and its steps, the first mention winning. */
function dedupeResources(resources: WorkflowResource[]): WorkflowResource[] {
  const seen = new Set<string>();
  return resources.filter((r) => {
    const key = r.versionId !== null ? `v${r.versionId}` : `a${r.air}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Read by the request view as one row each; a malformed metadata block must not make it render hundreds.
export const MAX_SETTINGS_PER_WORKFLOW = 40;
const MAX_SETTING_LENGTH = 300;
// Shown in their own places on the card and the request view.
const NOT_SETTINGS = new Set(['prompt', 'negativePrompt', 'workflow', 'ecosystem', 'resources']);

function readSettings(params: Record<string, unknown>): WorkflowSetting[] {
  const out: WorkflowSetting[] = [];
  for (const [key, raw] of Object.entries(params)) {
    if (out.length >= MAX_SETTINGS_PER_WORKFLOW) break;
    if (NOT_SETTINGS.has(key)) continue;
    const value =
      typeof raw === 'string'
        ? raw
        : typeof raw === 'number' || typeof raw === 'boolean'
        ? String(raw)
        : null;
    // Objects and lists (source images, nested graphs) are not settings a moderator reads as a row.
    if (value === null || value === '') continue;
    out.push({
      key,
      value: value.length > MAX_SETTING_LENGTH ? `${value.slice(0, MAX_SETTING_LENGTH)}…` : value,
    });
  }
  return out;
}

/** Per-account sums of the charge legs, for the page. Null when the read carried no transactions. */
function readCharges(transactions: unknown): WorkflowCharge[] | null {
  const legs = readChargeLegs(transactions);
  if (!legs) return null;
  const byAccount = new Map<string, WorkflowCharge>();
  for (const leg of legs) {
    const row = byAccount.get(leg.accountType) ?? {
      accountType: leg.accountType,
      debited: 0,
      credited: 0,
    };
    if (leg.type === 'debit') row.debited += leg.amount;
    else row.credited += leg.amount;
    byAccount.set(leg.accountType, row);
  }
  return [...byAccount.values()];
}

function readWorkflow(raw: unknown): GeneratedWorkflow | null {
  if (!raw || typeof raw !== 'object') return null;
  const w = raw as {
    id?: unknown;
    createdAt?: unknown;
    status?: unknown;
    metadata?: { params?: Record<string, unknown>; resources?: unknown };
    steps?: unknown;
    tags?: unknown;
    transactions?: unknown;
    nsfwLevel?: unknown;
    allowMatureContent?: unknown;
  };
  const id = str(w.id);
  if (!id) return null;

  // Comfy Cloud sends `metadata: {}`, so every field read from it is null for those rows — the prompt
  // exists only inside the raw node graph at `steps[].input.workflow`. The media carries them instead.
  const params = w.metadata?.params ?? {};
  const tags = Array.isArray(w.tags)
    ? w.tags.filter((t): t is string => typeof t === 'string')
    : [];
  const origin = workflowOrigin(tags);
  const steps = Array.isArray(w.steps) ? w.steps : [];
  const media: GeneratedMedia[] = [];
  const withheld: WithheldOutput[] = [];
  const resources = readResources(w.metadata);
  for (const step of steps) {
    // Absent reads as allowed: only an explicit `false` withholds mature outputs.
    const read = readStepMedia(step, str(w.nsfwLevel), w.allowMatureContent !== false);
    media.push(...read.media);
    withheld.push(...read.withheld);
    resources.push(...readResources((step as { metadata?: unknown } | null)?.metadata));
  }

  return {
    id,
    requestUrl: generationRequestUrl(id),
    createdAt: str(w.createdAt),
    status: str(w.status),
    prompt: str(params.prompt),
    negativePrompt: str(params.negativePrompt),
    workflow: str(params.workflow),
    ecosystem: str(params.ecosystem),
    origin,
    sourceTag: origin === 'other' ? otherSourceTag(tags) : null,
    paramsMissing:
      (origin === 'onsite' || origin === 'untagged') &&
      !params.prompt &&
      !params.workflow &&
      !params.ecosystem,
    media,
    withheld,
    resources: dedupeResources(resources).slice(0, MAX_RESOURCES_PER_WORKFLOW),
    settings: readSettings(params),
    charges: readCharges(w.transactions),
    allowMatureContent: w.allowMatureContent !== false,
    nsfwCap: str(w.nsfwLevel),
  };
}

// Cloudflare cuts a request at 100 s, so this cannot go much higher. One heavy account measured 63-70 s
// for this call (2026-10-27); the slow-call log below shows whether others are close.
export const ORCHESTRATOR_TIMEOUT_MS = 90_000;
const SLOW_CALL_MS = 30_000;

function managerBase(): string {
  const base = orchestratorBase();
  if (!base) throw new Error('Orchestrator is not configured.');
  return base;
}

/**
 * A call to the orchestrator's manager API by path. `asService` is the app's own credential; a page
 * that reads as the signed-in moderator passes `moderatorOrchestratorFetch` bound to them instead.
 */
export type ManagerFetch = (path: string, init: RequestInit) => Promise<Response>;

export const asService: ManagerFetch = (path, init) =>
  orchestratorFetch(`${managerBase()}${path}`, init);

async function queryManagerWorkflows(
  query: URLSearchParams,
  timeoutMs: number,
  fetchManager: ManagerFetch
): Promise<{ items: unknown[] | null; next: string | null }> {
  const res = await fetchManager(`/v1/manager/workflows?${query}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`The orchestrator refused the query (${res.status}).`);
  const body = (await res.json()) as { items?: unknown; next?: unknown };
  return { items: Array.isArray(body.items) ? body.items : null, next: str(body.next) };
}

const ownedByAnother = (workflowId: string, userId: number) => {
  const owner = parseWorkflowId(workflowId)?.ownerId;
  return owner !== undefined && owner !== userId;
};

export async function getUserGeneratedWorkflows(
  userId: number,
  options: {
    take?: number;
    cursor?: string | null;
    source?: WorkflowSource;
    fetchManager?: ManagerFetch;
  } = {}
): Promise<GeneratedWorkflowPage> {
  if (!options.fetchManager) managerBase();
  const query = new URLSearchParams({
    UserId: String(userId),
    Take: String(Math.min(Math.max(options.take ?? 20, 1), 100)),
    ExcludeFailed: 'true',
  });
  const source = options.source ?? 'all';
  if (source !== 'all') query.set('Tags', WORKFLOW_SOURCE_TAGS[source]);
  if (options.cursor) query.set('Cursor', options.cursor);

  const started = Date.now();
  let outcome = 'error';
  let body: { items: unknown[] | null; next: string | null };
  try {
    body = await queryManagerWorkflows(
      query,
      ORCHESTRATOR_TIMEOUT_MS,
      options.fetchManager ?? asService
    );
    outcome = 'ok';
  } catch (e) {
    if (e instanceof Error && e.name === 'TimeoutError') outcome = 'timeout';
    throw e;
  } finally {
    const ms = Date.now() - started;
    if (ms > SLOW_CALL_MS) {
      void logToAxiom({
        name: 'user-workflows-slow',
        type: 'info',
        userId,
        source,
        ms,
        outcome,
      });
    }
  }
  // Never another account's: the owner is in the id, so a listing scoped to someone else (say, to the
  // moderator asking) can never pass its rows off as this account's.
  const read = (body.items ?? []).map(readWorkflow).filter((w): w is GeneratedWorkflow => !!w);
  const items = read.filter((w) => !ownedByAnother(w.id, userId));
  const otherOwners = read.length - items.length;
  if (otherOwners)
    void logToAxiom({
      name: 'user-workflows-other-owner',
      type: 'warning',
      userId,
      payload: { otherOwners },
    });
  return { items, nextCursor: body.next, otherOwners };
}

export const MAX_WORKFLOW_FILTER_IDS = MODERATOR_WORKFLOW_FILTER_MAX;
const BY_ID_CONCURRENCY = 8;
const BY_ID_CALL_TIMEOUT_MS = 20_000;
// Under Cloudflare's 100 s cut, with room for the slowest in-flight call to land.
const BY_ID_BUDGET_MS = 60_000;

export type WorkflowsByIdResult = {
  /** In the order they were asked for. */
  items: GeneratedWorkflow[];
  /** Not this account's, deleted, or past the orchestrator's retention. */
  notFound: string[];
  /** The orchestrator did not answer for these, so whether they exist is unknown. */
  unchecked: string[];
  /** Entries that are not workflow ids at all. */
  invalid: number;
  /** Valid ids past `cap`, not looked up. */
  overCap: number;
  cap: number;
};

/** Splits a `workflows=` value into distinct candidate ids, dropping empty entries. */
export const splitWorkflowIds = (raw: string): string[] => [
  ...new Set(
    raw
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
  ),
];

/**
 * Exactly the listed workflows of one account, read through the same per-user listing the panel pages
 * — never the by-id GET, which reaches any workflow by id alone.
 *
 * The listing walks the account's ids newest-first starting AT `Cursor`, so `Take=1` from a workflow's
 * own id answers with that workflow. 🔴 A cursor the orchestrator does not accept as this user's is
 * ignored rather than refused, and the walk starts from the account's NEWEST workflow instead — so the
 * returned id must equal the requested one, or a missing id would show some other generation.
 */
export async function getUserWorkflowsByIds(
  userId: number,
  rawIds: string,
  fetchManager: ManagerFetch = asService
): Promise<WorkflowsByIdResult> {
  // Up front, so an unconfigured service credential is an error, not every id "unchecked".
  if (fetchManager === asService) managerBase();
  let invalid = 0;
  const valid: string[] = [];
  for (const id of splitWorkflowIds(rawIds)) {
    if (parseWorkflowId(id)) valid.push(id);
    else invalid += 1;
  }
  const wanted = valid.slice(0, MAX_WORKFLOW_FILTER_IDS);
  const overCap = valid.length - wanted.length;
  const own = wanted.filter((id) => parseWorkflowId(id)!.ownerId === userId);

  const answers = await mapBounded(own, (id) => getUserWorkflowById(userId, id, fetchManager), {
    concurrency: BY_ID_CONCURRENCY,
    budgetMs: BY_ID_BUDGET_MS,
  });
  const byId = new Map(own.map((id, i) => [id, answers[i]]));

  const result: WorkflowsByIdResult = {
    items: [],
    notFound: [],
    unchecked: [],
    invalid,
    overCap,
    cap: MAX_WORKFLOW_FILTER_IDS,
  };
  for (const id of wanted) {
    const answer = byId.get(id);
    if (answer) result.items.push(answer);
    else if (answer === undefined && byId.has(id)) result.unchecked.push(id);
    else result.notFound.push(id);
  }
  return result;
}

/**
 * One workflow of one account, by the same per-user listing (see `getUserWorkflowsByIds`). Null when the
 * account has no such workflow; throws when the orchestrator could not be asked, so a caller can tell
 * the two apart, and tell a missing moderator sign-in apart from both.
 */
export async function getUserWorkflowById(
  userId: number,
  id: string,
  fetchManager: ManagerFetch = asService
): Promise<GeneratedWorkflow | null> {
  const raw = await findRawWorkflow(userId, id, fetchManager);
  return raw ? readWorkflow(raw) : null;
}

/** One charge leg as the orchestrator lists it: the Buzz transaction a debit made, or a credit back. */
export type ChargeLeg = {
  type: 'debit' | 'credit';
  /** The Buzz ledger transaction id; for a debit paid from a fund, a `fund-<id>` that is no ledger row. */
  id: string | null;
  accountType: string;
  amount: number;
};

/**
 * One workflow and its charge legs from one read, as `getUserWorkflowById`. Server-side only: the page
 * gets the per-account sums (`charges`), never a ledger id. Null when the account has no such workflow.
 */
export async function getUserWorkflowWithLegs(
  userId: number,
  id: string,
  fetchManager: ManagerFetch
): Promise<{ workflow: GeneratedWorkflow; legs: ChargeLeg[] | null } | null> {
  const raw = await findRawWorkflow(userId, id, fetchManager);
  const workflow = raw ? readWorkflow(raw) : null;
  // `legs` is null when the read carried no transaction list: unknown, not "charged nothing".
  return workflow
    ? { workflow, legs: readChargeLegs((raw as { transactions?: unknown }).transactions) }
    : null;
}

/** The manager API serialises enums PascalCase (`Debit`, `Yellow`), the consumer API camelCase. Null
 *  when the read carried no transaction list. */
function readChargeLegs(transactions: unknown): ChargeLeg[] | null {
  const list = (transactions as { list?: unknown } | null | undefined)?.list;
  if (!Array.isArray(list)) return null;
  return list.flatMap((t): ChargeLeg[] => {
    if (!t || typeof t !== 'object') return [];
    const leg = t as { type?: unknown; amount?: unknown; accountType?: unknown; id?: unknown };
    const type = str(leg.type)?.toLowerCase();
    const amount = int(leg.amount);
    if ((type !== 'debit' && type !== 'credit') || amount === null) return [];
    return [
      {
        type,
        id: str(leg.id),
        accountType: str(leg.accountType)?.toLowerCase() ?? 'unknown',
        amount,
      },
    ];
  });
}

async function findRawWorkflow(
  userId: number,
  id: string,
  fetchManager: ManagerFetch
): Promise<unknown | null> {
  const { items } = await queryManagerWorkflows(
    new URLSearchParams({ UserId: String(userId), Take: '1', Cursor: id }),
    BY_ID_CALL_TIMEOUT_MS,
    fetchManager
  );
  // A 2xx without a list is not an answer about the id, so it must not read as "not found".
  if (!items) throw new Error('The orchestrator answered without a workflow list.');
  return items.find((w) => readWorkflow(w)?.id === id) ?? null;
}
