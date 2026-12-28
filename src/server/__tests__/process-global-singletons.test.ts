import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EnvOther from '~/env/other';
import type * as DbClientPkg from '@civitai/db/client';
import type * as RedisClientPkg from '@civitai/redis/client';
import type * as ClickhouseClientPkg from '@civitai/clickhouse/client';
import type * as DbHelpers from '~/server/db/db-helpers';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';
import promClient from 'prom-client';

/**
 * The production server evaluates each server module once per bundler module graph, all in one
 * Node process. `vi.resetModules()` + a re-import is the same event: a fresh module instance
 * over the same `globalThis`. Each shim below must hand the second evaluation the first one's
 * clients, and build them once — in production too, which is where the shims used to skip
 * the global and call their factory per evaluation.
 */

// The shims are globally replaced by the canonical mocks in setup.ts; this file is about the
// shims themselves.
vi.unmock('~/server/db/client');
vi.unmock('~/server/redis/client');

vi.mock('~/env/other', async (importOriginal) => ({
  ...(await importOriginal<typeof EnvOther>()),
  isProd: true,
}));

// Each factory returns a FRESH object per call, so a second call is visible as a different
// instance, not only as a call count.
const factories = vi.hoisted(() => ({
  createPrismaClients: vi.fn(() => {
    // `$extends` returns a new object naming the client it extended, as Prisma's does.
    const client = (db: string) => ({ db, $extends: () => ({ db, extended: true }) });
    return { dbRead: client('read'), dbWrite: client('write') };
  }),
  createRedisClients: vi.fn(() => ({ redis: { r: 'cache' }, sysRedis: { r: 'sys' } })),
  createClickhouseClient: vi.fn(() => ({ ch: true })),
  getClient: vi.fn((options?: { instance?: string }) => ({ pool: options?.instance ?? 'primary' })),
}));

vi.mock('@civitai/db/client', async (importOriginal) => ({
  ...(await importOriginal<typeof DbClientPkg>()),
  createPrismaClients: factories.createPrismaClients,
}));
vi.mock('@civitai/redis/client', async (importOriginal) => ({
  ...(await importOriginal<typeof RedisClientPkg>()),
  createRedisClients: factories.createRedisClients,
}));
vi.mock('@civitai/clickhouse/client', async (importOriginal) => ({
  ...(await importOriginal<typeof ClickhouseClientPkg>()),
  createClickhouseClient: factories.createClickhouseClient,
}));
vi.mock('~/server/db/db-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbHelpers>()),
  getClient: factories.getClient,
}));
// The redis shim's failover policy closes over Flipt; the real module builds a client at load.
vi.mock('~/server/flipt/client', () => ({
  FLIPT_FEATURE_FLAGS: { REDIS_CLUSTER_ENHANCED_FAILOVER: 'redis_cluster_enhanced_failover' },
  isFlipt: vi.fn(() => Promise.resolve(false)),
}));

const GLOBALS = [
  '__civitaiPrismaClients',
  '__civitaiRedisClients',
  'globalClickhouse',
  'globalClickhouseLongQueries',
  'globalClickhouseMetrics',
  'globalClickhouseDownloads',
  'globalClickhouseMetricsWriter',
  'globalPgWrite',
  'globalPgRead',
  'globalPgReadLong',
  'globalDatapacketDbRead',
  'globalAppsDb',
] as const;

function clearGlobals() {
  for (const key of GLOBALS) delete (globalThis as Record<string, unknown>)[key];
}

/** Evaluates a module twice, as two module graphs would, and returns both instances. */
async function evaluateTwice<M>(load: () => Promise<M>): Promise<[M, M]> {
  vi.resetModules();
  const first = await load();
  vi.resetModules();
  const second = await load();
  return [first, second];
}

beforeEach(() => {
  clearGlobals();
  for (const f of Object.values(factories)) f.mockClear();
  resetEnv();
  setEnv({
    IS_BUILD: false,
    CLICKHOUSE_HOST: 'http://clickhouse.test',
    CLICKHOUSE_USERNAME: 'test',
    APPS_DATABASE_URL: 'postgres://user:pass@localhost:5432/apps',
    // Distinct, so pgDb builds three pools rather than aliasing read onto write.
    DATABASE_URL: 'postgres://user:pass@localhost:5432/primary',
    DATABASE_REPLICA_URL: 'postgres://user:pass@localhost:5432/replica',
  });
});

afterAll(() => {
  clearGlobals();
  resetEnv();
});

