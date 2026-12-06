import type { SeqRecord, SigningSeqStore } from '~/server/registry-adapter/signing';
import { sha256Hex } from '~/server/registry-adapter/release';
import { decodeRedisString } from '~/server/redis/buffer-decode';
import { REDIS_KEYS, redis } from '~/server/redis/client';
import { boundedClusterCall } from '~/server/utils/cluster-window-count';

/**
 * How long a `seq` record is kept after it was written. Losing one is harmless: the entity's next
 * `seq` is the current time, which is still past every `seq` issued before it (`nextSeq`).
 */
export const SIGNING_SEQ_RETENTION_SECONDS = 365 * 24 * 60 * 60;

/** The cache-client surface this store uses, so a test can hand in a fake. */
export type SigningSeqRedis = Pick<typeof redis, 'get' | 'set'>;

export const signingSeqKey = (urn: string) =>
  `${REDIS_KEYS.REGISTRY_ADAPTER.SIGNING_SEQ}:${sha256Hex(urn).slice(0, 32)}` as const;

/**
 * The signing `seq` of each signed entity (`signing.ts`), on the cache cluster the snapshot store
 * uses (`snapshot-store.redis.ts`), one key per URN holding `{ contentHash, seq }`. A read or write
 * that fails throws, through the cluster cache guard's deadline; the signer then sends the entity
 * unsigned. A record that is not one this store wrote reads as none.
 */
export function createRedisSigningSeqStore(client: SigningSeqRedis = redis): SigningSeqStore {
  const call = <T>(fn: string, op: () => Promise<T>) =>
    boundedClusterCall(`registrySigningSeq.${fn}`, op);
  return {
    async get(urn) {
      const raw = decodeRedisString(await call('get', () => client.get(signingSeqKey(urn))));
      if (raw === null || raw === undefined) return null;
      try {
        const parsed = JSON.parse(String(raw)) as Partial<SeqRecord>;
        return typeof parsed.contentHash === 'string' && typeof parsed.seq === 'string'
          ? { contentHash: parsed.contentHash, seq: parsed.seq }
          : null;
      } catch {
        return null;
      }
    },
    async put(urn, record) {
      await call('put', () =>
        client.set(
          signingSeqKey(urn),
          JSON.stringify({ contentHash: record.contentHash, seq: record.seq }),
          { EX: SIGNING_SEQ_RETENTION_SECONDS }
        )
      );
    },
  };
}
