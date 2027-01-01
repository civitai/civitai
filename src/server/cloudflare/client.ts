import cloudflare from 'cloudflare';
import { chunk, partition } from 'lodash-es';
import { env } from '~/env/server';
import { logToAxiom, safeError } from '~/server/logging/client';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { limitConcurrency, sleep } from '~/server/utils/concurrency-helpers';
import { getAllServerHosts } from '~/server/utils/server-domain';
import { createLogger } from '~/utils/logging';
import { slugit } from '~/utils/string-helpers';

const log = createLogger('cloudflare', 'green');

const getClient = () => {
  if (!env.CF_API_TOKEN) return null;
  const cf = new cloudflare({
    token: env.CF_API_TOKEN,
  });
  log('Created client');

  return cf;
};

const client = getClient();
const CF_PURGE_RATE_LIMIT = 1000 * 0.9; // 90% to be safe
export const PURGE_BATCH_SIZE = 100; // the most urls one purge request takes
const DEFAULT_HOST = 'civitai.com';

/** `CF_ZONE_IDS` as host → zone id, with `CF_ZONE_ID` as the zone of civitai.com unless listed. */
function parseZoneIds(list: string | undefined, defaultZone: string | undefined) {
  const zones = new Map<string, string>();
  if (defaultZone) zones.set(DEFAULT_HOST, defaultZone);
  for (const pair of (list ?? '').split(',')) {
    const [host, zone] = pair.split('=').map((s) => s.trim());
    if (host && zone) zones.set(host.toLowerCase(), zone);
  }
  return zones;
}

/**
 * A tag records request paths only, and every host writes the same set, so each path is purged
 * on every served host, in that host's zone. A host with no zone is returned in `skipped`.
 */
function tagPurgeTargets(paths: string[], hosts: string[], zones: Map<string, string>) {
  const byZone = new Map<string, string[]>();
  const skipped: string[] = [];
  for (const host of new Set([DEFAULT_HOST, ...hosts.map((h) => h.toLowerCase())])) {
    const zone = zones.get(host);
    if (!zone) {
      skipped.push(host);
      continue;
    }
    const urls = byZone.get(zone) ?? [];
    urls.push(...paths.map((path) => `https://${host}${path}`));
    byZone.set(zone, urls);
  }
  return { byZone, skipped };
}

const zoneIds = parseZoneIds(env.CF_ZONE_IDS, env.CF_ZONE_ID);
/** Whether a purge can reach this host's edge cache: false when no zone is configured for it. */
export function hasPurgeZone(host: string | undefined) {
  return !!host && zoneIds.has(host.toLowerCase());
}

const servedHosts = () => new Set(getAllServerHosts().map((host) => host.toLowerCase()));
const hostOf = (url: string) => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
};
const loggedSkippedHosts = new Set<string>();

