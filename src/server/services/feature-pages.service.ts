import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { CIVITAI_OWNED_DOMAINS, hubBaseUrl, registrableDomain } from '@civitai/auth';
import { env } from '~/env/server';
import { hubServiceToken } from '~/server/auth/hub-service-token';
import { isLocalOrigin } from '~/env/local-origin';
import { logToAxiom, safeError } from '~/server/logging/client';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { clusterCacheGuard } from '~/server/redis/cluster-cache-guard';
import type {
  FeaturePageMineInput,
  FeaturePageVoteInput,
} from '~/server/schema/feature-pages.schema';
import { fetchThroughCache } from '~/server/utils/cache-helpers';
import { outboundFetch } from '~/server/utils/fetch-timeout';
import { withTimeoutFallback } from '~/server/utils/timeout-helpers';
import {
  FEATURE_PAGES_FEATURE_URN_PREFIX,
  FEATURE_PAGES_HOST_ORIGINS,
  featurePageSlugRegex,
  featurePageTitleFromSlug,
} from '~/shared/constants/feature-pages.constants';
import {
  PLATFORM_HANDLE_PATH,
  PLATFORM_REWRITE_OWED,
  PLATFORM_ROUTE_MISSING,
  PLATFORM_VOTES_ERASE_PATH,
  platformRefusalSchema,
  viewerHandleSchema,
  votesErasedSchema,
} from '~/server/services/feature-pages/platform-wire';

// The data.civitai.com platform's internal write path (no ingress), and the audience of its tokens.
const SIGNER_TOKEN_RESOURCE = 'https://data.civitai.com';
const SIGNER_VOTE_PATH = '/internal/vote';
const SIGNER_MINE_PATH = '/internal/mine';

const SIGNER_TIMEOUT_MS = 8_000;
const VIEWER_HANDLE_TTL_SECONDS = 24 * 60 * 60;
const VIEWER_HANDLE_TIMEOUT_MS = 1_500;
const VIEWER_HANDLE_MISS_TTL_SECONDS = 60;

const log = (data: MixedObject) => logToAxiom({ name: 'feature-pages', type: 'error', ...data });

/**
 * The frame URL for a feature page, or null when the page must not render. The frame gets a real
 * origin (allow-same-origin), so it must not share a registrable domain with any of our sites: it
 * would receive their Domain= session cookies.
 */
export function resolveFeaturePageEmbed(
  embedUrl: string | undefined,
  feature: string,
  servingHost: string | undefined
): { src: string; origin: string } | null {
  if (!embedUrl) return null;
  // The frame trusts the host it is given: pass only a listed origin, or a local one outside production.
  const served = (servingHost ?? '').toLowerCase();
  const host = (FEATURE_PAGES_HOST_ORIGINS as readonly string[]).includes(`https://${served}`)
    ? `https://${served}`
    : served && env.NODE_ENV !== 'production' && isLocalOrigin(`http://${served}`, env.NODE_ENV)
    ? `http://${served}`
    : null;
  if (!host) return null;
  let url: URL;
  try {
    url = new URL(embedUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalOrigin(url.href)))
    return null;
  const site = registrableDomain(url.hostname.replace(/\.$/, ''));
  if (site && (CIVITAI_OWNED_DOMAINS as readonly string[]).includes(site)) return null;
  url.searchParams.set('feature', feature);
  url.searchParams.set('host', host);
  return { src: url.href, origin: url.origin };
}

function signerConfig() {
  const { FEATURE_PAGES_SIGNER_URL, FEATURE_PAGES_CLIENT_ID, FEATURE_PAGES_CLIENT_SECRET } = env;
  if (!FEATURE_PAGES_SIGNER_URL || !FEATURE_PAGES_CLIENT_ID || !FEATURE_PAGES_CLIENT_SECRET)
    return null;
  if (!hubBaseUrl()) return null;
  return {
    signerUrl: FEATURE_PAGES_SIGNER_URL.replace(/\/+$/, ''),
    clientId: FEATURE_PAGES_CLIENT_ID,
    clientSecret: FEATURE_PAGES_CLIENT_SECRET,
  };
}

export const isFeaturePagesSignerConfigured = () => signerConfig() !== null;

const tryAgain = () =>
  new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Feature pages: try again' });

/** The platform did not answer: no token, no connection, or a timeout. Safe to retry. */
export class SignerUnavailableError extends Error {
  constructor(cause: unknown) {
    super('feature pages signer unavailable', { cause });
    this.name = 'SignerUnavailableError';
  }
}

export type SignerReply = { status: number; body: unknown };

/**
 * One call to the platform's internal write path with a cached service token, re-minted once on a
 * 401. Answers whatever status the platform gave; throws only when there was no answer.
 */
