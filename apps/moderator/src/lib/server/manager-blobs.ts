import { isProhibitedBlockedReason } from '@civitai/shared/orchestrator-blocked-reason';
import { logToAxiom } from './axiom';
import { mapBounded } from './bounded';
import { asService, type ManagerFetch, type WithheldOutput } from './user-workflows.service';

/**
 * What a moderator may see of one withheld output's original, from the orchestrator's manager blob
 * route. The route's presigned link never leaves the server: the page shows the original through
 * `/api/generation-original`, which resolves it again per view and records who looked.
 *
 * - `original`: there is an original to show.
 * - `withheld`: the route gives moderators none (moderation-blocked, CSAM-reviewed), or the blob's own
 *   block is for prohibited content.
 * - `gone`: the blob no longer exists.
 * - `unreadable`: the route could not be asked or refused; whether an original exists is unknown.
 */
export type BlobView = {
  status: 'original' | 'withheld' | 'gone' | 'unreadable';
  contentType: string | null;
  nsfwLevel: string | null;
  /** The inherited rating ceiling (`nsfw-ceiling`): above it, the owner is not shown the output. */
  nsfwCeiling: string | null;
  /** The blob's own block, as its metadata records it. */
  blockedReason: string | null;
  /** The recorded review verdict, as its metadata records it. */
  review: string | null;
  /** Who last set the rating by hand (`nsfw-level-rated-by`, e.g. `civitai-<userId>`) and when
   *  (`nsfw-level-rated-at`, Unix seconds, as ISO); the request read names them. */
  ratedBy: { id: string; username: string | null; at: string | null } | null;
  /** The read carried the blob's metadata. See `confirmsClear`. */
  recorded: boolean;
};

type BlobRead = { url: string | null; meta: Omit<BlobView, 'status'> };

const CONCURRENCY = 6;
const CALL_TIMEOUT_MS = 10_000;
// A request has a handful of outputs; this bounds the page if the orchestrator is slow for all of them.
const BUDGET_MS = 20_000;

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

const unixSeconds = (v: unknown): string | null => {
  const seconds = Number(str(v));
  // Seconds, by the orchestrator's own writes; anything past year 5000 is not, and is dropped.
  return Number.isFinite(seconds) && seconds > 0 && seconds < 1e11
    ? new Date(seconds * 1000).toISOString()
    : null;
};

/**
 * Whether a blob's record, read now, can clear the output of a child-safety review: a record was read,
 * with metadata, and it carries a rating whenever the workflow shows one (an unrated output has none).
 * A record missing what the workflow knows may be missing its review or block too, so a child-safety
 * check refuses rather than read the silence as clear.
 */
export const confirmsClear = (view: BlobView | undefined, workflowNsfwLevel: string | null) =>
  !!view &&
  (view.status === 'original' || view.status === 'withheld') &&
  view.recorded &&
  (workflowNsfwLevel === null || view.nsfwLevel !== null);

/** A blob's recorded review verdict says it is under child-safety (CSAM) review. */
export const isCsamReview = (review: string | null) => review?.toLowerCase() === 'csam';

/** The Civitai user id in an orchestrator caller id (`civitai-<id>`, or a bare id); null for another. */
export const civitaiUserIdOf = (callerId: string): number | null => {
  const match = /^(?:civitai-)?(\d+)$/.exec(callerId);
  return match ? Number(match[1]) : null;
};

function readBlob(raw: unknown): BlobRead | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as { url?: unknown; metadata?: unknown };
  const m = (b.metadata && typeof b.metadata === 'object' ? b.metadata : {}) as Record<
    string,
    unknown
  >;
  const recorded = Object.keys(m).length > 0;
  const blockedReason = str(m['blocked-reason']);
  const rater = str(m['nsfw-level-rated-by']);
  return {
    // Checked again here, not only before asking: the workflow read can lack the reason the blob has.
    url: isProhibitedBlockedReason(blockedReason) ? null : str(b.url),
    meta: {
      contentType: str(m['Content-Type']),
      nsfwLevel: str(m['nsfw-level']),
      nsfwCeiling: str(m['nsfw-ceiling']),
      blockedReason,
      review: str(m['review']),
      ratedBy: rater
        ? { id: rater, username: null, at: unixSeconds(m['nsfw-level-rated-at']) }
        : null,
      recorded,
    },
  };
}

