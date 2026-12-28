import { describe, expect, it } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type { SigningSeqRedis } from '~/server/registry-adapter/signing-seq.redis';
import {
  SIGNING_SEQ_RETENTION_SECONDS,
  createRedisSigningSeqStore,
  signingSeqKey,
} from '~/server/registry-adapter/signing-seq.redis';

function fakeRedis() {
  const strings = new Map<string, string | Buffer>();
  const ttl = new Map<string, number>();
  const state = { fail: false };
  const client = {
    get: async (k: string) => {
      if (state.fail) throw new Error('down');
      return strings.get(k) ?? null;
    },
    set: async (k: string, v: string, o?: { EX?: number }) => {
      if (state.fail) throw new Error('down');
      strings.set(k, v);
      if (o?.EX) ttl.set(k, o.EX);
      return 'OK';
    },
  };
  return { client: client as unknown as SigningSeqRedis, strings, ttl, state };
}

const URN = 'urn:apps.civitai.com:service/app-catalog@1';

describe('createRedisSigningSeqStore', () => {
  it('a record written is read back, under the URN key, with the long TTL', async () => {
    const r = fakeRedis();
    const store = createRedisSigningSeqStore(r.client);
    expect(await store.get(URN)).toBeNull();
    await store.put(URN, { contentHash: 'h1', seq: '2026-12-05T21:00:00.000Z' });
    expect(await store.get(URN)).toEqual({ contentHash: 'h1', seq: '2026-12-05T21:00:00.000Z' });
    expect(r.ttl.get(signingSeqKey(URN))).toBe(SIGNING_SEQ_RETENTION_SECONDS);
    expect(signingSeqKey(URN)).toMatch(/registry-adapter:signing-seq:[0-9a-f]{32}$/);
  });

  it('reads a Buffer reply as the HA client returns it', async () => {
    const r = fakeRedis();
    r.strings.set(signingSeqKey(URN), Buffer.from('{"contentHash":"h","seq":"s"}'));
    expect(await createRedisSigningSeqStore(r.client).get(URN)).toEqual({
      contentHash: 'h',
      seq: 's',
    });
  });

  it.each(['not json', '{"seq":"s"}', '{"contentHash":1,"seq":"s"}', 'null'])(
    'a record it did not write (%s) reads as none',
    async (raw) => {
      const r = fakeRedis();
      r.strings.set(signingSeqKey(URN), raw);
      expect(await createRedisSigningSeqStore(r.client).get(URN)).toBeNull();
    }
  );

  it('a failing cache throws, for the signer to fail open on', async () => {
    const r = fakeRedis();
    r.state.fail = true;
    const store = createRedisSigningSeqStore(r.client);
    await expect(store.get(URN)).rejects.toThrow();
    await expect(store.put(URN, { contentHash: 'h', seq: 's' })).rejects.toThrow();
  });
});

describe('the default store', () => {
  it('🔴 reads the cache cluster the snapshot store uses, never system Redis', async () => {
    redisMock.redis.get.mockResolvedValueOnce('{"contentHash":"h","seq":"s"}');
    expect(await createRedisSigningSeqStore().get(URN)).toEqual({ contentHash: 'h', seq: 's' });
    expect(redisMock.redis.get).toHaveBeenCalledWith(signingSeqKey(URN));
    expect(redisMock.sysRedis.get).not.toHaveBeenCalled();
  });
});
