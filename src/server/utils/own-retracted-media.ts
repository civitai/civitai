import type { NextApiRequest, NextApiResponse } from 'next';
import { isProbeableMediaKey } from '@civitai/shared/media-key';
import { prefixCacheKey } from '@civitai/redis';
import {
  RETRACTED_MEDIA_MAX_BYTES,
  RETRACTED_MEDIA_STREAM_MS,
  retractedMediaOwnRateKey,
} from '@civitai/shared/retracted-media';
import type { OwnRetractedMedia } from '~/server/services/retracted-media.service';
import { storedMediaQuerySchema } from '~/server/schema/stored-media.schema';
import { resolveUsageLimit } from '~/server/services/usage-limit-config.service';
import { checkFixedWindow } from '~/server/utils/public-api-rate-limit';
import { rateLimitMetaFor, usageLimitMeta } from '~/server/utils/rate-limit-error';
import { isFullScopeSession } from '~/server/utils/require-full-scope-session';
import { holdLeavesImage } from '~/server/utils/held-level';
import { streamStoredMedia } from '~/server/utils/stream-stored-media';

export type OwnRetractedMediaDeps = {
  viewer: {
    id: number;
    /** A moderator acting as the owner. */
    impersonated: boolean;
    /** A browser session or a full-access key, not a scoped key or app token. */
    fullScope: boolean;
  };
  /** The `ownerBlockedMedia` flag for this viewer. */
  enabled: () => Promise<boolean>;
  /** Whether this viewer is under `max` reads a minute, and if not, for how long. */
  rateLimit: (
    max: number
  ) => Promise<{ allowed: boolean; retryAfterSeconds?: number; count?: number }>;
  /** `getOwnRetractedMedia` for this viewer. */
  readMedia: (imageId: number) => Promise<OwnRetractedMedia | null>;
  /** `getHeldLevelsByPost` for one post: the level its model holds it to, and that model's owner. */
  heldFor: (postId: number) => Promise<{ level: number; ownerId?: number } | undefined>;
};

/** The route's `rateLimit`: a fixed minute per owner, closed when the counter can't be read. */
export const ownRetractedMediaRateLimit =
  (userId: number): OwnRetractedMediaDeps['rateLimit'] =>
  (max) =>
    checkFixedWindow(prefixCacheKey(retractedMediaOwnRateKey(userId)), max, 60, {
      failOpen: false,
    });

/** The route's `viewer`, from the signed-in user and the request that carried their sign-in. */
export const ownRetractedMediaViewer = (
  req: NextApiRequest,
  user: { id: number },
  session: { impersonatedBy?: unknown }
): OwnRetractedMediaDeps['viewer'] => ({
  id: user.id,
  impersonated: session.impersonatedBy != null,
  fullScope: isFullScopeSession(req),
});

/**
 * `/api/retracted-media/own/[imageId]`: the signed-in owner's own blocked image or video, from
 * storage, since the public CDN stops serving a blocked image's url. The browser names an image id;
 * the key comes from the row, only for an image `readMedia` leaves this owner, and the bytes come
 * through this server, so the storage URL never leaves it. A refusal of the image itself (not
 * owned, not allowed, held) answers 404, as a missing image.
 */
export async function serveOwnRetractedMedia(
  req: NextApiRequest,
  res: NextApiResponse,
  { viewer, enabled, rateLimit, readMedia, heldFor }: OwnRetractedMediaDeps
) {
  res.setHeader('cache-control', 'private, no-store');
  if (!(await enabled())) return void res.status(404).json({ error: 'Not available here' });
  if (viewer.impersonated || !viewer.fullScope)
    return void res.status(403).json({ error: 'Not available with this sign-in' });

  const parsed = storedMediaQuerySchema.safeParse(req.query);
  if (!parsed.success) return void res.status(400).json({ error: 'Bad image id' });
  const { imageId } = parsed.data;

  const { limit: max } = await resolveUsageLimit('media.own-retracted-reads', { id: viewer.id });
  const limit = await rateLimit(max);
  if (!limit.allowed) {
    const retryAfterSeconds = limit.retryAfterSeconds ?? 60;
    // No count: the store failed closed, so the owner did not reach their own limit.
    const rateLimit =
      limit.count === undefined
        ? rateLimitMetaFor(retryAfterSeconds)
        : usageLimitMeta('media.own-retracted-reads', retryAfterSeconds);
    res.setHeader('retry-after', String(rateLimit.retryAfterSeconds));
    return void res.status(429).json({ error: 'Too many requests', rateLimit });
  }

  const media = await readMedia(imageId).catch(() => 'failed' as const);
  if (media === 'failed')
    return void res.status(503).json({ error: 'Could not check this image; retry' });
  if (!media || !isProbeableMediaKey(media.url))
    return void res.status(404).json({ error: 'Not available here' });
  const hold = media.postId
    ? await heldFor(media.postId).catch(() => 'failed' as const)
    : undefined;
  if (hold === 'failed')
    return void res.status(503).json({ error: 'Could not check this image; retry' });
  if (!holdLeavesImage(hold, viewer.id, media.nsfwLevel))
    return void res.status(404).json({ error: 'Not available here' });
  if (req.query.probe === '1') return void res.status(204).end();

  await streamStoredMedia(req, res, {
    label: 'own-retracted-media',
    media: { url: media.url, type: media.type, mimeType: media.mimeType },
    audit: async () => undefined,
    maxBytes: RETRACTED_MEDIA_MAX_BYTES,
    streamMs: RETRACTED_MEDIA_STREAM_MS,
  });
}
