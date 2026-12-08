import { MINI_MODERATION_EXPIRES_MS } from '~/server/utils/mini-moderation-state';
import { providerLinkRefreshAt } from '~/server/services/download-link/provider-link-refresh';
import { blobUrlUsableUntil } from '~/shared/orchestrator/blob-url';

/**
 * Mini's `X-Expires` (ms): when the orchestrator's cached copy of the response goes stale, the
 * earliest of what the response carries that expires. A moderation block and an epoch URL are kept
 * at most an hour; a download link until its refresh point (`providerLinkRefreshAt`), hours out for
 * a fresh one. Undefined when nothing applies.
 */
export function miniResponseExpiresAt({
  now,
  alreadySet,
  moderation,
  epochUrl,
  downloadLinkExpiresAt,
}: {
  now: number;
  /** An `X-Expires` the endpoint wrapper already set (a stale `?etag`). */
  alreadySet?: number;
  moderation: boolean;
  /** The re-signed epoch URL, when the response carries one. */
  epochUrl?: string;
  downloadLinkExpiresAt?: number;
}): number | undefined {
  const hour = now + MINI_MODERATION_EXPIRES_MS;
  const candidates: number[] = [];
  if (alreadySet !== undefined && !isNaN(alreadySet)) candidates.push(alreadySet);
  if (moderation) candidates.push(hour);
  // A signed URL's term is capped at the hour, so the rest of the response (coverage, access, fees)
  // is refreshed as often as the moderation block's, however long the URL is good for.
  const epochUsableUntil = epochUrl ? blobUrlUsableUntil(epochUrl) : undefined;
  if (epochUsableUntil !== undefined) candidates.push(Math.min(epochUsableUntil, hour));
  if (downloadLinkExpiresAt !== undefined)
    candidates.push(providerLinkRefreshAt(downloadLinkExpiresAt));
  return candidates.length ? Math.min(...candidates) : undefined;
}