export async function purgeCache({ urls, tags }: { urls?: string[]; tags?: string[] }) {
  if (!env.CF_ZONE_ID || !client) return;
  const byZone = new Map<string, string[]>();
  // A URL goes to its host's zone. Another site of ours with no zone listed is skipped, never sent
  // to CF_ZONE_ID: a URL outside a zone can fail that zone's whole batch. Any other host (the
  // image host included) stays on CF_ZONE_ID.
  const unzoned = new Set<string>();
  const served = servedHosts();
  for (const url of urls ?? []) {
    const host = hostOf(url);
    const zone = zoneIds.get(host);
    if (!zone && host !== DEFAULT_HOST && served.has(host)) {
      unzoned.add(host);
      continue;
    }
    const target = zone ?? env.CF_ZONE_ID;
    const zoneUrls = byZone.get(target);
    if (zoneUrls) zoneUrls.push(url);
    else byZone.set(target, [url]);
  }
  for (const host of unzoned)
    logToAxiom(
      { name: 'cloudflare-purge-no-zone', type: 'error', payload: { host, source: 'urls' } },
      'civitai-prod'
    );
  if (tags) {
    // `edgeCacheIt` records each tag slugged, so read it the same way.
    const paths = (
      await Promise.all(
        [...new Set(tags.map(slugit))].map(async (tag) =>
          redis.sMembers(`${REDIS_KEYS.CACHES.EDGE_CACHED}:${tag}`)
        )
      )
    ).flat();
    const targets = tagPurgeTargets([...new Set(paths)], getAllServerHosts(), zoneIds);
    for (const host of targets.skipped) {
      if (loggedSkippedHosts.has(host)) continue;
      loggedSkippedHosts.add(host);
      logToAxiom(
        { name: 'cloudflare-purge-no-zone', type: 'warn', payload: { host } },
        'civitai-prod'
      );
    }
    for (const [zone, zoneUrls] of targets.byZone)
      byZone.set(zone, [...(byZone.get(zone) ?? []), ...zoneUrls]);
  }

  const toPurgeCount = [...byZone.values()].reduce((n, u) => n + u.length, 0);
  log(
    'Purging',
    toPurgeCount,
    'URLs',
    'ETA',
    Math.floor(toPurgeCount / CF_PURGE_RATE_LIMIT),
    'minutes'
  );

  const tasks = [...byZone].flatMap(([zone, zoneUrls]) =>
    chunk([...new Set(zoneUrls)], PURGE_BATCH_SIZE).map((files) => async () => {
      // Fire-and-forget the CF call, but attach a .catch so a rejection
      // (429 / timeout / auth) is logged instead of escaping as an unhandled
      // promise rejection. Deliberately NOT awaited, so a caller that awaits
      // purgeCache (bulk callers pacing themselves) waits only for dispatch.
      // Dispatch is still paced by limitConcurrency's betweenTasksFn rate-limit sleep.
      client.zones.purgeCache(zone, { files }).catch((error) => {
        log('Failed to purge', files.length, 'URLs from Cloudflare', error, zone);
        logToAxiom(
          {
            name: 'cloudflare-purge-failed',
            type: 'error',
            error: safeError(error),
            payload: { zone, urls: files.length, refused: refusal(error) },
          },
          'civitai-prod'
        );
      });
    })
  );
  let purged = 0;
  await limitConcurrency(tasks, {
    limit: 1,
    betweenTasksFn: async () => {
      purged += PURGE_BATCH_SIZE;
      if (purged >= CF_PURGE_RATE_LIMIT) {
        log('Waiting a minute to avoid rate limit');
        await sleep(60 * 1000);
        purged = 0;
      }
    },
  });
  // The tag sets are not cleared: a URL cached again during this purge, or whose purge failed,
  // is purged again next time. Each set is bounded and expires once nothing new is recorded.
}

/** Every failed purge batch was rate limited (429): Cloudflare is shedding load, retry later. */
export class CloudflarePurgeBusyError extends AggregateError {
  constructor(errors: unknown[]) {
    super(errors, `cloudflare purge rate limited: ${errors.length} batch(es) not purged`);
    this.name = 'CloudflarePurgeBusyError';
  }
}

type PurgeHttpError = { statusCode?: unknown; response?: { body?: unknown } };
const isRateLimited = (error: unknown) => (error as PurgeHttpError)?.statusCode === 429;

/** Whether any batch of a failed `purgeUrlsOrThrow` was rate limited. */
export const metRateLimit = (error: unknown) =>
  error instanceof CloudflarePurgeBusyError ||
  (error instanceof AggregateError && error.errors.some(isRateLimited));

/** A refused batch's status and the start of Cloudflare's answer, which says why. */
function refusal(error: unknown) {
  const { statusCode, response } = (error ?? {}) as PurgeHttpError;
  if (typeof statusCode !== 'number' || statusCode < 400 || statusCode >= 500) return undefined;
  const body = typeof response?.body === 'string' ? response.body : JSON.stringify(response?.body);
  return `${statusCode} ${(body ?? '').slice(0, 500)}`;
}

/** The urls a `purgeUrlsOrThrow` failure left unpurged: its failed batches and any it never sent. */
export const unpurgedUrls = (error: unknown) => (error as { unpurged?: string[] } | null)?.unpurged;