export async function callSigner(
  path: string,
  init: (
    | { method: 'POST'; body: Record<string, unknown> }
    | { method: 'GET'; query: URLSearchParams }
  ) & { timeoutMs?: number }
): Promise<SignerReply> {
  const config = signerConfig();
  if (!config)
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Feature pages are not set up' });

  const url =
    init.method === 'GET'
      ? `${config.signerUrl}${path}?${init.query.toString()}`
      : `${config.signerUrl}${path}`;
  const send = (token: string) =>
    outboundFetch(url, {
      timeoutMs: init.timeoutMs ?? SIGNER_TIMEOUT_MS,
      method: init.method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.method === 'POST' ? { body: JSON.stringify(init.body) } : {}),
    });

  let res: Response;
  try {
    res = await hubServiceToken(SIGNER_TOKEN_RESOURCE, config).call(send);
  } catch (e) {
    log({ message: 'signer call failed', path, error: safeError(e) });
    throw new SignerUnavailableError(e);
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

type FeaturePageRequest = {
  ctx: {
    query: { slug?: string | string[] };
    req: { headers: { host?: string } };
    res: { setHeader: (name: string, value: string) => unknown };
  };
  features?: { featurePages?: boolean } | null;
  session?: { user?: { id: number } } | null;
};

/** The server-side props of /features/[slug]. */
export async function getFeaturePageProps({ ctx, features, session }: FeaturePageRequest) {
  // The frame's props depend on the request, so no cache may hold the page for another viewer.
  ctx.res.setHeader('Cache-Control', 'private, no-store');
  if (!features?.featurePages) return { notFound: true as const };
  const slug = ctx.query.slug;
  if (typeof slug !== 'string' || !featurePageSlugRegex.test(slug))
    return { notFound: true as const };
  const feature = `${FEATURE_PAGES_FEATURE_URN_PREFIX}${slug}`;
  const embed = resolveFeaturePageEmbed(env.FEATURE_PAGES_EMBED_URL, feature, ctx.req.headers.host);
  if (!embed || !isFeaturePagesSignerConfigured()) return { notFound: true as const };
  const viewerAuthor = session?.user ? await getFeaturePageViewerHandle(session.user.id) : null;
  const title = featurePageTitleFromSlug(slug);
  return { props: { ...embed, feature, title, viewerAuthor } };
}

const viewerHandleKey = (userId: number) =>
  `${REDIS_KEYS.CACHES.FEATURE_PAGES_VIEWER_HANDLE}:${userId}` as const;

/** The viewer's platform handle for fp-init, or null when the platform gives none in time. */
export async function getFeaturePageViewerHandle(userId: number): Promise<string | null> {
  const key = viewerHandleKey(userId);
  const missKey = `${key}:miss` as const;
  // The page render waits on this, so after a failure it is not asked again for a while.
  const missed = await clusterCacheGuard.readOr(
    'feature-pages.viewerHandleMiss',
    () => redis.packed.get(missKey),
    null
  );
  if (missed) return null;
  const markMissed = () =>
    clusterCacheGuard.writeBestEffort('feature-pages.viewerHandleMiss', () =>
      redis.packed.set(missKey, 1, { EX: VIEWER_HANDLE_MISS_TTL_SECONDS })
    );
  const lookup = fetchThroughCache(
    key,
    async () => {
      const reply = await callSigner(PLATFORM_HANDLE_PATH, {
        method: 'GET',
        query: new URLSearchParams({ uid: String(userId) }),
        timeoutMs: VIEWER_HANDLE_TIMEOUT_MS,
      });
      const parsed = viewerHandleSchema.safeParse(reply.body);
      // Thrown, so the handle key never holds a failure.
      if (!parsed.success) throw new Error(`viewer handle unavailable (${reply.status})`);
      return parsed.data.author;
    },
    { ttl: VIEWER_HANDLE_TTL_SECONDS }
  ).then(
    async (handle) => {
      // A lookup that ran late lifts its own miss, so the next render gets the handle it cached.
      if (timedOut)
        await clusterCacheGuard.writeBestEffort('feature-pages.viewerHandleMiss', () =>
          redis.del(missKey)
        );
      return handle;
    },
    async (e) => {
      log({ message: 'viewer handle unavailable', error: safeError(e) });
      await markMissed();
      return null;
    }
  );
  // The signer's timeout does not cover minting the service token, so the whole lookup is raced.
  let timedOut = false;
  return withTimeoutFallback(lookup, VIEWER_HANDLE_TIMEOUT_MS, null, () => {
    timedOut = true;
    void markMissed();
  });
}

/**
 * Drops the viewer's cached handle, so an erased account's is never served again. Resolves false when
 * the cache could not be reached and the handle may still be cached.
 */
export async function forgetFeaturePageViewerHandle(userId: number) {
  const key = viewerHandleKey(userId);
  return clusterCacheGuard.writeBestEffort('feature-pages.viewerHandleForget', async () => {
    await redis.del(key);
    await redis.del(`${key}:miss`);
  });
}

/** The refusal code of a non-2xx answer (`{ code, message, details }`), if it has one. */
export function signerErrorCode(reply: SignerReply): string | undefined {
  const parsed = platformRefusalSchema.safeParse(reply.body);
  return parsed.success ? parsed.data.code : undefined;
}

/**
 * A 404 is a refusal only when the platform names the record it does not know. A 404 for a route
 * it does not have (a deploy gap) is retried, and is an error worth seeing.
 */
export function isRouteMissing(reply: SignerReply) {
  if (reply.status !== 404) return false;
  const code = signerErrorCode(reply);
  return !code || code === PLATFORM_ROUTE_MISSING;
}

async function postToSigner(path: string, body: Record<string, unknown>): Promise<unknown> {
  let reply: SignerReply;
  try {
    reply = await callSigner(path, { method: 'POST', body });
  } catch (e) {
    if (e instanceof SignerUnavailableError) throw tryAgain();
    throw e;
  }
  const { status } = reply;
  if (status === 401 || status >= 500) {
    log({ message: 'signer error', path, status });
    throw tryAgain();
  }
  if (isRouteMissing(reply)) {
    log({ message: 'signer route missing', path, status });
    throw tryAgain();
  }
  if (status === 429) throw new TRPCError({ code: 'TOO_MANY_REQUESTS' });
  if (status < 200 || status >= 300) throw new TRPCError({ code: 'FORBIDDEN', message: 'Refused' });
  if (reply.body === null) {
    log({ message: 'signer reply unreadable', path });
    throw tryAgain();
  }
  return reply.body;
}

const voteReplySchema = z.object({ votes: z.number().int().nonnegative() });
const mineReplySchema = z.object({
  votes: z.record(z.string(), z.union([z.literal(0), z.literal(1)])),
});

function parseReply<T>(schema: z.ZodType<T>, reply: unknown, path: string): T {
  const parsed = schema.safeParse(reply);
  if (parsed.success) return parsed.data;
  log({ message: 'signer reply has the wrong shape', path });
  throw tryAgain();
}

/** The viewer's vote on one request; returns the request's new tally. */
export async function castFeaturePageVote(userId: number, input: FeaturePageVoteInput) {
  const reply = await postToSigner(SIGNER_VOTE_PATH, {
    uid: userId,
    request: input.request,
    value: input.value,
  });
  return parseReply(voteReplySchema, reply, SIGNER_VOTE_PATH);
}

/** The viewer's own votes on the given requests, keyed by request URN. */
export async function getMyFeaturePageVotes(userId: number, input: FeaturePageMineInput) {
  const reply = await postToSigner(SIGNER_MINE_PATH, { uid: userId, requests: input.requests });
  return parseReply(mineReplySchema, reply, SIGNER_MINE_PATH);
}

export type FeaturePageVoteErasure =
  | { outcome: 'done'; removed: number; records: number }
  /** The votes are gone; the platform needs one more call, for any account, to finish. */
  | { outcome: 'owed' }
  /** The platform has no such route yet, or cannot work for anyone right now. */
  | { outcome: 'no-route' | 'unavailable' }
  /** Any other answer, which can be about this one account. */
  | { outcome: 'refused' };

/** Erases an account's votes on the platform. Never throws, and logs no user id. */
export async function eraseFeaturePageVotes(
  userId: number,
  { timeoutMs }: { timeoutMs?: number } = {}
): Promise<FeaturePageVoteErasure> {
  let reply: SignerReply;
  try {
    reply = await callSigner(PLATFORM_VOTES_ERASE_PATH, {
      method: 'POST',
      body: { uid: userId },
      timeoutMs,
    });
  } catch {
    return { outcome: 'unavailable' };
  }
  const { status } = reply;
  if (status === 200) {
    const parsed = votesErasedSchema.safeParse(reply.body);
    return parsed.success ? { outcome: 'done', ...parsed.data } : { outcome: 'refused' };
  }
  if (status === 503 && signerErrorCode(reply) === PLATFORM_REWRITE_OWED)
    return { outcome: 'owed' };
  if (isRouteMissing(reply)) return { outcome: 'no-route' };
  if (status === 401 || status === 429 || status === 502 || status === 503)
    return { outcome: 'unavailable' };
  return { outcome: 'refused' };
}
