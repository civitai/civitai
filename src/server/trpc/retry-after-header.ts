import type { TRPCError } from '@trpc/server';
import { rateLimitMetaOf } from '~/server/utils/rate-limit-error';

/**
 * `Retry-After` for a response whose every call was refused with rate-limit meta: the longest of
 * their retry times, so a client that waits that long can retry all of them. A batch shares one set
 * of headers, so one with any call answered or refused for another reason gets none; its callers
 * read `data.rateLimit`.
 */
export function retryAfterHeader({
  errors,
  info,
  paths,
}: {
  errors: readonly TRPCError[];
  info?: { calls: readonly unknown[] };
  paths?: readonly string[];
}) {
  const callCount = info?.calls.length ?? paths?.length ?? 0;
  if (callCount === 0 || errors.length !== callCount) return undefined;
  let retryAfterSeconds: number | undefined;
  for (const error of errors) {
    const rateLimit = rateLimitMetaOf(error);
    if (!rateLimit) return undefined;
    retryAfterSeconds = Math.max(retryAfterSeconds ?? 0, rateLimit.retryAfterSeconds);
  }
  return retryAfterSeconds === undefined ? undefined : String(retryAfterSeconds);
}
