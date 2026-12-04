import { beforeEach, describe, expect, it, vi } from 'vitest';
import { envMock } from '~/__tests__/mocks/env.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { createLuaRedis } from '~/server/utils/__tests__/redis-lua-harness';

const cf = vi.hoisted(() => ({
  onPurge: (() => undefined) as (zone: string, files: string[]) => void,
}));
vi.mock('cloudflare', () => ({
  default: class {
    zones = {
      purgeCache: vi.fn(async (zone: string, { files }: { files: string[] }) =>
        cf.onPurge(zone, files)
      ),
    };
  },
}));

// The client and the served hosts are read when the modules load, from these.
process.env.SERVER_DOMAIN_RED = 'civitai.red';
process.env.SERVER_DOMAIN_RED_ALIASES = 'red-alias.example';
envMock.set({ CF_ZONE_ID: 'zone', CF_ZONE_IDS: 'civitai.red=zone-red', CF_API_TOKEN: 'token' });
const { purgeCache } = await import('~/server/cloudflare/client');
const { REDIS_KEYS } = await import('~/server/redis/client');

const TAG = 'purge-test';
const SET = `${REDIS_KEYS.CACHES.EDGE_CACHED}:${TAG}`;

let lua = createLuaRedis(Date.now());
const run = (script: string, keys: string[], args: string[]) =>
  lua.eval(script, { keys, arguments: args });
redisMock.redis.eval.mockImplementation(
  (script: string, opts: { keys: string[]; arguments: string[] }) => lua.eval(script, opts)
);
redisMock.redis.sMembers.mockImplementation(async (key: string) => lua.set(key) ?? []);
redisMock.redis.sRem.mockImplementation(async (key: string, members: string | string[]) => {
  let removed = 0;
  for (const member of [members].flat())
    removed += Number(await run("return redis.call('SREM', KEYS[1], ARGV[1])", [key], [member]));
  return removed;
});
redisMock.redis.del.mockImplementation((key: string) =>
  run("return redis.call('DEL', KEYS[1])", [key], [])
);

beforeEach(() => {
  lua = createLuaRedis(Date.now());
  cf.onPurge = () => undefined;
});

describe('purgeCache', () => {
  it('keeps every recorded URL, so one cached again during the purge is still found next time', async () => {
    lua.setSet(SET, ['/api/trpc/a', '/api/trpc/b']);
    const purged: string[] = [];
    cf.onPurge = (zone, files) => {
      if (zone === 'zone') purged.push(...files);
      lua.setSet(SET, [...(lua.set(SET) ?? []), '/api/trpc/late']);
    };

    await purgeCache({ tags: [TAG] });

    expect(purged.sort()).toEqual([
      'https://civitai.com/api/trpc/a',
      'https://civitai.com/api/trpc/b',
    ]);
    expect(lua.set(SET)?.sort()).toEqual(['/api/trpc/a', '/api/trpc/b', '/api/trpc/late']);
  });

  it('purges a tagged path on every served host in its own zone, and skips a host with no zone', async () => {
    lua.setSet(SET, ['/api/trpc/a']);
    const purged: Record<string, string[]> = {};
    cf.onPurge = (zone, files) => {
      (purged[zone] ??= []).push(...files);
    };

    await purgeCache({ tags: [TAG] });

    await vi.waitFor(() =>
      expect(purged).toEqual({
        zone: ['https://civitai.com/api/trpc/a'],
        'zone-red': ['https://civitai.red/api/trpc/a'],
      })
    );
  });
});