type Fetched =
  | { kind: 'read'; blob: BlobRead }
  | { kind: 'gone' }
  | { kind: 'refused'; status: number };

async function fetchBlob(blobId: string, fetchManager: ManagerFetch): Promise<Fetched> {
  const res = await fetchManager(`/v1/manager/blobs/${encodeURIComponent(blobId)}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  if (res.status === 404 || res.status === 410) {
    void res.body?.cancel();
    return { kind: 'gone' };
  }
  if (!res.ok) {
    void res.body?.cancel();
    return { kind: 'refused', status: res.status };
  }
  const blob = readBlob(await res.json());
  if (!blob) throw new Error('The orchestrator answered the blob read with no record.');
  return { kind: 'read', blob };
}

const NO_META = {
  contentType: null,
  nsfwLevel: null,
  nsfwCeiling: null,
  blockedReason: null,
  review: null,
  ratedBy: null,
  recorded: false,
};

/** The withheld outputs whose original may be asked for: never a prohibited block, never one still
 *  generating or failed, never one without an id. */
export const originalsToAsk = (withheld: WithheldOutput[]): string[] => [
  ...new Set(
    withheld
      .filter((o) => o.id && !o.unserved && !isProhibitedBlockedReason(o.reason))
      .map((o) => o.id!)
  ),
];

/** What each of these blobs offers a moderator, keyed by blob id, read as that moderator
 *  (`asModerator`); the app's own credential only for a caller with no moderator. Never carries a link. */
export async function getBlobViews(
  blobIds: string[],
  fetchManager: ManagerFetch = asService
): Promise<Record<string, BlobView>> {
  const answers = await mapBounded(blobIds, (id) => fetchBlob(id, fetchManager), {
    concurrency: CONCURRENCY,
    budgetMs: BUDGET_MS,
  });
  const out: Record<string, BlobView> = {};
  blobIds.forEach((id, i) => {
    const answer = answers[i];
    if (answer?.kind === 'read')
      out[id] = { status: answer.blob.url ? 'original' : 'withheld', ...answer.blob.meta };
    else if (answer?.kind === 'gone') out[id] = { status: 'gone', ...NO_META };
    else {
      // The status only: a body could carry a link. No answer at all is a timeout, the budget running
      // out, or an unconfigured credential.
      void logToAxiom({
        name: 'manager-blob-unreadable',
        type: 'warning',
        status: answer?.kind === 'refused' ? answer.status : null,
      });
      out[id] = { status: 'unreadable', ...NO_META };
    }
  });
  return out;
}

/** The manager blob route answered, refusing: `status` is its HTTP status. */
export class BlobReadRefused extends Error {
  constructor(readonly status: number) {
    super(`The orchestrator refused the blob read (${status}).`);
  }
}

/**
 * The original of one blob for a single view, for the proxy that streams it: its fresh link and type,
 * or null when there is none to show. Throws when the orchestrator could not be asked.
 */
export async function resolveBlobOriginal(
  blobId: string,
  fetchManager: ManagerFetch = asService
): Promise<{ url: string; contentType: string | null } | null> {
  const fetched = await fetchBlob(blobId, fetchManager);
  if (fetched.kind === 'refused') throw new BlobReadRefused(fetched.status);
  if (fetched.kind === 'gone' || !fetched.blob.url) return null;
  return { url: fetched.blob.url, contentType: fetched.blob.meta.contentType };
}
