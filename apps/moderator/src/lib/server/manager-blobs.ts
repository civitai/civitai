import { isProhibitedBlockedReason } from '@civitai/shared/orchestrator-blocked-reason';
import { mapBounded } from './bounded';
import { asService, type ManagerFetch, type WithheldOutput } from './user-workflows.service';

/**
 * What the orchestrator's manager API holds for one output blob. `url` is a short-lived (about 15
 * minutes) presigned link to the unblurred original, or null when the orchestrator withholds it
 * (moderation-blocked or CSAM-reviewed). It is shown in the page that asked and never stored, logged or
 * cached: the page response that carries it is `no-store`.
 */
export type BlobOriginal = {
  url: string | null;
  urlExpiresAt: string | null;
  contentType: string | null;
  nsfwLevel: string | null;
  /** The blob's own block, as its metadata records it. */
  blockedReason: string | null;
  /** The recorded review verdict, as its metadata records it. */
  review: string | null;
};

const CONCURRENCY = 6;
const CALL_TIMEOUT_MS = 10_000;
// A request has a handful of outputs; this bounds the page if the orchestrator is slow for all of them.
const BUDGET_MS = 20_000;

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

function readBlobOriginal(raw: unknown): BlobOriginal | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as { url?: unknown; urlExpiresAt?: unknown; metadata?: unknown };
  const m = (b.metadata && typeof b.metadata === 'object' ? b.metadata : {}) as Record<
    string,
    unknown
  >;
  return {
    url: str(b.url),
    urlExpiresAt: str(b.urlExpiresAt),
    contentType: str(m['Content-Type']),
    nsfwLevel: str(m['nsfw-level']),
    blockedReason: str(m['blocked-reason']),
    review: str(m['review']),
  };
}

/** The withheld outputs whose original may be asked for: never a prohibited block, never one still
 *  generating or failed, never one without an id. */
export const originalsToAsk = (withheld: WithheldOutput[]): string[] => [
  ...new Set(
    withheld
      .filter((o) => o.id && !o.unserved && !isProhibitedBlockedReason(o.reason))
      .map((o) => o.id!)
  ),
];

/**
 * The originals of these blobs, keyed by blob id, read with the app's own credential (the manager blob
 * route takes it). A blob missing from the result could not be read — gone, refused or timed out — and
 * keeps its placeholder.
 */
export async function getBlobOriginals(
  blobIds: string[],
  fetchManager: ManagerFetch = asService
): Promise<Record<string, BlobOriginal>> {
  const answers = await mapBounded(
    blobIds,
    async (id) => {
      const res = await fetchManager(`/v1/manager/blobs/${encodeURIComponent(id)}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      if (!res.ok) {
        void res.body?.cancel();
        return null;
      }
      return readBlobOriginal(await res.json());
    },
    { concurrency: CONCURRENCY, budgetMs: BUDGET_MS }
  );
  const out: Record<string, BlobOriginal> = {};
  blobIds.forEach((id, i) => {
    const answer = answers[i];
    if (answer) out[id] = answer;
  });
  return out;
}