describe('process-global server singletons (production)', () => {
  it('evaluates env/other as production in this file', async () => {
    // Control for the isProd mock, which is what makes the cases below red on code that
    // branches on `isProd` (the pre-change shape). A shim branching on NODE_ENV directly would
    // NOT be caught here: vitest runs with NODE_ENV=test.
    const { isProd } = await import('~/env/other');
    expect(isProd).toBe(true);
  });

  it('Prisma clients: one set per process', async () => {
    const [a, b] = await evaluateTwice(() => import('~/server/db/client'));
    expect(factories.createPrismaClients).toHaveBeenCalledTimes(1);
    expect(b.dbWrite).toBe(a.dbWrite);
    expect(b.dbRead).toBe(a.dbRead);
    // Both clients carry the servable-profile-picture extension.
    expect(a.dbWrite).toMatchObject({ db: 'write', extended: true });
    expect(a.dbRead).toMatchObject({ db: 'read', extended: true });
  });

  it('Redis clients: one set per process', async () => {
    const [a, b] = await evaluateTwice(() => import('~/server/redis/client'));
    expect(factories.createRedisClients).toHaveBeenCalledTimes(1);
    expect(b.redis).toBe(a.redis);
    expect(b.sysRedis).toBe(a.sysRedis);
  });

  it('ClickHouse clients: one shared and one long-query client per process', async () => {
    const [a, b] = await evaluateTwice(() => import('~/server/clickhouse/client'));
    expect(factories.createClickhouseClient).toHaveBeenCalledTimes(2);
    expect(a.clickhouse).toBeDefined();
    expect(b.clickhouse).toBe(a.clickhouse);
    expect(a.clickhouseLongQueries).toBeDefined();
    expect(b.clickhouseLongQueries).toBe(a.clickhouseLongQueries);
  });

  it('dedicated metrics ClickHouse client: one per process, on its own connection settings', async () => {
    setEnv({
      CLICKHOUSE_METRICS_HOST: 'http://clickhouse-metrics.test',
      CLICKHOUSE_METRICS_USERNAME: 'metrics-user',
      CLICKHOUSE_METRICS_PASSWORD: 'metrics-pass',
    });
    const [a, b] = await evaluateTwice(() => import('~/server/clickhouse/metrics-client'));
    expect(factories.createClickhouseClient).toHaveBeenCalledTimes(1);
    expect(a.clickhouseMetrics).toBeDefined();
    expect(b.clickhouseMetrics).toBe(a.clickhouseMetrics);
    expect(factories.createClickhouseClient).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'http://clickhouse-metrics.test',
        username: 'metrics-user',
        password: 'metrics-pass',
      })
    );
  });

  it('dedicated metrics ClickHouse client: an unset password is passed as unset, not left to the shared default', async () => {
    setEnv({
      CLICKHOUSE_METRICS_HOST: 'http://clickhouse-metrics.test',
      CLICKHOUSE_METRICS_USERNAME: 'metrics-user',
    });
    await evaluateTwice(() => import('~/server/clickhouse/metrics-client'));
    const options = (factories.createClickhouseClient.mock.calls as unknown[][])[0][0] as Record<
      string,
      unknown
    >;
    // An absent key would let the factory fill it from CLICKHOUSE_PASSWORD, the shared server's.
    expect(Object.prototype.hasOwnProperty.call(options, 'password')).toBe(true);
    expect(options.password).toBeUndefined();
  });

  // The factory's default is 300s; a hung dedicated server would hold the image-metrics-swr
  // refresher's slots and the per-id populate locks that long.
  it('dedicated metrics ClickHouse client: a short request timeout, 10s by default and overridable', async () => {
    setEnv({
      CLICKHOUSE_METRICS_HOST: 'http://clickhouse-metrics.test',
      CLICKHOUSE_METRICS_USERNAME: 'metrics-user',
    });
    await evaluateTwice(() => import('~/server/clickhouse/metrics-client'));
    expect(factories.createClickhouseClient).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestTimeoutMs: 10_000 })
    );

    clearGlobals();
    factories.createClickhouseClient.mockClear();
    setEnv({ CLICKHOUSE_METRICS_REQUEST_TIMEOUT_MS: 7_500 });
    await evaluateTwice(() => import('~/server/clickhouse/metrics-client'));
    expect(factories.createClickhouseClient).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestTimeoutMs: 7_500 })
    );
  });

  it('dedicated metrics ClickHouse client: not built when its env is unset', async () => {
    const { clickhouseMetrics } = await evaluateTwice(
      () => import('~/server/clickhouse/metrics-client')
    ).then(([a]) => a);
    expect(clickhouseMetrics).toBeUndefined();
    expect(factories.createClickhouseClient).not.toHaveBeenCalled();
  });

  const METRICS_WRITER_ENV = {
    CLICKHOUSE_METRICS_WRITER_HOST: 'http://clickhouse-metrics-writer.test',
    CLICKHOUSE_METRICS_WRITER_USERNAME: 'metrics-writer',
    CLICKHOUSE_METRICS_WRITER_PASSWORD: 'metrics-writer-pass',
    CLICKHOUSE_METRICS_WRITER_DATABASE: 'test_db_7',
  };

  it('secondary metrics writer client: one per process, its own login and every field passed', async () => {
    setEnv(METRICS_WRITER_ENV);
    const [a, b] = await evaluateTwice(() => import('~/server/clickhouse/metrics-writer-client'));
    expect(factories.createClickhouseClient).toHaveBeenCalledTimes(1);
    expect(a.clickhouseMetricsWriter).toBeDefined();
    expect(b.clickhouseMetricsWriter).toBe(a.clickhouseMetricsWriter);
    expect(a.clickhouseMetricsWriterDatabase).toBe('test_db_7');
    expect(factories.createClickhouseClient).toHaveBeenCalledWith(
      expect.objectContaining({
        host: 'http://clickhouse-metrics-writer.test',
        username: 'metrics-writer',
        password: 'metrics-writer-pass',
        requestTimeoutMs: 10_000,
      })
    );
  });

  // Any one unset leaves no writer, so every dual write is a no-op.
  it.each([
    'CLICKHOUSE_METRICS_WRITER_HOST',
    'CLICKHOUSE_METRICS_WRITER_USERNAME',
    'CLICKHOUSE_METRICS_WRITER_PASSWORD',
    'CLICKHOUSE_METRICS_WRITER_DATABASE',
  ] as const)('secondary metrics writer client: not built when %s is unset', async (missing) => {
    setEnv({ ...METRICS_WRITER_ENV, [missing]: undefined });
    const [a] = await evaluateTwice(() => import('~/server/clickhouse/metrics-writer-client'));
    expect(a.clickhouseMetricsWriter).toBeUndefined();
    expect(a.clickhouseMetricsWriterDatabase).toBeUndefined();
    expect(factories.createClickhouseClient).not.toHaveBeenCalled();
  });

  // The REAL factory, which validates the URL synchronously. The module is imported by primary
  // write paths, so a bad optional setting must leave no writer rather than fail their import.
  it('secondary metrics writer client: a malformed host leaves no writer and the import succeeds', async () => {
    const real = await vi.importActual<typeof ClickhouseClientPkg>('@civitai/clickhouse/client');
    factories.createClickhouseClient.mockImplementation(real.createClickhouseClient as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      setEnv({ ...METRICS_WRITER_ENV, CLICKHOUSE_METRICS_WRITER_HOST: 'not a url' });
      vi.resetModules();
      const mod = await import('~/server/clickhouse/metrics-writer-client');
      // Control: the factory really was reached, and really threw.
      expect(factories.createClickhouseClient).toHaveBeenCalledTimes(1);
      expect(factories.createClickhouseClient.mock.results[0].type).toBe('throw');
      expect(mod.clickhouseMetricsWriter).toBeUndefined();
      expect(mod.clickhouseMetricsWriterDatabase).toBeUndefined();
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      factories.createClickhouseClient.mockImplementation(() => ({ ch: true }));
      errorSpy.mockRestore();
    }
  });

  it('dedicated downloads ClickHouse client: one per process, its own login, a 2s request timeout', async () => {
    setEnv({
      CLICKHOUSE_DOWNLOADS_HOST: 'http://clickhouse-downloads.test',
      CLICKHOUSE_DOWNLOADS_USERNAME: 'downloads-user',
    });
    const [a, b] = await evaluateTwice(() => import('~/server/clickhouse/downloads-client'));
    expect(factories.createClickhouseClient).toHaveBeenCalledTimes(1);
    expect(a.clickhouseDownloads).toBeDefined();
    expect(b.clickhouseDownloads).toBe(a.clickhouseDownloads);
    const options = (factories.createClickhouseClient.mock.calls as unknown[][])[0][0] as Record<
      string,
      unknown
    >;
    expect(options).toMatchObject({
      host: 'http://clickhouse-downloads.test',
      username: 'downloads-user',
      requestTimeoutMs: 2_000,
    });
    // An absent key would let the factory fill it from CLICKHOUSE_PASSWORD, the shared server's.
    expect(Object.prototype.hasOwnProperty.call(options, 'password')).toBe(true);
    expect(options.password).toBeUndefined();
  });

  // A fake transport that fails the first read with a connection reset, then answers.
  const resettingTransport = () => {
    const query = vi.fn();
    query
      .mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
      .mockResolvedValue({ json: async () => [{ count: 4 }] });
    return { query };
  };
  const retries = async (name: string) => {
    const metric = promClient.register.getSingleMetric(`civitai_app_${name}`);
    const { values } = metric ? await metric.get() : { values: [] };
    return values.find((v) => v.labels.outcome === 'ok')?.value ?? 0;
  };

  it('dedicated downloads ClickHouse client: every read carries the server-side stop settings, and a reset is re-sent and counted on its own counter', async () => {
    setEnv({
      CLICKHOUSE_DOWNLOADS_HOST: 'http://clickhouse-downloads.test',
      CLICKHOUSE_DOWNLOADS_USERNAME: 'downloads-user',
    });
    const transport = resettingTransport();
    factories.createClickhouseClient.mockImplementation(() => transport as never);
    try {
      const [mod] = await evaluateTwice(() => import('~/server/clickhouse/downloads-client'));
      const downloadsBefore = await retries('downloads_clickhouse_retry_total');
      const imageBefore = await retries('image_metrics_clickhouse_retry_total');

      await expect(mod.queryDownloadsClickhouse('SELECT 1 AS count', { h: 5n })).resolves.toEqual([
        { count: 4 },
      ]);

      expect(transport.query).toHaveBeenCalledTimes(2);
      for (const [params] of transport.query.mock.calls)
        expect(params).toEqual({
          query: 'SELECT 1 AS count',
          format: 'JSONEachRow',
          query_params: { h: 5n },
          clickhouse_settings: {
            max_execution_time: 2,
            cancel_http_readonly_queries_on_client_close: 1,
          },
        });
      expect((await retries('downloads_clickhouse_retry_total')) - downloadsBefore).toBe(1);
      expect((await retries('image_metrics_clickhouse_retry_total')) - imageBefore).toBe(0);
    } finally {
      factories.createClickhouseClient.mockImplementation(() => ({ ch: true }));
    }
  });

  it('dedicated downloads ClickHouse client: not built when its env is unset', async () => {
    const { clickhouseDownloads } = await evaluateTwice(
      () => import('~/server/clickhouse/downloads-client')
    ).then(([a]) => a);
    expect(clickhouseDownloads).toBeUndefined();
    expect(factories.createClickhouseClient).not.toHaveBeenCalled();
  });

  it('primary pg pools: one write/read/read-long set per process', async () => {
    const [a, b] = await evaluateTwice(() => import('~/server/db/pgDb'));
    expect(factories.getClient).toHaveBeenCalledTimes(3);
    expect(a.pgDbRead).not.toBe(a.pgDbWrite);
    expect(b.pgDbWrite).toBe(a.pgDbWrite);
    expect(b.pgDbRead).toBe(a.pgDbRead);
    expect(b.pgDbReadLong).toBe(a.pgDbReadLong);
  });

  it('primary pg pools: read and read-long alias the one write pool when replica == primary', async () => {
    setEnv({ DATABASE_REPLICA_URL: 'postgres://user:pass@localhost:5432/primary' });
    const [a, b] = await evaluateTwice(() => import('~/server/db/pgDb'));
    expect(factories.getClient).toHaveBeenCalledTimes(1);
    expect(a.pgDbRead).toBe(a.pgDbWrite);
    expect(a.pgDbReadLong).toBe(a.pgDbWrite);
    expect(b.pgDbWrite).toBe(a.pgDbWrite);
  });

  it('datapacket read pool: one per process', async () => {
    const [a, b] = await evaluateTwice(() => import('~/server/db/datapacketDb'));
    expect(factories.getClient).toHaveBeenCalledTimes(1);
    expect(b.datapacketDbRead).toBe(a.datapacketDbRead);
  });

  it('apps pool: one per process', async () => {
    const [a, b] = await evaluateTwice(() => import('~/server/db/appsDb'));
    expect(factories.getClient).toHaveBeenCalledTimes(1);
    expect(a.appsDb).not.toBeNull();
    expect(b.appsDb).toBe(a.appsDb);
  });
});
