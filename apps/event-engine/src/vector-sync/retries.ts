/**
 * The image consumer's retry set: images whose embed workflow expired (or that needed embedding
 * while it was paused), kept in Redis so they survive a restart after their offsets are committed.
 * One consumer process per collection drains it; a second would only embed some ids twice.
 */
import { config } from '@/config';
import { createEngineCluster } from '@/services/redis-cluster-client';
import { logger } from '@/utils/logger';
import { within } from './videos/rejected';

/** An id whose workflow expired this many times moves to the dropped set. */
export const MAX_EMBED_ATTEMPTS = 4;
/** Ids queued at most; a new id past it goes straight to the dropped set. */
export const MAX_RETRY_IDS = 100_000;
/** The dropped set keeps the newest this many. */
export const MAX_DROPPED_IDS = 100_000;
/** Both keys expire this long after their last write, should the consumer stop for good. */
export const RETRY_TTL_SECONDS = 30 * 24 * 3600;

/** One flush's outcome for the ids it took from, or must add to, the retry set. */
export type RetryOutcome = {
  /** Taken from the set and finished (embedded, failed, deleted, skipped): removed. */
  done: number[];
  /** Never submitted (embedding paused): queued, attempt count unchanged. */
  parked: number[];
  /** Submitted, and the workflow expired: queued with one more attempt. */
  expired: number[];
};

export type DropReason = 'attempts' | 'full';

export type Settled = {
  /** Ids queued after the write; undefined when nothing was written. */
  size?: number;
  dropped: Array<[number, DropReason]>;
};

export interface RetryStore {
  /** Up to `max` queued ids, left queued until a settle removes them. */
  take(max: number): Promise<number[]>;
  /** Writes `outcome` in one atomic step; throws if it could not, so the caller commits nothing. */
  settle(outcome: RetryOutcome): Promise<Settled>;
}

/** One atomic write: the queue hash (id -> attempts) and the dropped sorted set (id -> ms). */
export type RetryWrite = {
  queue: string;
  dropped: string;
  del: string[];
  set: Array<[string, string]>;
  drop: Array<[string, number]>;
  keepDropped: number;
  ttlSeconds: number;
};

/** The commands the retry set uses; `write` applies a RetryWrite atomically and returns HLEN. */
export type RetryKv = {
  hLen(key: string): Promise<number>;
  hRandFieldCount(key: string, count: number): Promise<string[]>;
  hmGet(key: string, fields: string[]): Promise<Array<string | null>>;
  write(w: RetryWrite): Promise<number>;
};

export const retryKeys = (collection: string) => {
  // One hash tag, so both keys sit on one cluster slot and a MULTI can cover them.
  const tag = `vector-sync:{retry:${collection}}`;
  return { queue: `${tag}:queue`, dropped: `${tag}:dropped` };
};

export function retryStore(
  kv: RetryKv,
  collection: string,
  { maxIds = MAX_RETRY_IDS, opTimeoutMs = 5_000, now = Date.now } = {}
): RetryStore {
  const { queue, dropped } = retryKeys(collection);
  return {
    take: async (max) => (await within(kv.hRandFieldCount(queue, max), opTimeoutMs)).map(Number),

    settle: async ({ done, parked, expired }) => {
      const expiredSet = new Set(expired);
      const keep = [...expiredSet, ...new Set(parked.filter((id) => !expiredSet.has(id)))];
      const kept = new Set(keep);
      const del = new Set(done.filter((id) => !kept.has(id)).map(String));
      if (!keep.length && !del.size) return { dropped: [] };

      const [counts, size] = await within(
        Promise.all([keep.length ? kv.hmGet(queue, keep.map(String)) : [], kv.hLen(queue)]),
        opTimeoutMs
      );
      let room = maxIds - size;
      const set: Array<[string, string]> = [];
      const drops: Array<[number, DropReason]> = [];
      keep.forEach((id, i) => {
        const prior = counts[i] == null ? null : Number(counts[i]) || 0;
        // Only a submitted workflow that expired is an attempt; a parked id never ran.
        const attempts = (prior ?? 0) + (expiredSet.has(id) ? 1 : 0);
        if (attempts >= MAX_EMBED_ATTEMPTS) {
          drops.push([id, 'attempts']);
          del.add(String(id));
        } else if (prior === null && room <= 0) {
          drops.push([id, 'full']);
        } else {
          if (prior === null) room--;
          if (attempts !== prior) set.push([String(id), String(attempts)]);
        }
      });
      const at = now();
      const left = await within(
        kv.write({
          queue,
          dropped,
          del: [...del],
          set,
          drop: drops.map(([id]) => [String(id), at]),
          keepDropped: MAX_DROPPED_IDS,
          ttlSeconds: RETRY_TTL_SECONDS,
        }),
        opTimeoutMs
      );
      return { size: left, dropped: drops };
    },
  };
}

