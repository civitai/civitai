import { TRPCError } from '@trpc/server';
import {
  getUsageLimitDef,
  usageLimitDefsById,
  usageLimitReportsCounts,
  type UsageLimitId,
} from '~/shared/constants/usage-limits';
import type { RateLimitMeta } from '~/shared/utils/rate-limit-meta';

/** The house retry metadata for a refusal that may be retried in `retryAfterSeconds`. */
export function rateLimitMetaFor(retryAfterSeconds: number): RateLimitMeta {
  return {
    retryAfterSeconds,
    retryAt: new Date(Date.now() + retryAfterSeconds * 1000).toISOString(),
  };
}

/** The retry metadata of a refusal that clears at `at` (epoch ms): at least a second away. */
export function rateLimitMetaUntil(at: number): RateLimitMeta {
  return rateLimitMetaFor(Math.max(1, Math.ceil((at - Date.now()) / 1000)));
}

/**
 * Throws an upstream service's 429 on to the caller: with the retry meta when the upstream said
 * when (`Retry-After`), else as a bare refusal, since no retry time would be true.
 */
export function throwUpstreamRateLimited(
  retryAfterSeconds: number | undefined,
  message = `Slow down! You've made too many requests. Please take a breather`
): never {
  if (retryAfterSeconds) throwRateLimited(rateLimitMetaFor(retryAfterSeconds), message);
  throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message });
}

/**
 * Throws the TOO_MANY_REQUESTS refusal carrying `meta` as `cause.rateLimit`, where the tRPC
 * error formatter and `handleEndpointError` lift it. `message` is the caller's prose.
 */
export function throwRateLimited(meta: RateLimitMeta, message: string): never {
  throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message, cause: { rateLimit: meta } });
}

/** What a refusal by a limit that reports counts says about them. `used` may exceed `limit`. */
export type UsageLimitCounts = {
  limit: number;
  used: number;
  /** The window's length, for a windowed limit; omitted for a standing one. */
  windowSeconds?: number;
  /** When the whole window is clear, for a windowed limit. */
  resetAt?: Date;
};

/** Re-check interval for a standing allowance, which no instant clears (no `resetAt`). */
export const STANDING_USAGE_LIMIT_RETRY_SECONDS = 60 * 60;

/** Seconds from `now` to the next UTC midnight (at least 1), and that instant. */
export function nextUtcDay(now = Date.now()): { retryAfterSeconds: number; resetAt: Date } {
  const d = new Date(now);
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
  return { retryAfterSeconds: Math.max(1, Math.ceil((end.getTime() - now) / 1000)), resetAt: end };
}

/** A count the meta can carry: a whole number, at least 0 (`parseRateLimitMeta` drops others). */
const wholeCount = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0);

/** `meta` with `counts` added, as the meta's count fields. */
export function withUsageCounts(meta: RateLimitMeta, counts: UsageLimitCounts): RateLimitMeta {
  const limit = wholeCount(counts.limit);
  const used = wholeCount(counts.used);
  const withCounts: RateLimitMeta = { ...meta, limit, used, remaining: Math.max(0, limit - used) };
  if (counts.windowSeconds !== undefined)
    withCounts.windowSeconds = wholeCount(counts.windowSeconds);
  if (counts.resetAt && !Number.isNaN(counts.resetAt.getTime()))
    withCounts.resetAt = counts.resetAt.toISOString();
  return withCounts;
}

/**
 * The meta of a refusal by registry entry `id`, for a service that counts the limit itself. Its
 * kind, and whether the counts are kept, come from the registry (`usageLimitReportsCounts`).
 */
export function usageLimitMeta(
  id: UsageLimitId,
  retryAfterSeconds: number,
  counts?: UsageLimitCounts
): RateLimitMeta {
  const def = getUsageLimitDef(id);
  const meta: RateLimitMeta = {
    ...rateLimitMetaFor(Math.max(1, Math.ceil(retryAfterSeconds))),
    id,
    kind: def.kind,
  };
  return counts && usageLimitReportsCounts(def) ? withUsageCounts(meta, counts) : meta;
}

