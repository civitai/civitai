// A WRITE login on the secondary metrics ClickHouse (./metrics-client's login is read-only).
// Every connection field is passed, so none of the shared client's credentials can reach this
// server through the factory's env defaults. Not wrapped in withConnectionResetRetry like
// ./metrics-client: that retry covers SELECT/WITH queries only, and this client only inserts.
//
// A malformed host makes the factory throw synchronously. That must not fail the import: this
// module is loaded by primary write paths, so a bad optional setting logs once and leaves no
// writer instead.
//
// Its own module rather than another export of ./client or ./metrics-client: a test that mocks one
// of those with a fixed export list would otherwise throw on the first read of this one.
import { createClickhouseClient, type CustomClickHouseClient } from '@civitai/clickhouse/client';
import { env } from '~/env/server';
import { createLogger } from '~/utils/logging';

declare global {
  // eslint-disable-next-line no-var, vars-on-top
  var globalClickhouseMetricsWriter: CustomClickHouseClient | undefined;
}

// The socket idle timeout. Far below the factory's 300s: every write through this client is
// best-effort and also carries its own abort signal, so a hung server must not hold a socket long.
export const METRICS_WRITER_REQUEST_TIMEOUT_MS = 10_000;

const shouldConnect =
  !env.IS_BUILD &&
  env.CLICKHOUSE_METRICS_WRITER_HOST &&
  env.CLICKHOUSE_METRICS_WRITER_USERNAME &&
  env.CLICKHOUSE_METRICS_WRITER_PASSWORD &&
  env.CLICKHOUSE_METRICS_WRITER_DATABASE;

function build(): CustomClickHouseClient | undefined {
  try {
    // Process-global, as in ./client: one client per process however many module graphs load this.
    return (globalThis.globalClickhouseMetricsWriter ??= createClickhouseClient({
      log: createLogger('clickhouse', 'blue'),
      host: env.CLICKHOUSE_METRICS_WRITER_HOST,
      username: env.CLICKHOUSE_METRICS_WRITER_USERNAME,
      password: env.CLICKHOUSE_METRICS_WRITER_PASSWORD,
      requestTimeoutMs: METRICS_WRITER_REQUEST_TIMEOUT_MS,
    }));
  } catch (err) {
    console.error(
      'Secondary metrics writer disabled: could not create its ClickHouse client (check CLICKHOUSE_METRICS_WRITER_HOST):',
      err instanceof Error ? err.message : String(err)
    );
    return undefined;
  }
}

export const clickhouseMetricsWriter: CustomClickHouseClient | undefined = shouldConnect
  ? build()
  : undefined;

/** The database every secondary insert is qualified with; set exactly when the writer exists. */
export const clickhouseMetricsWriterDatabase: string | undefined = clickhouseMetricsWriter
  ? env.CLICKHOUSE_METRICS_WRITER_DATABASE
  : undefined;