/** A file name with no extension is accepted only in this shape. */
const BLOB_ID = /^[0-9A-Z]{26}$/;
const FILE_PATH = /^https?:\/\/([a-z0-9.-]+)(\/file\/[^?#]+)(?:[?#]|$)/i;

/**
 * A deleted file's url as a purge prefix (`host/file/<bucket>/<name>`), or null unless its last
 * segment is shaped like a file name: a prefix that stops at a folder or a host purges everything
 * under it.
 */
export function filePurgePrefix(url: string): string | null {
  const [, host, path] = FILE_PATH.exec(url) ?? [];
  if (!path) return null;
  const segments = path.split('/').slice(2);
  if (
    segments.length < 2 ||
    segments.some((part) => !/^[\w.~%-]+$/.test(part) || /%(2f|5c)|^(\.|%2e){1,2}$/i.test(part))
  )
    return null;
  const named =
    /[^.]\.[a-z0-9]+$/i.test(segments[segments.length - 1]) ||
    (segments.length === 2 && BLOB_ID.test(segments[1]));
  if (!named) return null;
  return `${host.toLowerCase()}${path}`;
}

export const PURGE_TIMEOUT_MS = 5_000;
/**
 * The earliest start of this process's next spaced request. Spaced to stay under Cloudflare's rate
 * limit for prefix purges.
 */
let nextSpacedPurgeAt = 0;
async function spacedPurgeTurn(spacingMs: number) {
  const at = Math.max(Date.now(), nextSpacedPurgeAt);
  nextSpacedPurgeAt = at + spacingMs;
  await sleep(at - Date.now());
}

/**
 * `purgeCache` for a caller that must know the purge happened. Every batch is attempted, in order,
 * and any failure throws once all have been tried; a 429 stops the rest, which would be refused too.
 * Throws `CloudflarePurgeBusyError` when only 429s failed. Not spaced by default, so keep it to one
 * image's urls rather than a bulk list. `CF_ZONE_ID` is the civitai.com zone, which also serves the
 * image host's urls. With `filesByPath`, a url that names a stored file is purged by its path
 * (`filePurgePrefix`); `spacingMs` is the least time from each request to the
 * next spaced one in this process.
 */
export async function purgeUrlsOrThrow(
  urls: string[],
  { timeoutMs = PURGE_TIMEOUT_MS, filesByPath = false, spacingMs = 0 } = {}
) {
  if (!env.CF_ZONE_ID || !client) return;
  const errors: unknown[] = [];
  const [byPath, byUrl] = partition(urls, (url) => filesByPath && !!filePurgePrefix(url));
  const batches = [
    ...chunk(byPath, PURGE_BATCH_SIZE).map((batch) => ({
      batch,
      params: { prefixes: batch.flatMap((url) => filePurgePrefix(url) ?? []) },
    })),
    ...chunk(byUrl, PURGE_BATCH_SIZE).map((batch) => ({ batch, params: { files: batch } })),
  ];
  const unpurged: string[] = [];
  for (const [i, { batch, params }] of batches.entries()) {
    if (spacingMs) await spacedPurgeTurn(spacingMs);
    // The client takes no abort signal; a hung request must not hold the caller indefinitely.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.zones.purgeCache(env.CF_ZONE_ID, params),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('cloudflare purge timed out')), timeoutMs);
        }),
      ]);
    } catch (error) {
      errors.push(error);
      unpurged.push(...batch);
      if (isRateLimited(error)) {
        unpurged.push(...batches.slice(i + 1).flatMap((rest) => rest.batch));
        break;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  if (!errors.length) return;
  if (errors.every(isRateLimited))
    throw Object.assign(new CloudflarePurgeBusyError(errors), { unpurged });
  const refused = errors.map(refusal).find((r) => r !== undefined);
  throw Object.assign(
    new AggregateError(
      errors,
      `${errors.length} cloudflare purge batch(es) failed${refused ? `; refused: ${refused}` : ''}`
    ),
    { unpurged }
  );
}