/**
 * A counter refusal's meta. With no `count` the store failed closed, so the caller did not reach
 * their own limit and the meta names no entry; nor does it without an `id`. `counts` is read only
 * with a `count`.
 */
export function counterRefusalMeta(
  id: UsageLimitId | undefined,
  retryAfterSeconds: number,
  count: number | undefined,
  counts?: UsageLimitCounts
): RateLimitMeta {
  return id && count !== undefined
    ? usageLimitMeta(id, retryAfterSeconds, counts)
    : rateLimitMetaFor(retryAfterSeconds);
}

/** Throws the TOO_MANY_REQUESTS refusal by registry entry `id`, carrying its meta. */
export function throwUsageLimited(
  id: UsageLimitId,
  retryAfterSeconds: number,
  message: string,
  counts?: UsageLimitCounts
): never {
  throwRateLimited(usageLimitMeta(id, retryAfterSeconds, counts), message);
}

/**
 * Throws the refusal by a rolling-window entry that its own service counts (`countedBy: 'owner'`):
 * a slot frees when the oldest counted use, `oldestAt`, leaves the window.
 */
export function throwRollingUsageLimited(
  id: UsageLimitId,
  {
    limit,
    used,
    oldestAt,
    message,
  }: { limit: number; used: number; oldestAt?: Date; message: string }
): never {
  const { window } = getUsageLimitDef(id);
  if (window.type !== 'rolling') throw new Error(`${id} is not a rolling-window limit`);
  const freesAt = (oldestAt?.getTime() ?? Date.now()) + window.seconds * 1000;
  throwUsageLimited(id, (freesAt - Date.now()) / 1000, message, {
    limit,
    used,
    windowSeconds: window.seconds,
  });
}

const META_FIELDS = [
  'retryAfterSeconds',
  'retryAt',
  'id',
  'kind',
] as const satisfies readonly (keyof RateLimitMeta)[];
const PRODUCT_FIELDS = [
  'limit',
  'used',
  'remaining',
  'windowSeconds',
  'resetAt',
] as const satisfies readonly (keyof RateLimitMeta)[];

/**
 * Whether a refusal's meta may carry counts: a product limit's, or an abuse limit the registry
 * marks `reportsCounts` (`usageLimitReportsCounts`). Decided from the registry for a registry id,
 * so a writer cannot publish an abuse limit's numbers by labelling its meta `product`.
 */
function metaReportsCounts(source: Record<string, unknown>): boolean {
  const def = typeof source.id === 'string' ? usageLimitDefsById.get(source.id) : undefined;
  if (def) return usageLimitReportsCounts(def);
  return source.kind === 'product';
}

/**
 * The retry metadata a TOO_MANY_REQUESTS `TRPCError` carries, or `undefined`. Copies only the
 * `RateLimitMeta` fields, and the counts only for a limit that reports them (a product limit, or
 * an abuse limit the registry marks `reportsCounts`), so anything else a writer puts on
 * `cause.rateLimit` never reaches a client.
 */
export function rateLimitMetaOf(error: unknown): RateLimitMeta | undefined {
  if (!(error instanceof TRPCError) || error.code !== 'TOO_MANY_REQUESTS') return undefined;
  const rateLimit = (error.cause as { rateLimit?: unknown } | undefined)?.rateLimit;
  if (!rateLimit || typeof rateLimit !== 'object') return undefined;
  const source = rateLimit as Record<string, unknown>;
  const meta: Record<string, unknown> = {
    retryAfterSeconds: source.retryAfterSeconds,
    retryAt: source.retryAt,
  };
  // Counts of an abuse limit must never reach a client, whoever built the meta, unless the
  // registry says that limit reports them.
  const fields = metaReportsCounts(source) ? [...META_FIELDS, ...PRODUCT_FIELDS] : META_FIELDS;
  for (const field of fields) if (source[field] !== undefined) meta[field] = source[field];
  return meta as RateLimitMeta;
}