/** The same commands in memory, for tests and local runs; nothing survives the process. */
export function memoryRetryKv() {
  const hashes = new Map<string, Map<string, string>>();
  const zsets = new Map<string, Map<string, number>>();
  const hash = (key: string) => hashes.get(key) ?? hashes.set(key, new Map()).get(key)!;
  const zset = (key: string) => zsets.get(key) ?? zsets.set(key, new Map()).get(key)!;
  const kv: RetryKv & { hash: typeof hash; zset: typeof zset } = {
    hash,
    zset,
    hLen: async (key) => hash(key).size,
    hRandFieldCount: async (key, count) => [...hash(key).keys()].slice(0, count),
    hmGet: async (key, fields) => fields.map((f) => hash(key).get(f) ?? null),
    write: async (w) => {
      const q = hash(w.queue);
      for (const id of w.del) q.delete(id);
      for (const [id, attempts] of w.set) q.set(id, attempts);
      if (w.drop.length) {
        const z = zset(w.dropped);
        for (const [id, at] of w.drop) z.set(id, at);
        // ZREMRANGEBYRANK 0 -(keep+1): the oldest go.
        const oldest = [...z]
          .sort((a, b) => a[1] - b[1])
          .slice(0, Math.max(0, z.size - w.keepDropped));
        for (const [id] of oldest) z.delete(id);
      }
      return q.size;
    },
  };
  return kv;
}

/** The retry set in Redis. Throws if Redis cannot be reached: the consumer must not start without it. */
export async function redisRetryStore(
  collection = config.vectorSync.collection,
  connectTimeoutMs = 10_000,
  create = () => createEngineCluster(new URL(config.redis.url))
): Promise<RetryStore & { close(): Promise<void> }> {
  const redis = create();
  // Without a listener, a failed topology refresh during an outage is an unhandled rejection.
  redis.on('error', (err: unknown) => logger.warn({ err }, 'vector-sync: retry set redis error'));
  try {
    await within(redis.connect(), connectTimeoutMs);
  } catch (err) {
    void redis.disconnect().catch(() => undefined);
    throw new Error(`vector-sync: retry set unavailable: ${(err as Error).message}`);
  }
  const kv: RetryKv = {
    hLen: (key) => redis.hLen(key),
    hRandFieldCount: async (key, count) => (await redis.hRandFieldCount(key, count)).map(String),
    hmGet: async (key, fields) =>
      (await redis.hmGet(key, fields)).map((v) => (v == null ? null : String(v))),
    write: async (w) => {
      const multi = redis.multi(w.queue);
      if (w.del.length) multi.hDel(w.queue, w.del);
      if (w.set.length) multi.hSet(w.queue, Object.fromEntries(w.set));
      if (w.drop.length) {
        multi.zAdd(
          w.dropped,
          w.drop.map(([value, score]) => ({ value, score }))
        );
        multi.zRemRangeByRank(w.dropped, 0, -(w.keepDropped + 1));
        multi.expire(w.dropped, w.ttlSeconds);
      }
      multi.expire(w.queue, w.ttlSeconds);
      multi.hLen(w.queue);
      const replies = (await multi.exec()) as unknown[];
      return Number(replies[replies.length - 1]);
    },
  };
  return {
    ...retryStore(kv, collection),
    close: async () => void (await redis.quit().catch(() => undefined)),
  };
}
